import { writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { extendSystemPrompt, ipythonSection, PYTHON_WORKFLOW, removePiToolsSection, replPiSection } from "../prompt/system-prompt.ts";
import { createSessionCore } from "../session/core.ts";
import { claimEntrypoint } from "../session/entrypoint.ts";
import { createIpythonTool, IPYTHON_TOOL_NAME } from "../tool/ipython-tool.ts";
import { registerSpeech } from "./speech.ts";
import { rebuildReplContext, recordReplResponse, replResponseKind } from "./transcript.ts";

/** How REPL mode reaches the Kernel: the opening paragraph of its `<ipython>` section. */
const REPL_MODE_INTRO = `You have no tools. Each response you write is one Cell: the whole response runs as plain Python in a persistent CPython Kernel, with top-level \`await\` (IPython \`%magic\` and \`!cmd\` are unavailable). Write only Python, with any prose as comments. To tell the user something while you work, call \`say(text)\` (no \`await\`): they see it at once, and it is printed into the Cell's output. When you are done, call \`finish(answer)\` (no \`await\`) once with your Final answer to the latest user message: the user sees it, it is printed into the Cell's output, the rest of the Cell does not run, and your work on that message ends. Do not catch the exception it raises. The Cell's output comes back as a user message wrapped in \`<python_output>\`. ${PYTHON_WORKFLOW}`;

/** The custom message telling the model a response did not run; it enters the context. */
export const NOT_RUN_NOTICE_TYPE = "ipython_response_not_run";
const NOT_RUN_NOTICES = {
	empty: "[response-not-run]\n\nYour last response had no text, so no Cell ran. Write the Cell again as Python.",
	length: "[response-not-run]\n\nYour last response was cut off by the output-token limit, so it did not run. Write it again as a shorter Cell, and split long work across Cells.",
} as const;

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

	// Limits keep a model that cannot write a runnable Cell, or never calls finish(), from looping forever.
	/** Responses in a row that could not run. A Cell that runs resets it. */
	let unrunnableInARow = 0;
	/** Cells run in this run, capped in print and JSON modes only. */
	let cellsThisRun = 0;
	/** Why the response of the current turn does not run, until its turn ends. */
	let notRun: "empty" | "length" | "cap" | undefined;
	/** A limit ended a run: scripted runs then exit 1 with empty stdout. */
	let limitHit = false;
	pi.on("agent_start", () => {
		unrunnableInARow = 0;
		cellsThisRun = 0;
		notRun = undefined;
	});

	// pi applies the replacement before the agent loop reads tool calls, so the Cell runs as an ordinary call.
	pi.on("message_end", (event, ctx) => {
		const kind = replResponseKind(event.message);
		if (!kind) return undefined;
		const capped = (ctx.mode === "print" || ctx.mode === "json") && cellsThisRun >= core.config().repl.maxCellsPerRun;
		notRun = kind !== "cell" ? kind : capped ? "cap" : undefined;
		if (!notRun) {
			cellsThisRun++;
			unrunnableInARow = 0;
		}
		const message = recordReplResponse(event.message, !notRun);
		return message ? { message } : undefined;
	});
	// A response that did not run gets a notice in the context, which lets pi continue the run, until a limit ends it.
	pi.on("turn_end", (_event, ctx) => {
		const reason = notRun;
		notRun = undefined;
		if (!reason) return undefined;
		const { maxUnrunnableInARow, maxCellsPerRun } = core.config().repl;
		let error: string;
		if (reason === "cap") error = `the run reached its limit of ${maxCellsPerRun} Cells (repl.maxCellsPerRun) without a Final answer`;
		else if (++unrunnableInARow >= maxUnrunnableInARow) {
			error = `${unrunnableInARow} responses in a row could not run (empty or cut off by the output-token limit; repl.maxUnrunnableInARow)`;
		} else {
			return {
				entries: [{ type: "custom_message" as const, customType: NOT_RUN_NOTICE_TYPE, content: NOT_RUN_NOTICES[reason], display: false }],
				continue: true,
			};
		}
		limitHit = true;
		const message = `pi-ipython REPL mode stopped the run: ${error}.`;
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.error(message);
		return undefined;
	});
	// Registered after the session core's handler, which anchors notices to the messages as recorded.
	pi.on("context", (event) => {
		const messages = rebuildReplContext(event.messages);
		return messages ? { messages } : undefined;
	});

	// Scripted runs answer with the last user message's Final answer, as pi prints only the last assistant message.
	// JSON clients read it from the entry's `entry_appended` event. Print mode routes `process.stdout` to stderr
	// and prints only an assistant message, so the answer goes straight to fd 1, once, as the process quits.
	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason !== "quit" || (ctx.mode !== "print" && ctx.mode !== "json")) return;
		const answer = speech.latestFinalAnswer();
		// pi keeps a non-zero exit code of its own.
		if (answer === undefined || limitHit) process.exitCode = 1;
		else if (ctx.mode === "print") {
			try {
				await writeStdout(Buffer.from(`${answer}\n`, "utf8"));
			} catch (error) {
				process.exitCode = 1;
				throw error;
			}
		}
	});
}

/** Writes all of `data` to fd 1, which may be a non-blocking pipe: a full pipe is retried, as pi does for its own output. */
async function writeStdout(data: Buffer): Promise<void> {
	for (let offset = 0; offset < data.length;) {
		try {
			offset += writeSync(1, data, offset, data.length - offset);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			await sleep(10);
		}
	}
}
