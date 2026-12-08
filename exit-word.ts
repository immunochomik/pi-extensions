/**
 * Exit on "exit": typing just `exit` (case-insensitive, surrounding whitespace
 * ignored) closes pi instead of sending the word to the model.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return { action: "continue" };
		if (event.text.trim().toLowerCase() !== "exit") return { action: "continue" };

		ctx.shutdown();
		return { action: "handled" };
	});
}
