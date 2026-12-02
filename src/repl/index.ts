import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extendSystemPrompt, ipythonSection, removeSection } from "../prompt/system-prompt.ts";
import { createSessionCore } from "../session/core.ts";
import { claimEntrypoint } from "../session/entrypoint.ts";
import { createIpythonTool } from "../tool/ipython-tool.ts";
import { rebuildReplContext, responseToCell } from "./transcript.ts";

/** How REPL mode reaches the Kernel: the opening paragraph of its `<ipython>` section. */
export const REPL_MODE_INTRO = "You have no tools. Each response you write is one Cell: the whole response runs as plain Python in a persistent CPython Kernel, with top-level `await` (IPython `%magic` and `!cmd` are unavailable). Write only Python, with any prose as comments. The Cell's output comes back as a user message wrapped in `<python_output>`. Read and edit files in Python; run programs, including `rg` for search, with `bash()`.";

/**
 * In REPL mode the model sees no tools: each response runs as a Cell through a hidden `ipython` call (ADR 0009),
 * backed by one Kernel per session that starts on the first Cell. Load it instead of Tool mode, never with it.
 */
export default function piIpythonRepl(pi: ExtensionAPI): void {
	claimEntrypoint(pi, "REPL mode");
	const core = createSessionCore(pi);
	pi.registerTool(createIpythonTool({ ...core.toolOptions, hideOwnDeclaration: true }));

	// Extend pi's prompt (ADR 0005) without its `<tools>` section: no tool is declared.
	pi.on("before_agent_start", (event, ctx) => core.startRun(event, ctx, ({ prompt, placement }) => {
		const options = event.systemPromptOptions;
		// Every active tool is hidden, so pi's rules name none of them.
		if (options.forceSystemPrompt === undefined) {
			options.selectedTools = pi.getActiveTools();
			options.hiddenTools = [...new Set([...options.hiddenTools, ...options.selectedTools])];
		}
		const systemPrompt = removeSection(event.systemPrompt, "tools");
		return extendSystemPrompt(systemPrompt, options.skills ?? [], ipythonSection(REPL_MODE_INTRO, prompt), placement);
	}));

	// pi applies the replacement before the agent loop reads tool calls, so the Cell runs as an ordinary call.
	pi.on("message_end", (event) => {
		const message = responseToCell(event.message);
		return message ? { message } : undefined;
	});
	// Registered after the session core's handler, which anchors notices to the messages as recorded.
	pi.on("context", (event) => {
		const messages = rebuildReplContext(event.messages);
		return messages ? { messages } : undefined;
	});
}
