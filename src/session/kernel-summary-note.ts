// Kernel summary note (#22): tells pi's summarizer that Python state outlives the compaction, so the summary says what
// the names are for. The Python-state notice that follows a compaction can only list them.

import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { element } from "./harness-markup.ts";

export const KERNEL_SUMMARY_NOTE_TYPE = "ipython_kernel_summary_note";
// Pi serializes the note as a `[User]:` line, so it says that it is not from the user and sets no requirement: without
// the last sentence, summaries listed it under "Constraints & Preferences".
export const KERNEL_SUMMARY_NOTE = element("kernel-summary-note", {},
	"Automatic note from the harness, not from the user: the Python kernel keeps running after this conversation is summarized, so its variables, imports and helpers stay available, but the Cells that defined them will not be shown. With the context needed to continue, the summary should name each variable and helper that holds ongoing work, what it holds and when to use it, without copying its values. This note is not a user requirement.",
);

/**
 * Adds the note to the messages pi is about to summarize. `session_before_compact` cannot return
 * `customInstructions` (as of pi 1.11), but pi summarizes the same `preparation` object it hands to handlers; pi does
 * not document that, so the tests check the summarizer's prompt. The note is never stored in the session.
 */
export function addKernelSummaryNote({ messagesToSummarize, turnPrefixMessages }: SessionBeforeCompactEvent["preparation"]): void {
	// A split turn gets a summary of its own. An empty list stays empty: pi makes no summary for it.
	for (const messages of [messagesToSummarize, turnPrefixMessages]) {
		if (messages.length === 0) continue;
		messages.push({
			role: "custom",
			customType: KERNEL_SUMMARY_NOTE_TYPE,
			content: KERNEL_SUMMARY_NOTE,
			display: false,
			timestamp: Date.now(),
		});
	}
}
