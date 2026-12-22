/**
 * Env guard: hides selected secrets from the agent's shell so it has to use the MCP servers.
 *
 * 1. bash        - overrides the built-in bash tool and strips HIDDEN vars from its environment.
 *                  Pi's own process.env is left alone, so MCP servers still get the tokens.
 * 2. tool_call   - blocks any tool call that mentions a HIDDEN var name (wait_for, codemode, ...),
 *                  since those may run commands with the full environment.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashTool } from "@earendil-works/pi-coding-agent";

const HIDDEN = ["GITLAB_TOKEN", "GITLAB_USER_TOKEN", "VAULT_TOKEN"];

// Let the extension itself be edited without tripping the block
const SELF = /\.pi\/agent\/extensions\/env-guard|pi-extensions\/env-guard/;

const MENTION = new RegExp(`\\b(${HIDDEN.join("|")})\\b`);

export default function (pi: ExtensionAPI) {
	const bashTool = createBashTool(process.cwd(), {
		spawnHook: ({ command, cwd, env }) => {
			const clean = { ...env };
			for (const k of HIDDEN) delete clean[k];
			return { command, cwd, env: clean };
		},
	});

	pi.registerTool({
		...bashTool,
		execute: (id, params, signal, onUpdate, ctx) => bashTool.execute(id, params, signal, onUpdate, ctx),
	});

	pi.on("tool_call", (event) => {
		const input = JSON.stringify(event.input ?? {});
		if (SELF.test(input)) return;
		const m = input.match(MENTION);
		if (m) {
			return {
				block: true,
				reason: `${m[1]} is not available to the agent. Use the MCP servers instead.`,
			};
		}
	});
}
