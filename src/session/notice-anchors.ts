// Notices sent after a compaction (Python-state and Compacted-Cells notices) that pi defers during a run are carried at
// the end of the next request, but pi stores them at turn end, after that turn's messages. The `context` hook puts each
// one back after the message it followed (its anchor); notices of one compaction share an anchor and keep their order. A
// Collapse can omit that message (ADR 0009); the notice then follows the nearest message still visible before it, which
// is the Collapse header when the anchor was inside the span. A later compaction can summarize the message while
// keeping the notice; the notice then follows the compaction summary, which stands in for everything before it.

import type { ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";

/** A custom entry that records a deferred notice's anchor, so its place survives resume. Not part of the context. */
export const STATE_NOTICE_ANCHOR_TYPE = "ipython_state_anchor";

type Message = { role: string; timestamp?: number; toolCallId?: string };

/** Where a deferred notice goes: after the `occurrence`-th message with `key`, counting matches because timestamps can collide. */
export interface NoticeAnchor {
	key: string;
	occurrence: number;
	/** The raw entry of the anchor message, when it has one: it locates the anchor once a Collapse omits it. */
	entryId?: string;
}

/** Matches messages across requests; `context` handlers get copies, not the same objects. */
export function messageKey(m: Message): string {
	return `${m.role}:${m.timestamp ?? ""}:${m.toolCallId ?? ""}`;
}

/** The anchor for a notice that follows the last of `messages`. */
export function anchorAfter(messages: readonly Message[], projection: readonly ProjectedSessionEntry[]): NoticeAnchor | undefined {
	const last = messages.at(-1);
	if (!last) return undefined;
	const key = messageKey(last);
	const occurrence = messages.filter((m) => messageKey(m) === key).length;
	const entryId = projection.findLast((p) => p.messages.some((m) => messageKey(m) === key))?.sourceEntry.id;
	return { key, occurrence, ...(entryId ? { entryId } : {}) };
}

/** The index in `messages` that a notice anchored at `anchor` follows, or -1 when its anchor is no longer there. */
export function anchorIndex(messages: readonly Message[], anchor: NoticeAnchor, projection: () => readonly ProjectedSessionEntry[]): number {
	const at = nthIndex(messages, anchor.key, anchor.occurrence);
	if (at >= 0 || anchor.entryId === undefined) return at;
	const visible = visibleAnchor(projection(), anchor.entryId) ?? summaryAnchor(projection());
	return visible ? nthIndex(messages, visible.key, visible.occurrence) : -1;
}

/**
 * Where a notice goes whose anchor compaction summarized while the notice itself was kept: after the compaction summary.
 * Only meaningful for a notice the projection still holds; one on another branch is not in it at all.
 */
export function summaryAnchor(projection: readonly ProjectedSessionEntry[]): ReturnType<typeof visibleAnchor> {
	const compaction = projection.find((p) => p.sourceEntry.type === "compaction");
	return compaction ? visibleAnchor(projection, compaction.sourceEntry.id) : undefined;
}

/**
 * The entry a notice anchored at `entryId` follows in this projection: the anchor itself, or the nearest earlier entry
 * still visible when an edit omitted it. Undefined when the anchor is not in the projection (compacted or on another branch).
 */
export function visibleAnchor(
	projection: readonly ProjectedSessionEntry[],
	entryId: string,
): { entryId: string; key: string; occurrence: number } | undefined {
	const at = projection.findIndex((p) => p.sourceEntry.id === entryId);
	for (let i = at; i >= 0; i--) {
		const last = projection[i]!.messages.at(-1);
		if (!last) continue;
		const key = messageKey(last);
		const occurrence = projection.slice(0, i + 1).flatMap((p) => p.messages).filter((m) => messageKey(m) === key).length;
		return { entryId: projection[i]!.sourceEntry.id, key, occurrence };
	}
	return undefined;
}

/** The anchors recorded in `entries`, by notice id. */
export function savedAnchors(entries: readonly SessionEntry[]): Map<string, NoticeAnchor> {
	const anchors = new Map<string, NoticeAnchor>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== STATE_NOTICE_ANCHOR_TYPE) continue;
		const { noticeId, ...anchor } = entry.data as NoticeAnchor & { noticeId: string };
		anchors.set(noticeId, anchor);
	}
	return anchors;
}

function nthIndex(messages: readonly Message[], key: string, occurrence: number): number {
	let remaining = occurrence;
	return messages.findIndex((m) => messageKey(m) === key && --remaining === 0);
}
