import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extendSystemPrompt, ipythonSection, TOOL_MODE_INTRO } from "./prompt/system-prompt.ts";
import { claimEntrypoint } from "./session/entrypoint.ts";
import { createSessionCore } from "./session/core.ts";
import { createIpythonTool, IPYTHON_TOOL_NAME, STATE_LOST_NOTICE } from "./tool/ipython-tool.ts";

export { STATE_LOST_NOTICE };
export { BRANCH_NOTICE, BRANCH_NOTICE_TYPE, PYTHON_STATE_TYPE, STATE_LOST_TYPE } from "./session/core.ts";

/**
 * In Tool mode the model sees only `ipython`, backed by one Kernel per session
 * that starts on the first Cell.
 */
export default function piIpython(pi: ExtensionAPI): void {
	claimEntrypoint(pi, "Tool mode");
	const core = createSessionCore(pi);
	pi.registerTool(createIpythonTool(core.toolOptions));

	// Extend pi's prompt instead of replacing it (ADR 0005): the forced result keeps SYSTEM.md, APPEND_SYSTEM.md,
	// and other extensions' edits of `systemPrompt`, and stays fixed for the run.
	pi.on("before_agent_start", (event, ctx) => core.startRun(event, ctx, ({ prompt, placement }) => {
		const options = event.systemPromptOptions;
		// pi reconciles the hook's snapshot with the live loadout only after this handler returns.
		if (options.forceSystemPrompt === undefined) {
			options.selectedTools = pi.getActiveTools();
			options.hiddenTools = [...new Set([...options.hiddenTools, ...options.selectedTools.filter((name) => name !== IPYTHON_TOOL_NAME)])];
		}
		return extendSystemPrompt(event.systemPrompt, options.skills ?? [], ipythonSection(TOOL_MODE_INTRO, prompt), placement);
	}));

	// Cells recorded in REPL mode are `ipython` calls with extra fields (ADR 0009): send them with only their code.
	pi.on("context", (event) => {
		let changed = false;
		const messages = event.messages.map((message) => {
			if (message.role !== "assistant") return message;
			const recorded = (block: (typeof message.content)[number]) =>
				block.type === "toolCall" && block.name === IPYTHON_TOOL_NAME && "replMarker" in block.arguments;
			if (!message.content.some(recorded)) return message;
			changed = true;
			const content = message.content.map((block) =>
				block.type === "toolCall" && recorded(block) ? { ...block, arguments: { code: block.arguments.code } } : block);
			return { ...message, content };
		});
		return changed ? { messages } : undefined;
	});
}
