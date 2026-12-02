// How a Cell speaks to the user in REPL mode: `say(text)` shows a Progress message at once, and `finish(answer)`
// gives the Final answer and ends the model's work on the latest user message (ADR 0009).

import { type ExtensionAPI, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { disposeCellOutput } from "../kernel/client.ts";
import { BACKGROUND_NOTICE_TYPE } from "../session/background-notices.ts";
import type { SessionCoreOptions } from "../session/core.ts";
import type { FinalAnswerHooks } from "../tool/ipython-tool.ts";

/** The custom entry holding a Progress message: display-only, never in the model's context. */
export const PROGRESS_ENTRY_TYPE = "ipython_progress";
/** The custom entry holding a Final answer, in `data.text`: display-only, never in the model's context. */
export const FINAL_ANSWER_ENTRY_TYPE = "ipython_final_answer";

/** The `host_notify` messages `say()` and `finish()` send. */
const SAY_NOTIFY_TYPE = "say";
const FINISH_NOTIFY_TYPE = "finish";

/** The Kernel's record that the latest user message has its Final answer. */
const ANSWERED_FLAG = "_pi_ipython_final_answered";

// Synchronous: a one-way frame, ordered with the Cell's stdout, so the user sees it while the Cell runs.
// The echo tells the model exactly what the user saw, even for computed text.
const SPEECH_CODE = `
import asyncio as _pi_ipython_asyncio
from rlm.repl import active_cell_task as _pi_ipython_active_cell_task, host_notify as _pi_ipython_host_notify, StopCell as _pi_ipython_StopCell

# Use the Kernel's tagged writer even when the Cell redirects sys.stdout.
_pi_ipython_progress_stdout = _pi_ipython_sys.stdout

def say(text):
    """Show text to the user now as a Progress message, and print it into the Cell's output. Returns None."""
    if not isinstance(text, str):
        raise TypeError(f"say() takes a str, got {type(text).__name__}")
    _pi_ipython_host_notify({"type": ${JSON.stringify(SAY_NOTIFY_TYPE)}, "text": text})
    print(text, file=_pi_ipython_progress_stdout)

${ANSWERED_FLAG} = False

def finish(answer):
    """Give the Final answer to the latest user message, print it into the Cell's output, and end the Cell.
    Call from the Cell itself, not from a background task or thread. A later call for the same user
    message raises RuntimeError."""
    global ${ANSWERED_FLAG}
    if not isinstance(answer, str):
        raise TypeError(f"finish() takes a str, got {type(answer).__name__}")
    try:
        task = _pi_ipython_asyncio.current_task()
    except RuntimeError:
        task = None
    if task is None or task is not _pi_ipython_active_cell_task():
        raise RuntimeError("finish() must be called from the running Cell, not a background task or thread")
    if ${ANSWERED_FLAG}:
        raise RuntimeError("finish() was already called for this user message")
    answer = str.__str__(answer)
    _pi_ipython_host_notify({"type": ${JSON.stringify(FINISH_NOTIFY_TYPE)}, "text": answer})
    ${ANSWERED_FLAG} = True
    print(answer, file=_pi_ipython_progress_stdout)
    # Ends the Cell as a normal end; finally blocks still run.
    raise _pi_ipython_StopCell()
`.trim();

/**
 * Binds `say` and `finish` in every Kernel and shows their text as Markdown custom entries. Not `sendMessage`:
 * pi defers that until the turn ends. Each user message gets one Final answer; the Kernel keeps the
 * slot so a second `finish()` raises, and it is cleared before the first Cell after the next user message.
 */
export function registerSpeech(pi: ExtensionAPI): {
	coreOptions: SessionCoreOptions;
	finalAnswer: FinalAnswerHooks;
	/** The latest user message's Final answer, if it has one. */
	latestFinalAnswer: () => string | undefined;
} {
	for (const type of [PROGRESS_ENTRY_TYPE, FINAL_ANSWER_ENTRY_TYPE]) {
		pi.registerEntryRenderer<{ text?: unknown }>(type, (entry) =>
			typeof entry.data?.text === "string" ? new Markdown(entry.data.text, 1, 0, getMarkdownTheme()) : undefined);
	}
	/** The latest user message's Final answer. */
	let answer: string | undefined;
	/** The Kernel may still hold an earlier user message's answer. */
	let kernelAnswered = false;
	let previousCellSignal: AbortSignal | undefined;

	// A Background-command notice starts a turn without a user message: it gets its own Final answer too.
	pi.on("message_end", ({ message }) => {
		if (message.role !== "user" && !(message.role === "custom" && message.customType === BACKGROUND_NOTICE_TYPE && message.display)) return;
		answer = undefined;
	});

	return {
		coreOptions: {
			kernelNames: { code: SPEECH_CODE, names: ["say", "finish"] },
			notifyHandlers: {
				[SAY_NOTIFY_TYPE]: ({ text }) => {
					if (typeof text === "string") pi.appendEntry(PROGRESS_ENTRY_TYPE, { text });
				},
			},
		},
		finalAnswer: {
			prepareCell: async (kernel, signal) => {
				// An aborted Cell may set the flag after the host stops accepting its notifications.
				const mayHoldAnswer = kernelAnswered || previousCellSignal?.aborted;
				// New Kernels start unanswered, but resuming an answered message must reject duplicates.
				const answered = answer !== undefined;
				if (answered || (mayHoldAnswer && kernel.isRunning)) {
					const result = await kernel.execute(`${ANSWERED_FLAG} = ${answered ? "True" : "False"}`, { signal, quiet: true });
					disposeCellOutput(result.output);
					if (result.status === "aborted") return;
					if (result.status !== "ok") throw new Error(`Could not synchronize the Final answer slot: ${result.error?.evalue ?? "unknown error"}`);
				}
				kernelAnswered = answered;
				previousCellSignal = signal;
			},
			acceptAnswer: ({ type, text }) => {
				if (type !== FINISH_NOTIFY_TYPE || typeof text !== "string" || answer !== undefined) return false;
				pi.appendEntry(FINAL_ANSWER_ENTRY_TYPE, { text });
				answer = text;
				kernelAnswered = true;
				return true;
			},
		},
		latestFinalAnswer: () => answer,
	};
}
