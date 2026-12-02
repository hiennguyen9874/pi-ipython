import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extendSystemPrompt, ipythonSection, PYTHON_WORKFLOW, removePiToolsSection, replPiSection } from "../prompt/system-prompt.ts";
import { createSessionCore } from "../session/core.ts";
import { claimEntrypoint } from "../session/entrypoint.ts";
import { createIpythonTool, IPYTHON_TOOL_NAME } from "../tool/ipython-tool.ts";
import { registerSpeech } from "./speech.ts";
import { rebuildReplContext, responseToCell } from "./transcript.ts";

/** How REPL mode reaches the Kernel: the opening paragraph of its `<ipython>` section. */
const REPL_MODE_INTRO = `You have no tools. Each response you write is one Cell: the whole response runs as plain Python in a persistent CPython Kernel, with top-level \`await\` (IPython \`%magic\` and \`!cmd\` are unavailable). Write only Python, with any prose as comments. To tell the user something while you work, call \`say(text)\` (no \`await\`): they see it at once, and it is printed into the Cell's output. When you are done, call \`finish(answer)\` (no \`await\`) once with your Final answer to the latest user message: the user sees it, it is printed into the Cell's output, the rest of the Cell does not run, and your work on that message ends. Do not catch the exception it raises. The Cell's output comes back as a user message wrapped in \`<python_output>\`. ${PYTHON_WORKFLOW}`;

/**
 * In REPL mode the model sees no tools: each response runs as a Cell through a hidden `ipython` call (ADR 0009),
 * backed by one Kernel per session that starts on the first Cell. Load it instead of Tool mode, never with it.
 */
export default function piIpythonRepl(pi: ExtensionAPI): void {
	claimEntrypoint(pi, "REPL mode");
	const speech = registerSpeech(pi);
	const core = createSessionCore(pi, speech.coreOptions);
	pi.registerTool(createIpythonTool({ ...core.toolOptions, hideOwnDeclaration: true, finalAnswer: speech.finalAnswer }));

	// Extend pi's prompt (ADR 0005) without its `<tools>` section: no tool is declared.
	// The tool description is never sent: the run's `pi` guidance goes in the prompt, so a tool registered mid-run appears next run.
	pi.on("before_agent_start", (event, ctx) => core.startRun(event, ctx, ({ prompt, placement, piToolGuidance }) => {
		const options = event.systemPromptOptions;
		options.selectedTools = pi.getActiveTools();
		options.hiddenTools = [...new Set([...options.hiddenTools, ...options.selectedTools])];
		const systemPrompt = options.customPrompt || options.sections.tools ? event.systemPrompt : removePiToolsSection(event.systemPrompt);
		const intro = prompt.parallelWorkPrompt === false
			? `${REPL_MODE_INTRO} If you need a running command's result, wait for it with \`await h\`.`
			: REPL_MODE_INTRO;
		// The tracer cannot yield the run while waiting for a Background-command notice.
		const section = ipythonSection(intro, { ...prompt, backgroundNotices: false });
		const piSection = replPiSection(core.toolOptions.describeModelCalls?.(), piToolGuidance);
		return extendSystemPrompt(systemPrompt, options.skills ?? [], section, placement, piSection);
	}));

	// Pi snapshots executable tools after turn_start. An earlier boundary may have deactivated ipython.
	pi.on("turn_start", () => {
		const active = pi.getActiveTools();
		if (!active.includes(IPYTHON_TOOL_NAME)) pi.setActiveTools([...active, IPYTHON_TOOL_NAME]);
	});
	// The transcript's declarations may already have been recorded before turn_start repaired the loadout.
	pi.on("context_with_system", ({ messages }) => ({
		messages: messages.map((message) => {
			if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) return message;
			const { toolsAdded: _added, toolsRemoved: _removed, ...system } = message;
			return system;
		}),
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
