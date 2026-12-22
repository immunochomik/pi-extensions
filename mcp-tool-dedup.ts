/**
 * MCP tool dedup: when several MCP endpoints of the same backend expose the
 * same tool (e.g. gitlab-mr-author / gitlab-code-review / gitlab-ci-debug),
 * keep only one copy active so the model sees each tool once.
 *
 * Uses Pi's built-in MCP support. Set `"exposure": "direct"` for these servers
 * in ~/.pi/agent/mcp.json. Pi names tools `mcp__<server>__<tool>`, with every
 * character other than letters, digits, and `_` replaced by `_`.
 * A tool counts as duplicate only if both name and parameter schema match.
 * Dropped copies stay callable from codemode.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Server names in priority order: the first one exposing a tool keeps it.
const GROUPS: string[][] = [["gitlab-mr-author", "gitlab-code-review", "gitlab-ci-debug"]];

const toolPrefix = (server: string) => `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`;

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		const selected = event.systemPromptOptions.selectedTools;
		const params = new Map(pi.getAllTools().map((t) => [t.name, JSON.stringify(t.parameters ?? null)]));
		const drop = new Set<string>();

		for (const servers of GROUPS) {
			const kept = new Set<string>(); // base name + schema
			for (const server of servers) {
				const prefix = toolPrefix(server);
				for (const name of selected) {
					if (!name.startsWith(prefix)) continue;
					const key = `${name.slice(prefix.length)}\0${params.get(name)}`;
					if (kept.has(key)) drop.add(name);
					else kept.add(key);
				}
			}
		}

		if (drop.size === 0) return;
		const remaining = selected.filter((n) => !drop.has(n));
		selected.splice(0, selected.length, ...remaining);
	});
}
