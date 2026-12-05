// Cell tags (ADR 0009): the short label at the start of each Cell result while Collapse is on, so the model can name
// past Cells. Numbers are derived from session entries, so they continue after Kernel replacement and resume, and
// are unique across every branch of the session file.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

/** A Cell tag as the model sees it: `[c12]`. */
export const formatCellTag = (n: number): string => `[c${n}]`;

const LEADING_TAG = /^\[c([1-9]\d*)\]\n/;

/** The number of the Cell tag a result text starts with, if any. */
export function leadingCellTag(text: string): number | undefined {
	const match = LEADING_TAG.exec(text);
	return match ? Number(match[1]) : undefined;
}

/** The highest Cell tag on any `toolName` result in these entries (all branches), or 0. */
export function highestCellTag(entries: readonly SessionEntry[], toolName: string): number {
	let highest = 0;
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== toolName) continue;
		const first = entry.message.content[0];
		const n = first?.type === "text" ? leadingCellTag(first.text) : undefined;
		if (n !== undefined && n > highest) highest = n;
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

	/** The next tag; `entries` are all of the session's entries, every branch included. */
	next(entries: readonly SessionEntry[], toolName: string): string {
		this.last = Math.max(this.last, highestCellTag(entries, toolName)) + 1;
		return formatCellTag(this.last);
	}
}
