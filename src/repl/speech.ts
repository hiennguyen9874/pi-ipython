// How a Cell speaks to the user in REPL mode: `say(text)` shows a Progress message at once, and `finish(answer)`
// gives the Final answer and ends the model's work on the latest user message (ADR 0009).

import { type ExtensionAPI, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { disposeCellOutput } from "../kernel/client.ts";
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
from rlm.repl import host_notify as _pi_ipython_host_notify, StopCell as _pi_ipython_StopCell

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
    Once per user message: a later call raises RuntimeError."""
    global ${ANSWERED_FLAG}
    if not isinstance(answer, str):
        raise TypeError(f"finish() takes a str, got {type(answer).__name__}")
    if ${ANSWERED_FLAG}:
        raise RuntimeError("finish() was already called for this user message")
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
export function registerSpeech(pi: ExtensionAPI): { coreOptions: SessionCoreOptions; finalAnswer: FinalAnswerHooks } {
	for (const type of [PROGRESS_ENTRY_TYPE, FINAL_ANSWER_ENTRY_TYPE]) {
		pi.registerEntryRenderer<{ text?: unknown }>(type, (entry) =>
			typeof entry.data?.text === "string" ? new Markdown(entry.data.text, 1, 0, getMarkdownTheme()) : undefined);
	}
	/** The latest user message has its Final answer. */
	let answered = false;
	/** A Final answer was given since the tool last asked. */
	let unconsumed = false;
	/** The Kernel may still hold an earlier user message's answer. */
	let kernelAnswered = false;

	pi.on("message_end", ({ message }) => {
		if (message.role !== "user") return;
		answered = false;
		unconsumed = false;
	});

	return {
		coreOptions: {
			kernelNames: { code: SPEECH_CODE, names: ["say", "finish"] },
			notifyHandlers: {
				[SAY_NOTIFY_TYPE]: ({ text }) => {
					if (typeof text === "string") pi.appendEntry(PROGRESS_ENTRY_TYPE, { text });
				},
				[FINISH_NOTIFY_TYPE]: ({ text }) => {
					// Already answered only when a fresh Kernel missed the slot: keep the first answer.
					if (typeof text !== "string" || answered) return;
					answered = true;
					unconsumed = true;
					kernelAnswered = true;
					pi.appendEntry(FINAL_ANSWER_ENTRY_TYPE, { text });
				},
			},
		},
		finalAnswer: {
			prepareCell: async (kernel, signal) => {
				if (answered || !kernelAnswered) return;
				// A Kernel process that is gone took its slot with it.
				if (kernel.isRunning) {
					const result = await kernel.execute(`${ANSWERED_FLAG} = False`, { signal, quiet: true });
					disposeCellOutput(result.output);
					if (result.status === "aborted") return;
					if (result.status !== "ok") throw new Error(`Could not reset the Final answer slot: ${result.error?.evalue ?? "unknown error"}`);
				}
				kernelAnswered = false;
			},
			takeAnswered: () => {
				const given = unconsumed;
				unconsumed = false;
				return given;
			},
		},
	};
}
