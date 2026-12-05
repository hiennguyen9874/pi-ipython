// Compacted-Cells notice (ADR 0009): after a pi compaction summarizes tagged Cells, tell the model which tags it
// summarized, so `pi.context.original(tag)` can read them back even when the model never collapsed anything.

import type { CompactionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { cellTagOf } from "./cell-tags.ts";
import { COMPACTED_CELLS_TYPE, formatTags } from "./collapse.ts";

export { COMPACTED_CELLS_TYPE };
/** The tag list is at most about this many characters; a longer one names only its ends and the count. */
export const COMPACTED_TAGS_MAX_CHARS = 500;

/**
 * The Cell tags the latest compaction on `branch` (root to leaf, as stored) summarized, ascending: the tagged Cell
 * results from where the previous compaction's kept tail starts (the branch's root without one) up to the first entry
 * the latest one keeps. Cells hidden by a committed Collapse count too: their raw entries are in that range.
 *
 * The latest compaction is read from the branch, not from pi's `session_compact` event: pi finds the entry it reports
 * by its summary text, so two compactions with the same summary would report the older one.
 */
export function compactedTags(branch: readonly SessionEntry[], toolName: string): number[] {
	const at = branch.findLastIndex((entry) => entry.type === "compaction");
	if (at < 0) return [];
	const compaction = branch[at] as CompactionEntry;
	const before = branch.slice(0, at);
	const previous = before.findLast((entry): entry is CompactionEntry => entry.type === "compaction");
	let start = 0;
	if (previous) {
		const kept = before.findIndex((entry) => entry.id === previous.firstKeptEntryId);
		start = kept < 0 ? before.indexOf(previous) : kept;
	}
	const kept = before.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
	const end = kept < 0 ? before.length : kept;
	const tags = before.slice(start, end).flatMap((entry) =>
		entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === toolName
			? (cellTagOf(entry.message) ?? [])
			: []);
	return [...new Set(tags)].sort((a, b) => a - b);
}

/** The notice for a compaction that summarized `tags` (ascending, at least one). */
export function compactedCellsNotice(tags: readonly number[]): string {
	const first = tags[0]!;
	const listed = formatTags(tags);
	const named = listed.length <= COMPACTED_TAGS_MAX_CHARS ? listed : `c${first} … c${tags.at(-1)} (${tags.length} Cells)`;
	const readBack = `\`await pi.context.original("c${first}")\``;
	return [
		"[compacted-cells]",
		"",
		tags.length === 1
			? `Compaction summarized your Cell ${named}. Its original stays in the session: ${readBack} returns its code and result.`
			: `Compaction summarized your Cells ${named}. Their originals stay in the session: ${readBack} returns one's code and result.`,
	].join("\n");
}
