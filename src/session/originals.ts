// Originals (ADR 0009): `pi.context.original(tag)` reads a Cell's code and result back from pi's raw session history on
// the active branch, ancestors pi compaction has summarized included. It is read-only: the context is unchanged and no
// entry is appended beyond the Cell's own history. Collapse headers point the model here, so it keeps working after
// the feature is turned off while the branch carries a committed Collapse.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

export const PI_CONTEXT_ORIGINAL_REQUEST = "pi.context.original";
export const COLLAPSE_OFF_ERROR = "Collapse is turned off (contextManagement.collapse: false)";

/** How every Collapse header starts; a committed Collapse is a `context_edit` whose replacement starts with it. */
export const COLLAPSE_HEADER_PREFIX = "[collapsed ";

/** The Cell tag number a request names: `12`, `"c12"` or `"[c12]"`; undefined for anything else. */
export function parseCellTag(tag: unknown): number | undefined {
	if (typeof tag === "number") return Number.isSafeInteger(tag) && tag > 0 ? tag : undefined;
	if (typeof tag !== "string") return undefined;
	const match = /^\s*\[?c([1-9]\d*)\]?\s*$/.exec(tag);
	const n = match ? Number(match[1]) : NaN;
	return Number.isSafeInteger(n) ? n : undefined;
}

/** Whether the active branch carries a committed Collapse. */
export function hasCommittedCollapse(branch: readonly SessionEntry[]): boolean {
	return branch.some((entry) => {
		if (entry.type !== "context_edit" || entry.replacement === null) return false;
		const { content } = entry.replacement;
		const first = typeof content === "string" ? content : content.find((block) => block.type === "text")?.text;
		return typeof first === "string" && first.startsWith(COLLAPSE_HEADER_PREFIX);
	});
}

/**
 * The original code and result text of the Cell tagged `c<n>` on `branch` (root to leaf, as stored), with image
 * blocks reported rather than re-sent. Throws when no ipython result on the branch carries that tag.
 */
export function readOriginal(branch: readonly SessionEntry[], n: number, toolName: string): string {
	const label = `c${n}`;
	const at = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "toolResult" &&
		entry.message.toolName === toolName && (entry.message.details as { cellTag?: unknown } | undefined)?.cellTag === n);
	if (at < 0) throw new Error(`Unknown Cell tag ${label}: no Cell on the current branch has it`);
	const result = (branch[at] as Extract<SessionEntry, { type: "message" }>).message;
	if (result.role !== "toolResult") throw new Error(`Unknown Cell tag ${label}`);

	let code: string | undefined;
	for (let i = at - 1; i >= 0 && code === undefined; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const call = entry.message.content.find((block) => block.type === "toolCall" && block.id === result.toolCallId);
		if (call?.type !== "toolCall") continue;
		const args = call.arguments as { code?: unknown } | undefined;
		code = typeof args?.code === "string" ? args.code : `(no code; arguments ${JSON.stringify(call.arguments ?? null)})`;
	}

	const tagLine = `[${label}]`;
	const blocks = result.content.map((block, i) => {
		if (block.type === "image") return `[image ${block.mimeType}: not re-sent]`;
		// The stored text starts with the Cell tag line; the heading below names the tag instead.
		if (i === 0 && block.text.startsWith(`${tagLine}\n`)) return block.text.slice(tagLine.length + 1);
		return i === 0 && block.text === tagLine ? "" : block.text;
	});
	const text = blocks.filter((block, i) => block !== "" || i > 0).join("\n");
	return [
		`[${label} original code]`,
		code ?? "(code not found on the current branch)",
		`[${label} original result${result.isError ? " (error)" : ""}]`,
		text === "" ? "(no output)" : text,
	].join("\n");
}
