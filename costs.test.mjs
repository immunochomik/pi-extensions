import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import costs from "./costs.ts";

function setup(root) {
  process.env.PI_COSTS_DIR = root;
  const events = new Map();
  const commands = new Map();
  const messages = [];
  const warnings = [];
  const ctx = { cwd: process.cwd(), sessionManager: { getSessionId: () => "test-session" }, hasUI: true, ui: { notify: (...args) => warnings.push(args) } };
  costs({ on: (name, handler) => events.set(name, handler),
    registerCommand: (name, command) => commands.set(name, command),
    sendMessage: (message, options) => messages.push({ message, options }) });
  return { events, commands, messages, warnings, ctx };
}

const usage = { input: 100, output: 20, cacheRead: 30, cacheWrite: 40, totalTokens: 190,
  cost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.004, total: 0.037 } };
const message = { role: "assistant", provider: "test", model: "model-a", timestamp: new Date(2026, 11, 6, 12).getTime(),
  content: [{ type: "text", text: "PRIVATE RESPONSE" }], stopReason: "stop", usage };

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "pi-costs-test-"));
  const previous = process.env.PI_COSTS_DIR;
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (previous === undefined) delete process.env.PI_COSTS_DIR;
    else process.env.PI_COSTS_DIR = previous;
  });
  return root;
}

test("persists usage, deduplicates across extension reloads, and reports without model calls", async t => {
  const root = temporary(t);
  let app = setup(root);
  await app.events.get("message_end")({ message }, app.ctx);
  app = setup(root);
  await app.events.get("message_end")({ message }, app.ctx);
  const files = readdirSync(join(root, "2026-12-06"));
  assert.equal(files.length, 1);
  const raw = readFileSync(join(root, "2026-12-06", files[0]), "utf8");
  assert.equal(raw.includes("PRIVATE RESPONSE"), false);
  assert.deepEqual(JSON.parse(raw).usage, usage);
  assert.equal(JSON.parse(raw).sessionId, "test-session");
  assert.equal(JSON.parse(raw).cwd, process.cwd());
  await app.commands.get("costs").handler("2026-12-06", app.ctx);
  assert.match(app.messages[0].message.content, /test\/model-a.*\$0\.037000.*190.*1/);
  assert.equal(app.messages[0].options.triggerTurn, false);
  assert.deepEqual(app.warnings, []);
});

test("handles day boundaries, models, summaries, and invalid dates", async t => {
  const root = temporary(t);
  const app = setup(root);
  await app.events.get("message_end")({ message }, app.ctx);
  await app.events.get("message_end")({ message: { ...message, model: "model-b",
    timestamp: new Date(2026, 11, 7, 0, 1).getTime(), stopReason: "aborted" } }, app.ctx);
  const entry = { id: "summary-id", timestamp: new Date(2026, 11, 6, 13).toISOString(), usage };
  await app.events.get("session_compact")({ compactionEntry: entry }, app.ctx);
  await app.events.get("session_tree")({ summaryEntry: { ...entry, id: "branch-id" } }, app.ctx);
  await app.commands.get("costs").handler("all", app.ctx);
  assert.match(app.messages[0].message.content, /2026-12-06.*\$0\.111000/);
  assert.match(app.messages[0].message.content, /2026-12-07.*\$0\.037000/);
  assert.match(app.messages[0].message.content, /Total: \$0\.148000/);
  await app.commands.get("costs").handler("2026-02-30", app.ctx);
  await app.commands.get("costs").handler("../../other", app.ctx);
  assert.equal(app.warnings.length, 2);
  assert.equal(app.messages.length, 1);
});

test("skips incomplete/user messages, warns on bad usage, and tolerates corrupt records", async t => {
  const root = temporary(t);
  const app = setup(root);
  await app.commands.get("costs").handler("", app.ctx);
  assert.match(app.messages[0].message.content, /No usage recorded/);
  await app.events.get("message_end")({ message: { role: "user" } }, app.ctx);
  await app.events.get("message_end")({ message: { ...message, stopReason: "pending" } }, app.ctx);
  assert.deepEqual(readdirSync(root), []);
  await app.events.get("message_end")({ message: { ...message, usage: { ...usage, totalTokens: NaN } } }, app.ctx);
  assert.equal(app.warnings.length, 1);
  await app.events.get("message_end")({ message }, app.ctx);
  writeFileSync(join(root, "2026-12-06", `${"a".repeat(64)}.json`), "broken");
  await app.commands.get("costs").handler("2026-12-06", app.ctx);
  assert.match(app.messages[1].message.content, /Total: \$0\.037000/);
  assert.match(app.messages[1].message.content, /skipped 1/);
});

test("concurrent processes record every response once, including shared responses", async t => {
  const root = temporary(t);
  const script = `
    import costs from ${JSON.stringify(new URL("./costs.ts", import.meta.url).href)};
    let onMessage;
    costs({on:(name, fn)=>{if(name==='message_end')onMessage=fn}, registerCommand:()=>{}});
    const shared = ${JSON.stringify(message)};
    await onMessage({message:shared}, {hasUI:false,cwd:process.cwd()});
    await onMessage({message:{...shared,responseId:process.argv[1]}}, {hasUI:false,cwd:process.cwd()});
  `;
  await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, `response-${i}`],
      { env: { ...process.env, PI_COSTS_DIR: root }, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", data => { stderr += data; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve() : reject(new Error(stderr)));
  })));
  const files = readdirSync(join(root, "2026-12-06"));
  assert.equal(files.length, 9);
  for (const file of files) assert.equal(JSON.parse(readFileSync(join(root, "2026-12-06", file))).version, 2);
});

test("storage errors warn without failing the assistant turn", async t => {
  const root = temporary(t);
  const blocked = join(root, "file");
  writeFileSync(blocked, "not a directory");
  const app = setup(blocked);
  await app.events.get("message_end")({ message }, app.ctx);
  assert.match(app.warnings[0][0], /Cost tracking failed/);
});


test("attributes subagent spend to its parent and includes it in month totals", async t => {
  const root = temporary(t);
  const app = setup(root);
  await app.events.get("message_end")({ message }, app.ctx);
  const previousSubagent = process.env.PI_SUBAGENT;
  const previousParent = process.env.PI_PARENT_SESSION_ID;
  try {
    process.env.PI_SUBAGENT = "1";
    process.env.PI_PARENT_SESSION_ID = "test-session";
    await app.events.get("message_end")({ message: { ...message, responseId: "child" } },
      { ...app.ctx, sessionManager: { getSessionId: () => "child-session" } });
  } finally {
    if (previousSubagent === undefined) delete process.env.PI_SUBAGENT;
    else process.env.PI_SUBAGENT = previousSubagent;
    if (previousParent === undefined) delete process.env.PI_PARENT_SESSION_ID;
    else process.env.PI_PARENT_SESSION_ID = previousParent;
  }
  await app.commands.get("costs").handler("2026-12-06", app.ctx);
  const report = app.messages[0].message.content;
  assert.match(report, /### By repo/);
  assert.match(report, /session \(current\).*\$0\.0370 \(1\).*\$0\.0370 \(1\).*1.*\$0\.0740/);
  assert.match(report, /Month-to-date.*\$0\.074000/);
  assert.deepEqual(app.warnings, []);
});
