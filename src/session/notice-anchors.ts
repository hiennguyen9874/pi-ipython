// Python-state notices pi defers during a run are carried at the end of the next request, but pi stores them at turn end,
// after that turn's messages. The `context` hook puts each one back after the message it followed (its anchor). A
// Collapse can omit that message (ADR 0009); the notice then follows the nearest message still visible before it, which
// is the Collapse header when the anchor was inside the span.

import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";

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
	const visible = visibleAnchor(projection(), anchor.entryId);
	return visible ? nthIndex(messages, visible.key, visible.occurrence) : -1;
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

function nthIndex(messages: readonly Message[], key: string, occurrence: number): number {
	let remaining = occurrence;
	return messages.findIndex((m) => messageKey(m) === key && --remaining === 0);
}
