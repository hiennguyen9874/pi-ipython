// Compacted-Cells notice (ADR 0009): after a pi compaction summarizes tagged Cells, tell the model which tags it
// summarized, so `harness.context.original(tag)` can read them back even when the model never collapsed anything.

import { buildSessionProjection, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { formatTags, projectedTags } from "./collapse.ts";
import { element } from "./harness-markup.ts";
import { COMPACTED_CELLS_TYPE } from "./originals.ts";

export { COMPACTED_CELLS_TYPE };
/** The tag list is at most about this many characters; a longer one names only its ends and the count. */
export const COMPACTED_TAGS_MAX_CHARS = 500;

/**
 * The Cell tags the latest compaction on `branch` (root to leaf, as stored) summarized, ascending: those the context
 * showed just before it, as visible Cell results or inside a visible Collapsed span, and no longer shows after it.
 * Comparing projections, not raw entry ranges, counts the Cells of a Collapse whose header was summarized even when pi
 * keeps their omitted raw entries, and skips tags an earlier compaction already summarized.
 *
 * The latest compaction is read from the branch, not from pi's `session_compact` event: pi finds the entry it reports
 * by its summary text, so two compactions with the same summary would report the older one.
 */
export function compactedTags(branch: readonly SessionEntry[], toolName: string): number[] {
	const at = branch.findLastIndex((entry) => entry.type === "compaction");
	if (at < 1) return [];
	const shownUpTo = (end: number) => {
		const entries = branch.slice(0, end + 1);
		const projection = buildSessionProjection(entries, entries[end]!.id).entries;
		return projectedTags({ branch: entries, projection, toolName });
	};
	const after = shownUpTo(at);
	return [...shownUpTo(at - 1)].filter((n) => !after.has(n)).sort((a, b) => a - b);
}

/** The notice for a compaction that summarized `tags` (ascending, at least one). */
export function compactedCellsNotice(tags: readonly number[]): string {
	const first = tags[0]!;
	const listed = formatTags(tags);
	const named = listed.length <= COMPACTED_TAGS_MAX_CHARS ? listed : `c${first} … c${tags.at(-1)} (${tags.length} Cells)`;
	const readBack = `\`await harness.context.original("c${first}")\``;
	return element("compacted-cells", {}, tags.length === 1
		? `Compaction summarized your Cell ${named}. Its original stays in the session: ${readBack} returns its code and result.`
		: `Compaction summarized your Cells ${named}. Their originals stay in the session: ${readBack} returns one's code and result.`);
}
