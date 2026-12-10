import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { spawn } from "node:child_process";

const MODELS = {
  sonnet: "eu.anthropic.claude-sonnet-5-5",
  opus: "eu.anthropic.claude-opus-5-5",
  haiku: "eu.anthropic.claude-haiku-5-5",
};

const ALLOWED_ENV = [
  "PATH",
  "HOME",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_REGION",
  "DD_API_KEY",
  "DD_APP_KEY",
  "DD_SITE",
];

type AgentTask = {
  task: string;
  model?: keyof typeof MODELS;
};

function subagentEnv(parentSessionId: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PI_SUBAGENT: "1",
    // Lets the costs extension attribute subagent spend to the parent session.
    PI_PARENT_SESSION_ID: parentSessionId,
  };

  for (const key of ALLOWED_ENV) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }

  return env;
}

async function runAgent(
  task: AgentTask,
  cwd: string,
  parentSessionId: string,
  signal?: AbortSignal,
): Promise<string> {
  const model = MODELS[task.model ?? "sonnet"];

  const args = [
    "-p",
    "--no-session",
    "--model", model,
    "--",
    task.task,
  ];

  return new Promise<string>((resolve, reject) => {
    const child = spawn("pi", args, {
      cwd,
      signal,
      env: subagentEnv(parentSessionId),
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (data: string) => {
      stdout += data;
    });

    child.stderr.on("data", (data: string) => {
      stderr += data;
    });

    child.on("error", reject);

    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(
          new Error(
            `Subagent exited with code ${code}: ${stderr}`
          )
        );
      }
    });
  });
}

function formatResults(tasks: AgentTask[], results: PromiseSettledResult<string>[]): string {
  return results
    .map((result, i) => {
      const task = tasks[i];
      const header = `## Subagent ${i + 1} (${task.model ?? "sonnet"})\nTask: ${task.task}\n\n`;
      return result.status === "fulfilled" ? header + result.value : header + `ERROR: ${result.reason}`;
    })
    .join("\n\n---\n\n");
}

interface Job {
  id: number;
  tasks: AgentTask[];
  startedAt: number;
  done: number;
  abort: AbortController;
}

export default function (pi: ExtensionAPI) {
  // Prevent subagents from spawning further subagents.
  if (process.env.PI_SUBAGENT === "1") {
    return;
  }

  const jobs = new Map<number, Job>();
  let nextId = 1;
  let uiCtx: ExtensionContext | undefined;

  const refreshStatus = () => {
    if (!uiCtx?.hasUI) return;
    const running = [...jobs.values()].reduce((n, j) => n + j.tasks.length - j.done, 0);
    uiCtx.ui.setStatus("subagents", jobs.size ? `🤖 ${running} subagent${running === 1 ? "" : "s"} running` : undefined);
  };

  const describe = (j: Job) =>
    `#${j.id} — ${j.done}/${j.tasks.length} done, ${Math.round((Date.now() - j.startedAt) / 1000)}s — ` +
    j.tasks.map(t => `[${t.model ?? "sonnet"}] ${t.task.slice(0, 60).replace(/\s+/g, " ")}`).join(" | ");

  const cancel = (j: Job) => {
    j.abort.abort();
    jobs.delete(j.id);
    refreshStatus();
  };

  pi.on("session_start", async (_e, ctx) => {
    uiCtx = ctx;
    refreshStatus();
  });
  pi.on("session_shutdown", async () => {
    for (const j of jobs.values()) j.abort.abort();
    jobs.clear();
    uiCtx = undefined;
  });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",

    description:
      "Delegate tasks to independent AI agents with separate context windows. " +
      "Supports up to five parallel agents. " +
      "Use Haiku for simple/fast tasks, Sonnet for routine tasks and Opus for complex reasoning. " +
      "Subagents have access to the repository, installed extensions " +
      "and configured MCP tools, including GitLab and Datadog. " +
      "Provide each subagent with a self-contained task description, " +
      "as it does not inherit the parent conversation. " +
      "Runs in the BACKGROUND by default: returns a job id immediately and the results are " +
      "injected as a message (waking you up) when all agents of the job finish. " +
      "Set background=false only if you cannot do anything useful until the results are in.",

    promptGuidelines: [
      "Background subagent jobs: after starting one, continue with independent work or end your turn; do not poll. Results arrive as a 'subagent-result' message. Put what to do with the results in the `then` field.",
      "Do not edit the same files a running background subagent may be editing.",
    ],

    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          task: Type.String({
            description: "Detailed task for the subagent",
          }),

          model: Type.Optional(
            Type.Union(
              [
                Type.Literal("sonnet"),
                Type.Literal("opus"),
                Type.Literal("haiku"),
              ],
              {
                description: "Model to use. Defaults to sonnet.",
              }
            )
          ),
        }),
        {
          minItems: 1,
          maxItems: 5,
        }
      ),
      background: Type.Optional(
        Type.Boolean({ description: "Run in background and return immediately (default true)", default: true }),
      ),
      then: Type.Optional(
        Type.String({ description: "Instruction for yourself when the background results arrive" }),
      ),
    }),

    async execute(_id, params, signal, _onUpdate, ctx) {
      uiCtx = ctx;
      const sessionId = ctx.sessionManager.getSessionId();

      if (params.background === false) {
        const results = await Promise.allSettled(
          params.tasks.map(task => runAgent(task, ctx.cwd, sessionId, signal))
        );
        return {
          content: [{ type: "text", text: formatResults(params.tasks, results) }],
          details: {},
        };
      }

      const job: Job = {
        id: nextId++,
        tasks: params.tasks,
        startedAt: Date.now(),
        done: 0,
        abort: new AbortController(),
      };
      jobs.set(job.id, job);
      refreshStatus();

      Promise.allSettled(
        params.tasks.map(task =>
          runAgent(task, ctx.cwd, sessionId, job.abort.signal).finally(() => {
            job.done++;
            refreshStatus();
          })
        )
      ).then(results => {
        if (!jobs.has(job.id)) return; // cancelled
        jobs.delete(job.id);
        refreshStatus();
        const secs = Math.round((Date.now() - job.startedAt) / 1000);
        const text =
          `Subagent job #${job.id} finished after ${secs}s (${params.tasks.length} agent(s)).\n\n` +
          formatResults(params.tasks, results) +
          (params.then ? `\n\n---\n\nNext: ${params.then}` : "");
        pi.sendMessage(
          { customType: "subagent-result", content: text, display: true, details: { jobId: job.id } },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      });

      return {
        content: [
          {
            type: "text",
            text:
              `Started background subagent job #${job.id} with ${params.tasks.length} agent(s). ` +
              `Results will be injected when all finish. Continue with independent work or end your turn.`,
          },
        ],
        details: { jobId: job.id },
      };
    },
  });

  pi.registerTool({
    name: "subagent_list",
    label: "Subagent list",
    description: "List running background subagent jobs.",
    parameters: Type.Object({}),
    async execute() {
      const text = jobs.size ? [...jobs.values()].map(describe).join("\n") : "No running subagent jobs";
      return { content: [{ type: "text", text }], details: {} };
    },
  });

  pi.registerTool({
    name: "subagent_cancel",
    label: "Subagent cancel",
    description: "Cancel a background subagent job by id, or all of them.",
    parameters: Type.Object({
      id: Type.Optional(Type.Number()),
      all: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, p) {
      if (p.all) {
        const n = jobs.size;
        for (const j of [...jobs.values()]) cancel(j);
        return { content: [{ type: "text", text: `Cancelled ${n} job(s)` }], details: {} };
      }
      const j = p.id !== undefined ? jobs.get(p.id) : undefined;
      if (!j) return { content: [{ type: "text", text: `No job #${p.id}` }], details: {} };
      cancel(j);
      return { content: [{ type: "text", text: `Cancelled job #${j.id}` }], details: {} };
    },
  });

  pi.registerCommand("subagents", {
    description: "Show running background subagent jobs",
    handler: async (_args, ctx) => {
      ctx.ui.notify(jobs.size ? [...jobs.values()].map(describe).join("\n") : "No running subagent jobs", "info");
    },
  });

  pi.registerCommand("subagent-cancel", {
    description: "Cancel a subagent job: /subagent-cancel <id|all>",
    handler: async (args, ctx) => {
      const a = (args ?? "").trim();
      if (a === "all") {
        for (const j of [...jobs.values()]) cancel(j);
        return ctx.ui.notify("All subagent jobs cancelled", "info");
      }
      const j = jobs.get(Number(a));
      if (!j) return ctx.ui.notify(`No subagent job #${a}`, "warning");
      cancel(j);
      ctx.ui.notify(`Cancelled subagent job #${j.id}`, "info");
    },
  });
}
