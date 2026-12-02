import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extendSystemPrompt } from "./prompt/system-prompt.ts";
import { createSessionCore } from "./session/core.ts";
import { createIpythonTool, IPYTHON_TOOL_NAME, STATE_LOST_NOTICE } from "./tool/ipython-tool.ts";

export { STATE_LOST_NOTICE };
export { BRANCH_NOTICE, BRANCH_NOTICE_TYPE, PYTHON_STATE_TYPE, STATE_LOST_TYPE } from "./session/core.ts";

/**
 * pi-ipython Tool mode entry. Loading it means exclusive mode: the model sees only the
 * `ipython` tool, backed by one Kernel per session that starts on the first Cell.
 */
export default function piIpython(pi: ExtensionAPI): void {
	const core = createSessionCore(pi);
	pi.registerTool(createIpythonTool(core.toolOptions));

	// Extend pi's prompt instead of replacing it (ADR 0005): the forced result keeps SYSTEM.md, APPEND_SYSTEM.md,
	// and other extensions' edits of `systemPrompt`, and stays fixed for the run.
	pi.on("before_agent_start", async (event, ctx) => {
		const { message, prompt, placement } = await core.startRun(event, ctx);
		const options = event.systemPromptOptions;
		// pi reconciles the hook's snapshot with the live loadout only after this handler returns.
		if (options.forceSystemPrompt === undefined) {
			options.selectedTools = pi.getActiveTools();
			options.hiddenTools = [...new Set([...options.hiddenTools, ...options.selectedTools.filter((name) => name !== IPYTHON_TOOL_NAME)])];
		}
		const systemPrompt = extendSystemPrompt(event.systemPrompt, options.skills ?? [], prompt, placement);
		return { systemPrompt, ...(message ? { message } : {}) };
	});
}
