import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { HIDDEN_ENV } from "./lib/hidden-env.ts";

/**
 * Background waits that don't block the conversation.
 *
 * - wait_for: starts a watcher in the background and returns immediately.
 *   When the condition is met (or times out) a message is injected and the
 *   agent is woken up. You can keep chatting meanwhile.
 * - wait_list / wait_cancel: manage active waits.
 * - sleep: short blocking pause, only for codemode polling loops.
 * - /waits, /wait-cancel <id|all>, /loop <n> <prompt>, /loop-stop
 */

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((res, rej) => {
		if (signal?.aborted) return rej(new Error("Aborted"));
		const t = setTimeout(res, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(t);
				rej(new Error("Aborted"));
			},
			{ once: true },
		);
	});

interface Wait {
	id: number;
	label: string;
	startedAt: number;
	attempts: number;
	abort: AbortController;
}

export default function (pi: ExtensionAPI) {
	const waits = new Map<number, Wait>();
	let nextId = 1;
	let uiCtx: ExtensionContext | undefined;

	const refreshStatus = () => {
		if (!uiCtx?.hasUI) return;
		uiCtx.ui.setStatus("waits", waits.size ? `⏳ ${waits.size} wait${waits.size > 1 ? "s" : ""}` : undefined);
	};

	const describe = (w: Wait) =>
		`#${w.id} ${w.label} — ${Math.round((Date.now() - w.startedAt) / 1000)}s, ${w.attempts} check(s)`;

	const notify = (text: string, details: Record<string, unknown>) => {
		pi.sendMessage(
			{ customType: "wait", content: text, display: true, details },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
	};

	const cancelAll = () => {
		for (const w of waits.values()) w.abort.abort();
		waits.clear();
		refreshStatus();
	};

	pi.on("session_start", async (_e, ctx) => {
		uiCtx = ctx;
		refreshStatus();
	});
	pi.on("session_shutdown", async () => {
		cancelAll();
		uiCtx = undefined;
	});

	// ── wait_for (background) ────────────────────────────────────────────
	pi.registerTool(
		defineTool({
			name: "wait_for",
			label: "Wait for",
			description:
				"Start a BACKGROUND wait and return immediately. Conditions: a shell command exits 0 (optionally stdout matches a regex), a file exists, or just a delay (seconds). " +
				"When met or timed out, a message is injected and you are woken up to continue. The user can keep chatting meanwhile.",
			promptSnippet: "Wait in the background for a command/file/delay, then get woken up",
			promptGuidelines: [
				"Use wait_for instead of blocking bash sleep loops when waiting on CI, deployments, servers, or files; end your turn after starting it and continue when the wait message arrives.",
				"Put what to do after the wait in the wait_for `then` field.",
			],
			parameters: Type.Object({
				command: Type.Optional(
					Type.String({ description: "Shell command to poll, e.g. 'curl -sf localhost:3000/health'" }),
				),
				match: Type.Optional(Type.String({ description: "Regex the command stdout must match" })),
				file: Type.Optional(Type.String({ description: "Path that must exist" })),
				seconds: Type.Optional(
					Type.Number({ description: "Pure delay / reminder (when no command or file)", minimum: 1 }),
				),
				intervalSeconds: Type.Optional(Type.Number({ default: 10, minimum: 1 })),
				timeoutSeconds: Type.Optional(Type.Number({ default: 1800, minimum: 1 })),
				then: Type.Optional(Type.String({ description: "Instruction for yourself when the wait finishes" })),
			}),
			async execute(_id, p, _signal, _onUpdate, ctx) {
				if (!p.command && !p.file && !p.seconds) throw new Error("Provide command, file, or seconds");
				uiCtx = ctx;

				const id = nextId++;
				const label = p.command
					? `cmd: ${p.command}${p.match ? ` =~ /${p.match}/` : ""}`
					: p.file
						? `file: ${p.file}`
						: `delay: ${p.seconds}s`;
				const w: Wait = { id, label, startedAt: Date.now(), attempts: 0, abort: new AbortController() };
				waits.set(id, w);
				refreshStatus();

				const signal = w.abort.signal;
				const cwd = ctx.cwd;
				const interval = (p.intervalSeconds ?? 10) * 1000;
				const timeoutMs = (p.timeoutSeconds ?? 1800) * 1000;
				const re = p.match ? new RegExp(p.match) : undefined;
				const thenText = p.then ? `\nNext: ${p.then}` : "";

				// Fire-and-forget background loop
				(async () => {
					let last = "";
					try {
						if (!p.command && !p.file) {
							await sleep(p.seconds! * 1000, signal);
							notify(`⏰ Wait #${id} finished (${label}).${thenText}`, { id, ok: true });
							return;
						}
						const deadline = Date.now() + timeoutMs;
						while (Date.now() < deadline) {
							w.attempts++;
							let ok = true;
							if (p.file) ok = existsSync(resolve(cwd, p.file.replace(/^@/, "")));
							if (ok && p.command) {
								const r = await pi.exec(
									"env",
									[...HIDDEN_ENV.flatMap((k) => ["-u", k]), "bash", "-c", p.command],
									{
										signal,
										cwd,
										timeout: Math.max(interval * 3, 30_000),
									},
								);
								last = (r.stdout + r.stderr).slice(-2000);
								ok = r.code === 0 && (!re || re.test(r.stdout));
							}
							if (ok) {
								notify(
									`✅ Wait #${id} condition met after ${w.attempts} check(s) (${label}).${thenText}\n${last}`,
									{ id, ok: true, attempts: w.attempts },
								);
								return;
							}
							await sleep(interval, signal);
						}
						notify(
							`⌛ Wait #${id} timed out after ${w.attempts} check(s) (${label}).${thenText}\nLast output:\n${last}`,
							{ id, ok: false, attempts: w.attempts },
						);
					} catch (err) {
						if (!signal.aborted) notify(`❌ Wait #${id} failed: ${String(err)}`, { id, ok: false });
					} finally {
						waits.delete(id);
						refreshStatus();
					}
				})();

				return {
					content: [
						{
							type: "text",
							text: `Started background wait #${id} (${label}). You will be notified when it finishes; you may end your turn now.`,
						},
					],
					details: { id },
				};
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "wait_list",
			label: "List waits",
			description: "List active background waits started by wait_for.",
			parameters: Type.Object({}),
			async execute() {
				const text = waits.size ? [...waits.values()].map(describe).join("\n") : "No active waits.";
				return { content: [{ type: "text", text }], details: {} };
			},
		}),
	);

	pi.registerTool(
		defineTool({
			name: "wait_cancel",
			label: "Cancel wait",
			description: "Cancel a background wait by id, or all of them.",
			parameters: Type.Object({
				id: Type.Optional(Type.Number()),
				all: Type.Optional(Type.Boolean()),
			}),
			async execute(_id, p) {
				if (p.all) {
					const n = waits.size;
					cancelAll();
					return { content: [{ type: "text", text: `Cancelled ${n} wait(s).` }], details: {} };
				}
				const w = p.id !== undefined ? waits.get(p.id) : undefined;
				if (!w) return { isError: true, content: [{ type: "text", text: `No wait #${p.id}` }], details: {} };
				w.abort.abort();
				waits.delete(w.id);
				refreshStatus();
				return { content: [{ type: "text", text: `Cancelled wait #${w.id}.` }], details: {} };
			},
		}),
	);

	// ── short blocking sleep (codemode loops only) ───────────────────────
	pi.registerTool(
		defineTool({
			name: "sleep",
			label: "Sleep",
			description:
				"Blocking pause of up to 60s, only for short pauses inside codemode loops. For longer waits use wait_for (non-blocking).",
			parameters: Type.Object({ seconds: Type.Number({ minimum: 0, maximum: 60 }) }),
			async execute(_id, { seconds }, signal) {
				await sleep(seconds * 1000, signal);
				return { content: [{ type: "text", text: `Slept ${seconds}s` }], details: {} };
			},
		}),
	);

	// ── user commands ────────────────────────────────────────────────────
	pi.registerCommand("waits", {
		description: "Show active background waits",
		handler: async (_args, ctx) => {
			ctx.ui.notify(waits.size ? [...waits.values()].map(describe).join("\n") : "No active waits", "info");
		},
	});
	pi.registerCommand("wait-cancel", {
		description: "Cancel a wait: /wait-cancel <id|all>",
		handler: async (args, ctx) => {
			const a = (args ?? "").trim();
			if (a === "all") {
				cancelAll();
				return ctx.ui.notify("All waits cancelled", "info");
			}
			const w = waits.get(Number(a));
			if (!w) return ctx.ui.notify(`No wait #${a}`, "warning");
			w.abort.abort();
			waits.delete(w.id);
			refreshStatus();
			ctx.ui.notify(`Cancelled wait #${w.id}`, "info");
		},
	});

	// ── /loop <n> <prompt> ───────────────────────────────────────────────
	let loop: { prompt: string; left: number } | undefined;
	pi.registerCommand("loop", {
		description: "Repeat a prompt N times: /loop 5 check CI and fix failures",
		handler: async (args, ctx) => {
			const m = (args ?? "").trim().match(/^(\d+)\s+([\s\S]+)$/);
			if (!m) {
				ctx.ui.notify("Usage: /loop <n> <prompt>", "warning");
				return;
			}
			loop = { prompt: m[2], left: Number(m[1]) - 1 };
			pi.sendUserMessage(loop.prompt);
		},
	});
	pi.registerCommand("loop-stop", {
		description: "Stop the active /loop",
		handler: async (_args, ctx) => {
			loop = undefined;
			ctx.ui.notify("Loop stopped", "info");
		},
	});
	pi.on("agent_settled", async (event) => {
		if (!loop || event.aborted || loop.left <= 0) {
			loop = undefined;
			return;
		}
		loop.left--;
		pi.sendUserMessage(loop.prompt);
	});
}
