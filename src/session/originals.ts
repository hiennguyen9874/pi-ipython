// Originals (ADR 0009): `harness.context.original(tag)` reads a Cell's code and result back from pi's raw session history on
// the active branch, ancestors pi compaction has summarized included. It is read-only: the context is unchanged and no
// entry is appended beyond the Cell's own history. Collapse headers and Compacted-Cells notices point the model here,
// so it keeps working after the feature is turned off while the branch carries either.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { cellTagOf } from "./cell-tags.ts";
import { element, LEADING_CELL_TAG } from "./harness-markup.ts";

export const PI_CONTEXT_ORIGINAL_REQUEST = "harness.context.original";
export const COLLAPSE_OFF_ERROR = "Collapse is turned off (contextManagement.collapse: false)";

/**
 * The custom entry a Collapse commit appends next to its `context_edit` entries. It marks the edits as pi-ipython's:
 * pi's own recovery and other extensions write `context_edit` entries too, so an edit alone proves nothing.
 */
export const COLLAPSE_COMMIT_TYPE = "ipython_collapse";

/** Custom type of the Compacted-Cells notice (sent by compacted-cells.ts). */
export const COMPACTED_CELLS_TYPE = "ipython_compacted_cells";

/** The Cell tag number a request names: `12`, `"c12"`, `"[c12]"` or `'<cell id="c12"/>'`; undefined for anything else. */
export function parseCellTag(tag: unknown): number | undefined {
	if (typeof tag === "number") return Number.isSafeInteger(tag) && tag > 0 ? tag : undefined;
	if (typeof tag !== "string") return undefined;
	const match = /^\s*(?:c([1-9]\d*)|\[c([1-9]\d*)\]|<cell\s+id="c([1-9]\d*)"\s*\/?>)\s*$/.exec(tag);
	const n = match ? Number(match[1] ?? match[2] ?? match[3]) : NaN;
	return Number.isSafeInteger(n) ? n : undefined;
}

/** Whether the active branch carries something that points the model to original(): a committed Collapse or a Compacted-Cells notice. */
export function pointsToOriginals(branch: readonly SessionEntry[]): boolean {
	return branch.some((entry) => (entry.type === "custom" && entry.customType === COLLAPSE_COMMIT_TYPE) ||
		(entry.type === "custom_message" && entry.customType === COMPACTED_CELLS_TYPE));
}

/**
 * The original code and result text of the Cell tagged `c<n>` on `branch` (root to leaf, as stored), with image
 * blocks reported rather than re-sent. Throws when no ipython result on the branch carries that tag.
 */
export function readOriginal(branch: readonly SessionEntry[], n: number, toolName: string): string {
	const label = `c${n}`;
	const at = branch.findIndex((entry) => entry.type === "message" && entry.message.role === "toolResult" &&
		entry.message.toolName === toolName && cellTagOf(entry.message) === n);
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

	const blocks = result.content.map((block, i) => {
		if (block.type === "image") return `[image ${block.mimeType}: not re-sent]`;
		// The stored text starts with the Cell tag line (`[c12]` in older sessions); the elements below name the tag instead.
		return i === 0 ? block.text.replace(LEADING_CELL_TAG, "") : block.text;
	});
	const text = blocks.filter((block, i) => block !== "" || i > 0).join("\n");
	return [
		element("cell", { id: label, part: "code" }, code ?? "(code not found on the current branch)"),
		element("cell", { id: label, part: "result", error: result.isError }, text === "" ? "(no output)" : text),
	].join("\n");
}
