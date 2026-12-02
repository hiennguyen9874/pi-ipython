// How a Cell speaks to the user in REPL mode: `say(text)` shows a Progress message at once (ADR 0009).

import { type ExtensionAPI, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import type { SessionCoreOptions } from "../session/core.ts";

/** The custom entry holding a Progress message: display-only, never in the model's context. */
export const PROGRESS_ENTRY_TYPE = "ipython_progress";

/** The `host_notify` message `say()` sends. */
const SAY_NOTIFY_TYPE = "say";

// Synchronous: a one-way frame, ordered with the Cell's stdout, so the user sees it while the Cell runs.
// The echo tells the model exactly what the user saw, even for computed text.
const SAY_CODE = `
from rlm.repl import host_notify as _pi_ipython_host_notify

# Use the Kernel's tagged writer even when the Cell redirects sys.stdout.
_pi_ipython_progress_stdout = _pi_ipython_sys.stdout

def say(text):
    """Show text to the user now as a Progress message, and print it into the Cell's output. Returns None."""
    if not isinstance(text, str):
        raise TypeError(f"say() takes a str, got {type(text).__name__}")
    _pi_ipython_host_notify({"type": ${JSON.stringify(SAY_NOTIFY_TYPE)}, "text": text})
    print(text, file=_pi_ipython_progress_stdout)
`.trim();

/**
 * Binds `say` in every Kernel and shows each Progress message as a Markdown custom entry. Not `sendMessage`:
 * pi defers that until the turn ends.
 */
export function registerSpeech(pi: ExtensionAPI): SessionCoreOptions {
	pi.registerEntryRenderer<{ text?: unknown }>(PROGRESS_ENTRY_TYPE, (entry) =>
		typeof entry.data?.text === "string" ? new Markdown(entry.data.text, 1, 0, getMarkdownTheme()) : undefined);
	return {
		kernelNames: { code: SAY_CODE, names: ["say"] },
		notifyHandlers: {
			[SAY_NOTIFY_TYPE]: ({ text }) => {
				if (typeof text === "string") pi.appendEntry(PROGRESS_ENTRY_TYPE, { text });
			},
		},
	};
}
