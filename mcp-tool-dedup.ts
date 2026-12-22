/**
 * MCP tool dedup: when several MCP endpoints of the same backend expose the
 * same tool (e.g. gitlab-mr-author / gitlab-code-review / gitlab-ci-debugging),
 * keep only one copy active so the model sees each tool once.
 *
 * Requires pi-mcp-adapter with `directTools` enabled for these servers and the
 * default `toolPrefix: "server"` (tool name = `<server>_<tool>`).
 * A tool counts as duplicate only if both name and parameter schema match.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Server names in priority order: the first one exposing a tool keeps it.
const GROUPS: string[][] = [["gitlab-mr-author", "gitlab-code-review", "gitlab-ci-debug"]];

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event) => {
		const selected = event.systemPromptOptions.selectedTools;
		const active = new Set(selected);
		const params = new Map(pi.getAllTools().map((t) => [t.name, JSON.stringify(t.parameters ?? null)]));
		const drop = new Set<string>();

		for (const servers of GROUPS) {
			const kept = new Map<string, string>(); // base name + schema -> kept tool
			for (const server of servers) {
				const prefix = `${server}_`;
				for (const name of selected) {
					if (!name.startsWith(prefix) || !active.has(name)) continue;
					const key = `${name.slice(prefix.length)}\0${params.get(name)}`;
					if (kept.has(key)) drop.add(name);
					else kept.set(key, name);
				}
			}
		}

		if (drop.size === 0) return;
		const remaining = selected.filter((n) => !drop.has(n));
		selected.splice(0, selected.length, ...remaining);
	});
}
