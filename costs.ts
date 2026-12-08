import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Nearest ancestor containing .git (dir or worktree file); falls back to cwd.
const repoCache = new Map<string, string>();
function repoRoot(cwd: string): string {
  const cached = repoCache.get(cwd);
  if (cached) return cached;
  let dir = resolve(cwd);
  let found = dir;
  for (;;) {
    if (existsSync(join(dir, ".git"))) { found = dir; break; }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  repoCache.set(cwd, found);
  return found;
}

type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

type RecordEntry = {
  version: 1 | 2;
  id: string;
  timestamp: number;
  day: string;
  provider: string;
  model: string;
  kind: string;
  usage: Usage;
  // v2+: session attribution. Subagents (spawned with --no-session) record
  // their own ephemeral sessionId plus the parent's id.
  sessionId?: string;
  parentSessionId?: string;
  subagent?: boolean;
  cwd?: string;
  repo?: string;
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

function report(root: string, day: string | undefined, currentSessionId?: string): string {
  let days: string[];
  try {
    days = day ? [day] : readdirSync(root).filter(validDay).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    days = [];
  }
  const totals = new Map<string, { cost: number; tokens: number; records: number }>();
  type SessionTotal = { cwd?: string; direct: number; directRecords: number; sub: number; subRecords: number; subagents: Set<string>; first: number };
  const sessions = new Map<string, SessionTotal>();
  const repos = new Map<string, { direct: number; sub: number; records: number; tokens: number }>();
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
        if ((entry.version !== 1 && entry.version !== 2) || entry.day !== date || !validUsage(entry.usage) ||
          typeof entry.provider !== "string" || typeof entry.model !== "string") throw new Error("Invalid cost record");
        const key = day ? `${entry.provider}/${entry.model}` : date;
        const total = totals.get(key) ?? { cost: 0, tokens: 0, records: 0 };
        total.cost += entry.usage.cost.total;
        total.tokens += entry.usage.totalTokens;
        total.records++;
        totals.set(key, total);
        {
          const repoKey = entry.repo ?? (entry.cwd ? repoRoot(entry.cwd) : "(untracked)");
          const r = repos.get(repoKey) ?? { direct: 0, sub: 0, records: 0, tokens: 0 };
          if (entry.subagent) r.sub += entry.usage.cost.total; else r.direct += entry.usage.cost.total;
          r.records++;
          r.tokens += entry.usage.totalTokens;
          repos.set(repoKey, r);
        }
        if (day) {
          const sessionKey = entry.subagent ? entry.parentSessionId ?? "(unknown parent)" : entry.sessionId ?? "(untracked)";
          const s = sessions.get(sessionKey) ?? { direct: 0, directRecords: 0, sub: 0, subRecords: 0, subagents: new Set<string>(), first: entry.timestamp };
          if (entry.subagent) {
            s.sub += entry.usage.cost.total;
            s.subRecords++;
            if (entry.sessionId) s.subagents.add(entry.sessionId);
          } else {
            s.direct += entry.usage.cost.total;
            s.directRecords++;
            s.cwd ??= entry.cwd;
          }
          s.first = Math.min(s.first, entry.timestamp);
          sessions.set(sessionKey, s);
        }
      } catch {
        skipped++;
      }
    }
  }
  const rows = [...totals].sort(([a], [b]) => a.localeCompare(b));
  // Month-to-date cumulation: per-day totals for the month of the reported day (or all months in history view).
  const dayCosts = new Map<string, number>();
  if (day) {
    let monthDays: string[] = [];
    try { monthDays = readdirSync(root).filter(d => validDay(d) && d.slice(0, 7) === day.slice(0, 7) && d <= day); } catch { /* none */ }
    for (const d of monthDays) {
      let fs: string[] = [];
      try { fs = readdirSync(join(root, d)); } catch { continue; }
      let sum = 0;
      for (const f of fs.filter(n => /^[a-f0-9]{64}\.json$/.test(n))) {
        try { const e: RecordEntry = JSON.parse(readFileSync(join(root, d, f), "utf8")); if (validUsage(e.usage)) sum += e.usage.cost.total; } catch { /* skip */ }
      }
      dayCosts.set(d, sum);
    }
  }
  const mtd = [...dayCosts.values()].reduce((a, b) => a + b, 0);
  const mtdRunning = new Map<string, number>();
  if (!day) {
    let month = "", acc = 0;
    for (const [d, v] of rows) {
      if (d.slice(0, 7) !== month) { month = d.slice(0, 7); acc = 0; }
      acc += v.cost;
      mtdRunning.set(d, acc);
    }
  }
  const total = rows.reduce((sum, [, value]) => sum + value.cost, 0);
  const esc = (text: string) => text.replace(/\|/g, "\\|").replace(/[\r\n]/g, " ");
  const time = (ts: number) => { const d = new Date(ts); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
  const repoRows = [...repos].sort(([, a], [, b]) => (b.direct + b.sub) - (a.direct + a.sub));
  const repoTable = repoRows.length ? [
    "",
    "### By repo",
    "",
    "| Repo | Direct USD | Subagent USD | Total USD | Tokens | Records |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...repoRows.map(([repo, r]) => `| ${esc(repo.replace(homedir(), "~"))} | $${r.direct.toFixed(4)} | $${r.sub.toFixed(4)} | $${(r.direct + r.sub).toFixed(4)} | ${r.tokens.toLocaleString("en-US")} | ${r.records} |`),
  ] : [];
  const sessionRows = [...sessions].sort(([, a], [, b]) => a.first - b.first);
  const sessionTable = day && sessionRows.length ? [
    "",
    "### By session",
    "",
    "Direct = what the session footer shows. Subagent = spend of `--no-session` subagents spawned by it.",
    "",
    "| Session | Started | Cwd | Direct USD | Subagent USD | Subagents | Total USD |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: |",
    ...sessionRows.map(([id, s]) => {
      const label = id.startsWith("(") ? id : `${id.slice(-8)}${id === currentSessionId ? " (current)" : ""}`;
      return `| ${esc(label)} | ${time(s.first)} | ${esc(s.cwd ? s.cwd.replace(homedir(), "~") : "")} | $${s.direct.toFixed(4)} (${s.directRecords}) | $${s.sub.toFixed(4)} (${s.subRecords}) | ${s.subagents.size} | $${(s.direct + s.sub).toFixed(4)} |`;
    }),
    ...(sessions.has("(untracked)") ? ["", "`(untracked)` = records written before session tracking was added (direct and subagent mixed)."] : []),
  ] : [];
  return [
    `## Pi costs — ${day ?? "daily history"}`,
    "",
    ...(rows.length ? [
      `| ${day ? "Provider/model" : "Day"} | Estimated USD |${day ? "" : " Month-to-date USD |"} Tokens | Records |`,
      `| --- | ---: |${day ? "" : " ---: |"} ---: | ---: |`,
      ...rows.map(([key, value]) => `| ${esc(key)} | $${value.cost.toFixed(6)} |${day ? "" : ` $${(mtdRunning.get(key) ?? 0).toFixed(6)} |`} ${value.tokens.toLocaleString("en-US")} | ${value.records} |`),
    ] : ["No usage recorded for this period."]),
    ...repoTable,
    ...sessionTable,
    "",
    `**Total: $${total.toFixed(6)} USD (estimated).**`,
    ...(day ? [`**Month-to-date (${day.slice(0, 7)}-01 → ${day}): $${mtd.toFixed(6)} USD.**`] : []),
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
      const subagent = process.env.PI_SUBAGENT === "1";
      let sessionId: string | undefined;
      try { sessionId = ctx.sessionManager.getSessionId(); } catch { /* no session */ }
      save(root, {
        version: 2, id, timestamp, day: localDay(timestamp), provider, model, kind, usage,
        sessionId, subagent, cwd: ctx.cwd, repo: repoRoot(ctx.cwd),
        ...(subagent && process.env.PI_PARENT_SESSION_ID ? { parentSessionId: process.env.PI_PARENT_SESSION_ID } : {}),
      });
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
        let current: string | undefined;
        try { current = ctx.sessionManager.getSessionId(); } catch { /* no session */ }
        pi.sendMessage({ customType: "costs", content: report(root, argument === "all" ? undefined : argument || localDay(), current), display: true },
          { triggerTurn: false });
      } catch (error) { warn(ctx, error); }
    },
  });
}
