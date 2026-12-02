import { writeSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CELL_OUTPUT, extendSystemPrompt, ipythonSection, PYTHON_WORKFLOW, removePiToolsSection, replPiSection } from "../prompt/system-prompt.ts";
import { createSessionCore } from "../session/core.ts";
import { claimEntrypoint } from "../session/entrypoint.ts";
import { createIpythonTool, IPYTHON_TOOL_NAME } from "../tool/ipython-tool.ts";
import { registerSpeech } from "./speech.ts";
import { NOT_RUN_NOTICE_TYPE, type NotRunReason, rebuildReplContext, recordReplResponse, unsupportedToolNames } from "./transcript.ts";

/** How REPL mode reaches the Kernel: the opening paragraph of its `<ipython>` section. */
const REPL_MODE_INTRO = `You have no tools. Each response you write is one Cell: the whole response runs as plain Python in a persistent CPython Kernel, with top-level \`await\` (IPython \`%magic\` and \`!cmd\` are unavailable). Write only Python, with any prose as comments. ${PYTHON_WORKFLOW}`;

/** What comes back from a Cell and how to reach the user, after the opening paragraph. */
const REPL_MODE_OUTPUT = `The Cell's output comes back as a user message wrapped in \`<python_output>\`. ${CELL_OUTPUT} Output from background threads, tasks, and subprocesses is reported under [background output] in the next Cell's output.

## Talking to the user

The user may see only what you pass to \`say()\` and \`finish()\`: a scripted run prints just the Final answer. Call both without \`await\`, with a \`str\`; each also prints its text into the Cell's output.

- \`say(text)\` shows a Progress message at once. Use it for progress the user should see during long work.
- \`finish(answer)\` gives your Final answer to the latest user message and ends your work on it: the rest of the Cell does not run, though \`finally\` blocks still run. Call it once per user message, after checking the results it reports, with the whole answer in \`answer\`.
- \`finish()\` stops the Cell with an exception that \`except Exception\` does not catch. Let the exception reach the Kernel: call \`finish()\` outside any \`try\` whose handler would catch it (such as a bare \`except:\` or \`except BaseException\`).`;

/** REPL mode ends a turn with `finish()`; a notice's turn gets its own Final answer. */
const BACKGROUND_NOTICE_RULE = "- If nothing else can proceed until a long command finishes, you can leave it for a later `[bash-done …]` turn only if its result has not been read, `h.running` confirms it is still running after its starting Cell, and the current notice is not the last automatic notice. Check `h.running` in a later Cell, not the one that starts the command. Keep the handle and call `finish()` to say what is pending. Otherwise, `await h` and check the result before calling `finish()`. A notice may be batched or delayed; end its turn with `finish()` too.";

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
	let unrunnableInARow = 0;
	let cellsThisRun = 0;
	let notRun: NotRunReason | undefined;
	/** An error ended a run: the scripted invocation then exits 1. */
	let stoppedWithError = false;
	let stoppingWithError = false;
	let rejectedContext = false;
	const stopRun = (ctx: ExtensionContext, error: string) => {
		stoppedWithError = true;
		stoppingWithError = true;
		const message = `pi-ipython REPL mode stopped the run: ${error}.`;
		ctx.abort();
		if (ctx.hasUI) ctx.ui.notify(message, "error");
		else console.error(message);
	};
	pi.registerTool(createIpythonTool({
		...core.toolOptions,
		hideOwnDeclaration: true,
		finalAnswer: speech.finalAnswer,
		onCellDispatch: () => {
			cellsThisRun++;
			unrunnableInARow = 0;
		},
	}));

	// pi also emits agent_start when retrying inside the same run.
	pi.on("before_agent_start", () => {
		unrunnableInARow = 0;
		cellsThisRun = 0;
		notRun = undefined;
	});

	// Extend pi's prompt (ADR 0005) without its `<tools>` section: no tool is declared.
	// The tool description is never sent: the run's `pi` guidance goes in the prompt, so a tool registered mid-run appears next run.
	pi.on("before_agent_start", (event, ctx) => core.startRun(event, ctx, ({ prompt, placement, piToolGuidance }) => {
		const options = event.systemPromptOptions;
		options.selectedTools = pi.getActiveTools();
		options.hiddenTools = [...new Set([...options.hiddenTools, ...options.selectedTools])];
		const systemPrompt = options.customPrompt || options.sections.tools ? event.systemPrompt : removePiToolsSection(event.systemPrompt);
		// Without either rule, nothing tells the model how to get a running command's result.
		const opening = prompt.parallelWorkPrompt === false && !prompt.backgroundNotices
			? `${REPL_MODE_INTRO} If you need a running command's result, wait for it with \`await h\`.`
			: REPL_MODE_INTRO;
		const intro = `${opening}\n\n${REPL_MODE_OUTPUT}`;
		const section = ipythonSection(intro, { ...prompt, backgroundNoticeRule: BACKGROUND_NOTICE_RULE });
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
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant") return undefined;
		const capped = (ctx.mode === "print" || ctx.mode === "json") && cellsThisRun >= core.config().repl.maxCellsPerRun;
		const response = recordReplResponse(event.message, capped);
		if (!response) return undefined;
		notRun = response.notRun;
		return { message: response.message };
	});
	// A response that did not run gets a notice in the context, which lets pi continue the run, until a limit ends it.
	pi.on("turn_end", (event, ctx) => {
		const reason = notRun;
		notRun = undefined;
		if (!reason) return undefined;
		const { maxUnrunnableInARow, maxCellsPerRun } = core.config().repl;
		let error: string;
		if (reason === "cap") error = `the run reached its limit of ${maxCellsPerRun} Cells (repl.maxCellsPerRun) without a Final answer`;
		else if (++unrunnableInARow >= maxUnrunnableInARow) {
			error = `${unrunnableInARow} responses in a row could not run (empty or cut off by the output-token limit; repl.maxUnrunnableInARow)`;
		} else {
			// Project the response through the notice so compaction cannot keep one without the other.
			return {
				entries: [
					...event.entries,
					{ type: "context_edit" as const, targetId: event.messageEntryId, replacement: null },
					{ type: "custom_message" as const, customType: NOT_RUN_NOTICE_TYPE, content: NOT_RUN_NOTICES[reason], display: false, details: { responseEntryId: event.messageEntryId } },
				],
				continue: true,
			};
		}
		stopRun(ctx, error);
		return { continue: false };
	});
	// pi can start threshold compaction while preparing a queued turn, even after aborting its request.
	pi.on("session_before_compact", (event) => {
		if (stoppingWithError && event.reason === "threshold") return { cancel: true };
	});
	pi.on("agent_settled", () => { stoppingWithError = false; });
	// Registered after the session core's handler, which anchors notices to the messages as recorded.
	pi.on("context", (event, ctx) => {
		// Requests declare no tools, so a provider would reject other tools' calls: stop before sending one.
		const unsupported = unsupportedToolNames(event.messages);
		rejectedContext = unsupported.length > 0;
		if (rejectedContext) {
			stopRun(ctx, `this session calls tools other than ipython (${unsupported.join(", ")}), which REPL mode cannot send to the model. Resume it in Tool mode, or start a new session`);
			return undefined;
		}
		const messages = rebuildReplContext(event.messages, ctx.sessionManager);
		return messages ? { messages } : undefined;
	});

	// pi may retain the aborted request for idle cache warming with a fresh signal.
	pi.on("cache_warming_decision", () => rejectedContext ? { action: "stop" } : undefined);

	// Scripted runs answer with the last user message's Final answer, as pi prints only the last assistant message.
	// JSON clients read it from the entry's `entry_appended` event. Print mode routes `process.stdout` to stderr
	// and prints only an assistant message, so the answer goes straight to fd 1, once, as the process quits.
	pi.on("session_shutdown", async (event, ctx) => {
		if (event.reason !== "quit" || (ctx.mode !== "print" && ctx.mode !== "json")) return;
		const answer = speech.latestFinalAnswer();
		// pi keeps a non-zero exit code of its own.
		if (answer === undefined || stoppedWithError) process.exitCode = 1;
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
