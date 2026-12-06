import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

type RecordEntry = {
  version: 1;
  id: string;
  timestamp: number;
  day: string;
  provider: string;
  model: string;
  kind: string;
  usage: Usage;
};

function localDay(timestamp = Date.now()): string {
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function validDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) &&
    !Number.isNaN(Date.parse(`${day}T12:00:00Z`)) &&
    new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) === day;
}

function validUsage(usage: Usage): boolean {
  return !!usage && !!usage.cost && [
    usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens,
    usage.cost.input, usage.cost.output, usage.cost.cacheRead, usage.cost.cacheWrite, usage.cost.total,
  ].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0);
}

// Link a complete temporary file into place exclusively. Readers never see a
// partial JSON record; concurrent writers of the same response cannot duplicate it.
function save(root: string, record: RecordEntry): void {
  const directory = join(root, record.day);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(record) + "\n", { flag: "wx", mode: 0o600 });
    try {
      linkSync(temporary, join(directory, `${record.id}.json`));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  } finally {
    try { unlinkSync(temporary); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function report(root: string, day: string | undefined): string {
  let days: string[];
  try {
    days = day ? [day] : readdirSync(root).filter(validDay).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    days = [];
  }
  const totals = new Map<string, { cost: number; tokens: number; records: number }>();
  let skipped = 0;
  for (const date of days) {
    let files: string[];
    try { files = readdirSync(join(root, date)); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      continue;
    }
    for (const file of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name))) {
      try {
        const entry: RecordEntry = JSON.parse(readFileSync(join(root, date, file), "utf8"));
        if (entry.version !== 1 || entry.day !== date || !validUsage(entry.usage) ||
          typeof entry.provider !== "string" || typeof entry.model !== "string") throw new Error("Invalid cost record");
        const key = day ? `${entry.provider}/${entry.model}` : date;
        const total = totals.get(key) ?? { cost: 0, tokens: 0, records: 0 };
        total.cost += entry.usage.cost.total;
        total.tokens += entry.usage.totalTokens;
        total.records++;
        totals.set(key, total);
      } catch {
        skipped++;
      }
    }
  }
  const rows = [...totals].sort(([a], [b]) => a.localeCompare(b));
  const total = rows.reduce((sum, [, value]) => sum + value.cost, 0);
  return [
    `## Pi costs — ${day ?? "daily history"}`,
    "",
    ...(rows.length ? [
      `| ${day ? "Provider/model" : "Day"} | Estimated USD | Tokens | Records |`,
      "| --- | ---: | ---: | ---: |",
      ...rows.map(([key, value]) => `| ${key.replace(/\|/g, "\\|").replace(/[\r\n]/g, " ")} | $${value.cost.toFixed(6)} | ${value.tokens.toLocaleString("en-US")} | ${value.records} |`),
    ] : ["No usage recorded for this period."]),
    "",
    `**Total: $${total.toFixed(6)} USD (estimated).**`,
    "Uses Pi's configured model prices; zero can mean free usage or missing pricing. Days use the recording process's local timezone.",
    ...(skipped ? [`Warning: skipped ${skipped} unreadable or invalid record(s); totals may be incomplete.`] : []),
    `Storage: ${root}`,
  ].join("\n");
}

export default function costs(pi: ExtensionAPI) {
  const root = resolve(process.env.PI_COSTS_DIR || join(homedir(), ".pi", "agent", "costs"));
  const warn = (ctx: ExtensionContext, error: unknown) => {
    const text = `Cost tracking failed: ${String(error)}`;
    if (ctx.hasUI) ctx.ui.notify(text, "warning");
    else process.stderr.write(`${text}\n`);
  };

  const record = (ctx: ExtensionContext, identity: unknown, timestamp: number,
    provider: string, model: string, kind: string, usage: Usage) => {
    try {
      if (!validUsage(usage) || !Number.isFinite(timestamp)) throw new Error("Invalid usage or timestamp");
      const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
      save(root, { version: 1, id, timestamp, day: localDay(timestamp), provider, model, kind, usage });
    } catch (error) { warn(ctx, error); }
  };

  pi.on("message_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant" || message.stopReason === "pending") return;
    // Hashing the response gives stable deduplication across retries/reloads.
    // Neither prompts nor response content are written to disk.
    record(ctx, ["assistant", message.provider, message.model, message.timestamp,
      message.responseId ?? null, message.content, message.usage],
    message.timestamp, message.provider, message.model, "assistant", message.usage);
  });

  // Summary entries carry usage but do not identify the model used. Keep them
  // separate rather than attribute them to a potentially different active model.
  pi.on("session_compact", async (event, ctx) => {
    const entry = event.compactionEntry;
    if (entry.usage) record(ctx, ["compaction", entry.id, entry.timestamp],
      Date.parse(entry.timestamp), "unattributed", "compaction", "compaction", entry.usage);
  });
  pi.on("session_tree", async (event, ctx) => {
    const entry = event.summaryEntry;
    if (entry?.usage) record(ctx, ["branch_summary", entry.id, entry.timestamp],
      Date.parse(entry.timestamp), "unattributed", "branch-summary", "branch_summary", entry.usage);
  });

  pi.registerCommand("costs", {
    description: "Estimated model costs: /costs [YYYY-MM-DD|all] (default: today)",
    handler: async (args, ctx) => {
      const argument = args.trim();
      if (argument && argument !== "all" && !validDay(argument)) {
        ctx.ui.notify("Usage: /costs [YYYY-MM-DD|all]", "warning");
        return;
      }
      try {
        pi.sendMessage({ customType: "costs", content: report(root, argument === "all" ? undefined : argument || localDay()), display: true },
          { triggerTurn: false });
      } catch (error) { warn(ctx, error); }
    },
  });
}
