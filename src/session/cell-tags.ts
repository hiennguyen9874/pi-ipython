// Cell tags (ADR 0009): the short label at the start of each Cell result while Collapse is on, so the model can name
// past Cells. The number is kept in the result's details, never read back from its text, so Cell output cannot forge
// one. Numbers are derived from session entries, so they continue after Kernel replacement and resume, and are unique
// across every branch of the session file.

import type { ImageContent, TextContent, ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cellTagLine } from "./harness-markup.ts";

/** The tag number a result's details carry, if any. */
export function cellTagOf(message: ToolResultMessage): number | undefined {
	const n = (message.details as { cellTag?: unknown } | undefined)?.cellTag;
	return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** The highest Cell tag on any result in these entries (all branches), or 0. */
function highestCellTag(entries: readonly SessionEntry[]): number {
	let highest = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;
		highest = Math.max(highest, cellTagOf(entry.message) ?? 0);
	}
	return highest;
}

/** Hands out Cell tags: one past the highest seen, in the session file or handed out by this process. */
export class CellTags {
	private last = 0;

	/** A new session file: forget tags handed out for the previous one. */
	reset(): void {
		this.last = 0;
	}

	/**
	 * `message` with the next tag (`<cell id="c12"/>` on its own line) before its content and its number in its details.
	 * `entries` are all of the session's entries, every branch included.
	 */
	tag(message: ToolResultMessage, entries: readonly SessionEntry[]): ToolResultMessage {
		this.last = Math.max(this.last, highestCellTag(entries)) + 1;
		const label = cellTagLine(this.last);
		const [first, ...rest] = message.content;
		const content: (TextContent | ImageContent)[] = first?.type === "text"
			? [{ ...first, text: `${label}\n${first.text}` }, ...rest]
			: [{ type: "text", text: label }, ...message.content];
		return { ...message, content, details: { ...(message.details as object | undefined), cellTag: this.last } };
	}
}
