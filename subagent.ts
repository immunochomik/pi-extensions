import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

export default function (pi: ExtensionAPI) {
  // Prevent subagents from spawning further subagents.
  if (process.env.PI_SUBAGENT === "1") {
    return;
  }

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
      "as it does not inherit the parent conversation.",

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
    }),

    async execute(_id, params, signal, _onUpdate, ctx) {
      const results = await Promise.allSettled(
        params.tasks.map(task =>
          runAgent(task, ctx.cwd, ctx.sessionManager.getSessionId(), signal)
        )
      );

      const output = results.map((result, i) => {
        const task = params.tasks[i];
        const model = task.model ?? "sonnet";

        const header =
          `## Subagent ${i + 1} (${model})\n` +
          `Task: ${task.task}\n\n`;

        if (result.status === "fulfilled") {
          return header + result.value;
        }

        return header + `ERROR: ${result.reason}`;
      });

      return {
        content: [
          {
            type: "text",
            text: output.join("\n\n---\n\n"),
          },
        ],
        details: {},
      };
    },
  });
}
