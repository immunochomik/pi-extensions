/**
 * Secret guard: keeps licence JWTs (and any other JWT-shaped secret) out of the model's context.
 *
 * 1. tool_call   - blocks tool calls that reference the licence file (read, bash, grep, MCP, ...).
 * 2. tool_result - redacts JWT-shaped strings from every tool output before the model sees it
 *                  (covers kubectl/env output, git history, CI logs fetched via MCP, subtools).
 * 3. input       - redacts JWTs pasted into prompts.
 * 4. context     - last safety net: redacts the whole transcript before every LLM call
 *                  (covers `!cmd` output, compaction summaries, anything that slipped through).
 *
 * Pattern matching only: a token that is re-encoded, split or obfuscated is not caught.
 * Test only with fake tokens, never the real licence.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// header.payload.signature, both JSON segments base64url-encoded ("{"" -> "eyJ")
const JWT_SOURCE = String.raw`eyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*`;
const JWT_TEST = new RegExp(JWT_SOURCE); // non-global: safe to reuse with .test()
const REPLACEMENT = "<REDACTED_JWT>";

// Files whose access is blocked outright
const BLOCKED = [/transcriber-dev-license/i, /test_data\/[^"'\s]*licen[cs]e/i];

// Let the extension itself be edited without tripping the block
const SELF = /\.pi\/agent\/extensions\/secret-guard/;

const redact = (s: string): string => s.replace(new RegExp(JWT_SOURCE, "g"), REPLACEMENT);

/** Recursively redact strings; skips image blocks. Returns [value, changed]. */
function deepRedact(value: unknown): [unknown, boolean] {
	if (typeof value === "string") {
		if (!JWT_TEST.test(value)) return [value, false];
		return [redact(value), true];
	}
	if (Array.isArray(value)) {
		let changed = false;
		const out = value.map((v) => {
			const [nv, c] = deepRedact(v);
			changed ||= c;
			return nv;
		});
		return changed ? [out, true] : [value, false];
	}
	if (value && typeof value === "object") {
		if ((value as { type?: unknown }).type === "image") return [value, false];
		let changed = false;
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			const [nv, c] = deepRedact(v);
			changed ||= c;
			out[k] = nv;
		}
		return changed ? [out, true] : [value, false];
	}
	return [value, false];
}

export default function (pi: ExtensionAPI) {
	const notify = (ctx: { hasUI?: boolean; ui?: { notify: (m: string, l: string) => void } }, msg: string) => {
		if (ctx?.hasUI) ctx.ui?.notify(msg, "warning");
	};

	pi.on("tool_call", async (event, ctx) => {
		const s = JSON.stringify(event.input ?? {});
		if (SELF.test(s)) return undefined;
		if (BLOCKED.some((p) => p.test(s))) {
			notify(ctx, `secret-guard: blocked ${event.toolName} touching the licence file`);
			return {
				block: true,
				reason: "secret-guard: access to the licence file is blocked. Use SECRET_LICENSE_TOKEN without printing it.",
			};
		}
		return undefined;
	});

	pi.on("tool_result", async (event, ctx) => {
		const [content, changed] = deepRedact(event.content);
		if (!changed) return undefined;
		notify(ctx, `secret-guard: redacted a JWT from ${event.toolName} output`);
		// Returning content without structuredContent drops structuredContent, which could also hold the token.
		return { content: content as typeof event.content };
	});

	pi.on("input", async (event, ctx) => {
		if (!event.text || !JWT_TEST.test(event.text)) return { action: "continue" };
		notify(ctx, "secret-guard: redacted a JWT from your prompt");
		return { action: "transform", text: redact(event.text), images: event.images };
	});

	pi.on("context", async (event) => {
		const [messages, changed] = deepRedact(event.messages);
		if (!changed) return undefined;
		return { messages: messages as typeof event.messages };
	});
}
