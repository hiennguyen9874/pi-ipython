// Collapse (ADR 0009): the model replaces a Collapsed span, a contiguous run of its own completed turns and their Cell
// results, with a summary it wrote. A Cell only stages it (`harness.context.collapse`); pi checks it again at `turn_end` and
// commits it as per-entry `context_edit` entries: the span's first assistant entry gets a host header plus the summary,
// every other entry is omitted. Raw session entries are never modified, so `original()` still reads them.

import { createHash } from "node:crypto";
import {
	estimateTokens,
	type ProjectedSessionEntry,
	type SessionBoundaryDraft,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_NOTICE_TYPE } from "./background-notices.ts";
import { USER_STOP_TYPE } from "./user-stop.ts";
import { cellTagOf } from "./cell-tags.ts";
import { COLLAPSE_COMMIT_TYPE, COMPACTED_CELLS_TYPE, parseCellTag } from "./originals.ts";
import { element, LEADING_CELL_TAG, openTag } from "./harness-markup.ts";

/** Custom type of the notice that a staged Collapse failed its turn-end check. */
export const COLLAPSE_FAILED_TYPE = "ipython_collapse_failed";
/** Custom type of the Context-pressure notice. Here, not in `context-pressure.ts`, which imports this module. */
export const CONTEXT_PRESSURE_TYPE = "ipython_context_pressure";

/** What the harness's own notices that no span may hold are, by custom type, in Collapse errors. */
export const NOTICE_LABELS: Readonly<Record<string, string>> = {
	ipython_state: "a Python-state notice",
	[COMPACTED_CELLS_TYPE]: "a Compacted-Cells notice",
	ipython_state_lost: "a State-loss notice",
	ipython_branch_switch: "a Branch-switch notice",
	[USER_STOP_TYPE]: "a User-stop notice",
	[COLLAPSE_FAILED_TYPE]: "a Collapse-failure notice",
};

type AgentMessage = ProjectedSessionEntry["messages"][number];
type AssistantContent = AssistantMessage["content"][number] | { type: "image" };

export const PI_CONTEXT_COLLAPSE_REQUEST = "harness.context.collapse";
/** Header plus summary may take at most this share of the span's text as currently visible. */
const MAX_VISIBLE_SHARE = 0.5;
/**
 * Every Collapse costs a prompt-cache miss from the span's start, so it must save at least this many tokens in pi's
 * estimate, or `MIN_SAVING_SHARE` of the current context estimate when that is larger.
 */
export const MIN_SAVING_TOKENS = 4_000;
export const MIN_SAVING_SHARE = 0.05;
/** The summary length, in characters, that a suggested span's saving assumes. A summary has no limit of its own. */
const ASSUMED_SUMMARY_CHARS = 4_000;
/** Notices a span may hold: a finished command's report, and the one-off advice that a Collapse acts on. */
const COLLAPSIBLE_NOTICES: ReadonlySet<string> = new Set([BACKGROUND_NOTICE_TYPE, CONTEXT_PRESSURE_TYPE]);

/** What the commit marker (`COLLAPSE_COMMIT_TYPE`) stores: enough to recognize the header among visible entries. */
export interface CollapseRecord {
	/** The entry whose content the header replaced. */
	headerEntryId: string;
	/** Every Cell tag the span covers, ascending; nested spans are flattened into it. */
	tags: number[];
	/** The header plus summary, as committed. */
	text: string;
}

/** One model-visible message of the projection with the raw entry it came from. */
interface Item {
	entry: SessionEntry;
	message: AgentMessage;
}

/** What a span is made of: a finished turn, an earlier Collapsed span (its header), or something no span may hold. */
type Unit =
	| { kind: "turn" | "collapsed"; items: Item[]; tags: number[] }
	| { kind: "blocked"; items: Item[]; reason: string };
type SpanUnit = Extract<Unit, { kind: "turn" | "collapsed" }>;

/** A span that passed every check: what the commit appends, and what the receipt reports. */
export interface CheckedSpan {
	tags: number[];
	/** Raw entry ids of the visible items in the span, in order; the first is an assistant entry. */
	entryIds: string[];
	/** Why the ends moved, in the receipt's words. */
	widened: string[];
	text: string;
	/** About how many tokens the Collapse saves: pi's estimate of the span as visible minus header plus summary. */
	savedTokens: number;
	/** Hash of the span's visible entries and messages: the commit must find exactly these. */
	fingerprint: string;
}

export class CollapseError extends Error {}

/** `c3-c5, c9`: tags with runs folded. */
export function formatTags(tags: readonly number[]): string {
	const runs: string[] = [];
	for (let i = 0; i < tags.length; i++) {
		let j = i;
		while (j + 1 < tags.length && tags[j + 1] === tags[j]! + 1) j++;
		runs.push(i === j ? `c${tags[i]}` : `c${tags[i]}-c${tags[j]}`);
		i = j;
	}
	return runs.join(", ");
}

/** The text that replaces a Collapsed span: which Cells it replaced and how to read one back, then the summary. */
export function collapseText(tags: readonly number[], summary: string): string {
	return element("collapsed", { cells: formatTags(tags) }, `${collapseHowTo(tags)}\n\n${summary}`);
}

/** The line under a Collapse's tag: which Cells the summary replaced, and how to read one back. */
function collapseHowTo(tags: readonly number[]): string {
	return `You collapsed ${tags.length === 1 ? "Cell" : "Cells"} ${formatTags(tags)} into the summary below. Their originals stay in the session: \`await harness.context.original("c${tags[0]}")\` returns one.`;
}

/**
 * The summary in a Collapse's text, as written (closing tags in it stay escaped), in the current form or the older
 * one (a `[collapsed c1-c2]` line, no closing tag); the whole text if it is neither.
 */
function collapseSummary(text: string, tags: readonly number[]): string {
	const how = `\n${collapseHowTo(tags)}\n\n`;
	const current = `${openTag("collapsed", { cells: formatTags(tags) })}${how}`;
	const close = "\n</collapsed>";
	if (text.startsWith(current) && text.endsWith(close)) return text.slice(current.length, -close.length);
	const legacy = `[collapsed ${formatTags(tags)}]${how}`;
	return text.startsWith(legacy) ? text.slice(legacy.length) : text;
}

/** Committed Collapses on the branch, by header entry; a later commit on the same entry wins. */
function collapseRecords(branch: readonly SessionEntry[], pending: readonly CollapseRecord[] = []): Map<string, CollapseRecord> {
	const records = new Map<string, CollapseRecord>();
	for (const entry of branch) {
		if (entry.type !== "custom" || entry.customType !== COLLAPSE_COMMIT_TYPE) continue;
		const data = entry.data as Partial<CollapseRecord> | undefined;
		if (typeof data?.headerEntryId !== "string" || !Array.isArray(data.tags) || typeof data.text !== "string") continue;
		records.set(data.headerEntryId, data as CollapseRecord);
	}
	// Pending commits come after everything on the branch.
	for (const record of pending) records.set(record.headerEntryId, record);
	return records;
}

/** The record of the Collapse whose header this visible item is, if it is one. */
function headerRecord(item: Item, records: Map<string, CollapseRecord>): CollapseRecord | undefined {
	const record = records.get(item.entry.id);
	if (!record || item.message.role !== "assistant") return undefined;
	const [block, ...rest] = item.message.content;
	return rest.length === 0 && block?.type === "text" && block.text === record.text ? record : undefined;
}

const isResult = (m: AgentMessage): m is ToolResultMessage => m.role === "toolResult";

/**
 * The visible projection in units: an assistant turn (its message and the results of its calls) or an earlier
 * Collapsed span (its header). Anything else is a unit of its own that no span may hold, with the reason.
 */
function units(
	projection: readonly ProjectedSessionEntry[],
	records: Map<string, CollapseRecord>,
	toolName: string,
	currentEntryId: string | undefined,
): Unit[] {
	const items: Item[] = projection.flatMap(({ sourceEntry, messages }) => messages.map((message) => ({ entry: sourceEntry, message })));
	const out: Unit[] = [];
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		const { message } = item;
		const record = headerRecord(item, records);
		if (record) {
			out.push({ kind: "collapsed", items: [item], tags: record.tags });
			continue;
		}
		if (message.role === "assistant") {
			const calls = message.content.flatMap((block) => block.type === "toolCall" ? [block] : []);
			const other = calls.find((call) => call.name !== toolName);
			const ids = new Set(calls.map((call) => call.id));
			const turn = [item];
			while (i + 1 < items.length) {
				const next = items[i + 1]!.message;
				if (!isResult(next) || !ids.has(next.toolCallId)) break;
				turn.push(items[++i]!);
			}
			if (other) {
				out.push({ kind: "blocked", items: turn, reason: `a call to another tool (${other.name})` });
				continue;
			}
			// A text-only reply calls no other tool, so it may sit in a span (e.g. before a Background-command notice).
			// Calls and results go in whole pairs (ADR 0009); the current turn's results are still arriving.
			if (item.entry.id !== currentEntryId && turn.length - 1 < calls.length) {
				out.push({ kind: "blocked", items: turn, reason: "a turn with a Cell call whose result is not visible" });
				continue;
			}
			const lost = turn.find((t) => isResult(t.message) && (t.message.details as { stateLost?: boolean } | undefined)?.stateLost);
			if (lost) {
				out.push({ kind: "blocked", items: turn, reason: `a State-loss notice (in ${tagName(lost.message as ToolResultMessage)})` });
				continue;
			}
			const tags = turn.flatMap((t) => isResult(t.message) ? (cellTagOf(t.message) ?? []) : []);
			out.push({ kind: "turn", items: turn, tags });
			continue;
		}
		if (message.role === "custom" && COLLAPSIBLE_NOTICES.has(message.customType)) {
			out.push({ kind: "turn", items: [item], tags: [] });
			continue;
		}
		out.push({ kind: "blocked", items: [item], reason: describe(message, toolName) });
	}
	return out;
}

function tagName(result: ToolResultMessage): string {
	const n = cellTagOf(result);
	return n === undefined ? "an untagged Cell result" : `c${n}`;
}

/** What a message no span may hold is, for the error. */
function describe(message: AgentMessage, toolName: string): string {
	switch (message.role) {
		case "user": return "a user message";
		case "toolResult": return message.toolName === toolName
			? `a Cell result without its call (${tagName(message)})`
			: `a result of another tool (${message.toolName})`;
		case "custom": return NOTICE_LABELS[message.customType] ?? `a ${message.customType} message`;
		case "compactionSummary": return "a compaction summary";
		case "branchSummary": return "a branch summary";
		default: return `a ${message.role} message`;
	}
}

export interface CheckInput {
	start: number;
	end: number;
	summary: string;
	/** The raw entries on the active branch, root to leaf. */
	branch: readonly SessionEntry[];
	/** The projection as it stands (with any boundary drafts so far). */
	projection: readonly ProjectedSessionEntry[];
	/** The assistant entry of the turn that stages the Collapse: no span may hold it. */
	currentEntryId: string | undefined;
	toolName: string;
	/**
	 * Entries a notice sent after compaction follows in the model's view, with what that notice is ("a Python-state
	 * notice"); pi may store the notice later (deferred notices).
	 */
	noticeAnchors?: ReadonlyMap<string, string>;
	/** Stored notices the model sees at their anchor instead: only the anchor counts for them. */
	movedNotices?: ReadonlySet<string>;
	/** Pi's current context estimate, or null while it is unknown: only `MIN_SAVING_TOKENS` applies then. */
	contextTokens?: number | null;
	/** Collapses committed in this turn's drafts, whose markers are not on the branch yet. */
	pendingRecords?: readonly CollapseRecord[];
}

/** The least a Collapse must save, in tokens: `MIN_SAVING_TOKENS`, or a share of a known, larger context estimate. */
function minimumSaving(contextTokens: number | null | undefined): number {
	return Math.max(MIN_SAVING_TOKENS, contextTokens == null ? 0 : Math.ceil(contextTokens * MIN_SAVING_SHARE));
}

/** `12345` as `12,345`. */
const formatCount = (n: number) => n.toLocaleString("en-US");

/** An error names at most this many things a span may not hold; the rest are counted. */
const BLOCKER_LIMIT = 5;

/** The last Cell tag a visible item shows, if any: a Cell result's own, or a Collapsed span's last. */
const lastTagOf = (unit: Unit, item: Item): number | undefined =>
	unit.kind === "collapsed" ? unit.tags.at(-1) : isResult(item.message) ? cellTagOf(item.message) : undefined;

/**
 * Everything in `span` that a Collapse may not summarize, in order, each with the Cell it follows: blocked units, and
 * notices the model sees after an entry before the span's last one.
 */
function blockersIn(span: readonly Unit[], noticeAnchors: ReadonlyMap<string, string>): string[] {
	const found = new Set<string>();
	const lastEntryId = span.at(-1)!.items.at(-1)!.entry.id;
	let tag: number | undefined;
	const add = (reason: string) => found.add(tag === undefined ? reason : `${reason} after c${tag}`);
	for (const unit of span) {
		// A blocked turn's own Cells are named in its reason.
		if (unit.kind === "blocked") {
			if (unit.items.some((item) => lastTagOf(unit, item) !== undefined)) found.add(unit.reason);
			else add(unit.reason);
		}
		for (const item of unit.items) {
			tag = lastTagOf(unit, item) ?? tag;
			const notice = noticeAnchors.get(item.entry.id);
			if (notice !== undefined && item.entry.id !== lastEntryId) add(notice);
		}
	}
	return [...found];
}

/** `a`, `a and b`, `a, b and c`. */
const listed = (parts: readonly string[]) =>
	parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

/** Checks a Collapse against the projection, widening its ends to whole turns and earlier spans. Throws CollapseError. */
export function checkCollapse(
	{ start, end, summary, branch, projection, currentEntryId, toolName, noticeAnchors = new Map(), movedNotices = new Set(), contextTokens, pendingRecords }: CheckInput,
): CheckedSpan {
	if (summary.trim() === "") throw new CollapseError("The summary is empty: write what later turns need from the span");

	const records = collapseRecords(branch, pendingRecords);
	const shown = projection.filter((p) => !movedNotices.has(p.sourceEntry.id));
	const all = units(shown, records, toolName, currentEntryId);
	const visible = new Set(projection.map((p) => p.sourceEntry.id));
	const locate = (n: number, which: "start" | "end") => {
		const at = all.findIndex((u) => u.kind !== "blocked" && u.tags.includes(n));
		if (at >= 0) return at;
		const blocked = all.find((u) => u.kind === "blocked" && u.items.some((t) => isResult(t.message) && cellTagOf(t.message) === n));
		if (blocked?.kind === "blocked") throw new CollapseError(`The ${which} tag c${n} is in a turn no Collapse may hold: ${blocked.reason}`);
		const raw = branch.find((e) => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === toolName &&
			cellTagOf(e.message) === n);
		if (!raw) throw new CollapseError(`Unknown Cell tag c${n}: no Cell on the current branch has it`);
		if (!visible.has(raw.id)) {
			throw new CollapseError(`Cell c${n} was already summarized by compaction, so it cannot start or end a Collapse; original("c${n}") still reads it`);
		}
		throw new CollapseError(`Cell c${n} is not in the visible context, so it cannot start or end a Collapse`);
	};
	const first = locate(start, "start");
	const last = locate(end, "end");
	if (start > end) throw new CollapseError(`The start tag c${start} comes after the end tag c${end}`);
	if (first > last) throw new CollapseError(`The start tag c${start} comes after the end tag c${end} in the context`);

	const span = all.slice(first, last + 1);
	const blockers = blockersIn(span, noticeAnchors);
	if (blockers.length > 0) {
		const more = blockers.length - BLOCKER_LIMIT;
		const named = more > 0 ? [...blockers.slice(0, BLOCKER_LIMIT), `${more} more`] : blockers;
		// Each part gets its own, shorter summary, so this one is a safe assumption for its size.
		const parts = acceptedRuns(span, { summary, branch, projection, currentEntryId, toolName, noticeAnchors, movedNotices, contextTokens, pendingRecords })
			.sort((x, y) => x.start - y.start)
			.map((part) => part.start === part.end ? `c${part.start}` : `c${part.start}-c${part.end}`);
		const advice = parts.length === 0
			? "no part of the span saves enough to collapse on its own"
			: parts.length === 1
				? `collapse only ${parts[0]} instead`
				: `collapse ${listed(parts)} separately instead, each with its own summary`;
		throw new CollapseError(`The span c${start}-c${end} holds ${listed(named)}, which a Collapse may not summarize: ${advice}`);
	}
	if (span.some((u) => u.items.some((t) => t.entry.id === currentEntryId))) {
		throw new CollapseError(`The span c${start}-c${end} reaches the current turn: collapse only turns that have finished`);
	}

	const spanUnits = span as SpanUnit[];
	const widened: string[] = [];
	const widen = (unit: SpanUnit, n: number, which: "start" | "end") => {
		const edge = which === "start" ? unit.tags[0] : unit.tags.at(-1);
		if (edge === n) return;
		widened.push(unit.kind === "collapsed"
			? `the ${which} c${n} is inside the earlier Collapsed span ${formatTags(unit.tags)}, so the whole span is included`
			: `the ${which} c${n} is inside a turn with Cells ${formatTags(unit.tags)}, so the whole turn is included`);
	};
	widen(spanUnits[0]!, start, "start");
	widen(spanUnits.at(-1)!, end, "end");

	const tags = [...new Set(spanUnits.flatMap((u) => u.tags))].sort((a, b) => a - b);
	const text = collapseText(tags, summary);
	const items = spanUnits.flatMap((u) => u.items);
	const spanChars = items.reduce((sum, t) => sum + visibleChars(t.message), 0);
	if (text.length > spanChars * MAX_VISIBLE_SHARE) {
		throw new CollapseError(
			`Header plus summary (${text.length} characters) must be at most half of the span ${formatTags(tags)} as currently visible (${spanChars} characters of text): shorten the summary or collapse a longer span`,
		);
	}
	// The saving in pi's own estimate: what the span costs now (images as pi counts them) minus the header message.
	const savedTokens = items.reduce((sum, t) => sum + estimateTokens(t.message), 0) -
		estimateTokens({ ...(items[0]!.message as AssistantMessage), content: [{ type: "text", text }] });
	const minimum = minimumSaving(contextTokens);
	if (savedTokens < minimum) {
		const share = contextTokens != null && minimum > MIN_SAVING_TOKENS
			? ` (${Math.round(MIN_SAVING_SHARE * 100)}% of the current context of about ${formatCount(contextTokens)} tokens)`
			: "";
		throw new CollapseError(
			`The Collapse of ${formatTags(tags)} would save about ${formatCount(savedTokens)} tokens; a Collapse must save at least ${formatCount(minimum)}${share}: collapse a longer span`,
		);
	}
	const fingerprint = createHash("sha256").update(JSON.stringify(items.map((t) => [t.entry.id, t.message]))).digest("hex");
	return { tags, entryIds: items.map((t) => t.entry.id), widened, text, savedTokens, fingerprint };
}

/** A span worth suggesting: its end tags (no widening) and what collapsing it saves. */
export interface CollapseCandidate {
	start: number;
	end: number;
	savedTokens: number;
}

/** At most this many spans are suggested. */
export const CANDIDATE_LIMIT = 3;

/**
 * Maximal contiguous runs within `all` that `checkCollapse` accepts as a whole with this summary, largest saving first,
 * at most `CANDIDATE_LIMIT`. The current turn, if named, ends a run.
 */
function acceptedRuns(all: readonly Unit[], input: Omit<CheckInput, "start" | "end">): CollapseCandidate[] {
	const { currentEntryId, noticeAnchors = new Map<string, string>() } = input;
	const runs: SpanUnit[][] = [];
	let run: SpanUnit[] = [];
	const flush = () => {
		if (run.length > 0) runs.push(run);
		run = [];
	};
	for (const unit of all) {
		const ids = [...new Set(unit.items.map((t) => t.entry.id))];
		// A notice anchored before a span's last entry would sit inside it.
		if (unit.kind === "blocked" || ids.some((id) => id === currentEntryId) || ids.slice(0, -1).some((id) => noticeAnchors.has(id))) {
			flush();
			continue;
		}
		run.push(unit);
		if (noticeAnchors.has(ids.at(-1)!)) flush();
	}
	flush();
	const found: CollapseCandidate[] = [];
	for (const members of runs) {
		// Only Cell tags name a span's ends.
		const tagged = members.filter((u) => u.tags.length > 0);
		if (tagged.length === 0) continue;
		const start = tagged[0]!.tags[0]!;
		const end = tagged.at(-1)!.tags.at(-1)!;
		try {
			const span = checkCollapse({ ...input, start, end });
			if (span.widened.length === 0) found.push({ start, end, savedTokens: span.savedTokens });
		} catch (error) {
			if (!(error instanceof CollapseError)) throw error;
		}
	}
	return found.sort((a, b) => b.savedTokens - a.savedTokens || a.start - b.start).slice(0, CANDIDATE_LIMIT);
}

/**
 * The spans the Context-pressure notice suggests: the whole visible context's accepted runs. Every unit counts as
 * finished, since the model acts on the suggestion in a later turn. The saving assumes a summary of
 * `ASSUMED_SUMMARY_CHARS`; a run below the minimum saving is left out.
 */
export function collapseCandidates(input: Omit<CheckInput, "start" | "end" | "summary" | "currentEntryId">): CollapseCandidate[] {
	const { branch, projection, toolName, movedNotices = new Set<string>(), pendingRecords } = input;
	const shown = projection.filter((p) => !movedNotices.has(p.sourceEntry.id));
	const all = units(shown, collapseRecords(branch, pendingRecords), toolName, undefined);
	return acceptedRuns(all, { ...input, currentEntryId: undefined, summary: "x".repeat(ASSUMED_SUMMARY_CHARS) });
}

/** Whether the projection shows a Context-pressure notice. */
export const showsContextPressure = (projection: readonly ProjectedSessionEntry[]): boolean =>
	projection.some((p) => p.messages.some((m) => m.role === "custom" && m.customType === CONTEXT_PRESSURE_TYPE));

/** The notice line naming candidates, or undefined when there are none. */
export function candidateLine(candidates: readonly CollapseCandidate[]): string | undefined {
	if (candidates.length === 0) return undefined;
	const named = candidates.map(({ start, end, savedTokens }) =>
		`${start === end ? `c${start}` : `c${start}-c${end}`} (~${formatCount(Math.round(savedTokens / 100) * 100)} tokens)`);
	return `Spans large enough to collapse, checked for size and eligibility only: ${named.join(", ")}. Decide yourself whether that work is finished; a shorter span inside one is fine.`;
}

/** The projection once a checked Collapse's drafts are applied, and the record its marker would carry. */
export function projectCollapse(
	projection: readonly ProjectedSessionEntry[],
	span: CheckedSpan,
): { projection: ProjectedSessionEntry[]; record: CollapseRecord } {
	const [headerEntryId, ...rest] = [...new Set(span.entryIds)];
	const omitted = new Set(rest);
	const next = projection.map((p): ProjectedSessionEntry => {
		if (omitted.has(p.sourceEntry.id)) return { ...p, messages: [] };
		if (p.sourceEntry.id !== headerEntryId) return p;
		const [message, ...more] = p.messages;
		return { ...p, messages: [{ ...(message as AssistantMessage), content: [{ type: "text", text: span.text }] }, ...more] };
	});
	return { projection: next, record: { headerEntryId: headerEntryId!, tags: span.tags, text: span.text } };
}

/** The text a message shows the model: text, thinking and tool-call arguments; images do not count. */
function visibleChars(message: AgentMessage): number {
	const { content } = message as { content?: unknown };
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	return (content as AssistantContent[]).reduce((sum, block) => sum + (
		block.type === "text" ? block.text.length
		: block.type === "thinking" ? block.thinking.length
		: block.type === "toolCall" ? block.name.length + JSON.stringify(block.arguments).length
		: 0), 0);
}

export const PI_CONTEXT_LIST_REQUEST = "harness.context.list";
export const LIST_OFF_ERROR = "harness.context.list() is turned off (contextManagement.list: false)";
/**
 * At most this many rows, the oldest visible units first: those are the likeliest to be collapsed, and newer ones are
 * the end of the model's context anyway. The reply says how many were left out.
 */
export const LIST_MAX_ROWS = 200;
/** Each row's preview is at most this many characters. */
export const LIST_PREVIEW_CHARS = 120;
const CODE_PREVIEW_CHARS = 60;

/** One visible unit of the projection, as `harness.context.list()` returns it. */
export interface ListRow {
	/** `c12` for a Cell; the span's tags with runs folded (`c3-c5`, or `c3-c4, c7` across gaps) for a Collapsed span. */
	tag: string;
	/**
	 * The unit's first and last tags: candidate endpoints for `collapse()`, which still checks the span and may refuse
	 * it (e.g. a turn with a State-loss notice). Both equal `tag` for a Cell.
	 */
	start: string;
	end: string;
	collapsed: boolean;
	/**
	 * Characters of text the unit shows the model now: a span's header plus summary, or a Cell's result plus its own
	 * call. Only part of a turn's Collapse budget: other Cells of the turn and its text count too.
	 */
	chars: number;
	preview: string;
}

/** What `harness.context.list()` replies: the rows, and how many newer units the row cap left out. */
export interface ListReply {
	rows: ListRow[];
	omitted: number;
}

/** `text` on one line, cut to `max` characters with an ellipsis; never splits a surrogate pair. */
function clip(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	if (line.length <= max) return line;
	let cut = max - 1;
	const last = line.charCodeAt(cut - 1);
	if (last >= 0xd800 && last <= 0xdbff) cut--;
	return `${line.slice(0, cut)}…`;
}

/** The Cell tags `projection` shows: tagged Cell results still visible, and the Cells of visible Collapsed spans. */
export function projectedTags(
	{ branch, projection, toolName }: Pick<CheckInput, "branch" | "projection" | "toolName">,
): Set<number> {
	const tags = new Set<number>();
	for (const unit of units(projection, collapseRecords(branch), toolName, undefined)) {
		if (unit.kind === "collapsed") unit.tags.forEach((n) => tags.add(n));
		else for (const { message } of unit.items) {
			const n = isResult(message) && message.toolName === toolName ? cellTagOf(message) : undefined;
			if (n !== undefined) tags.add(n);
		}
	}
	return tags;
}

/** A Cell result's text as the model sees it, without its tag line; images are named. */
function resultPreviewText(result: ToolResultMessage): string {
	const text = result.content.map((block) => block.type === "text" ? block.text : `[image ${block.mimeType}]`).join("\n");
	return text.replace(LEADING_CELL_TAG, "");
}

/**
 * The visible units of the projection as bounded rows: one per tagged Cell still visible, and one per visible
 * Collapsed span (its Cells get no rows of their own). Other messages (user messages, notices) are not Cells and get no
 * row, and neither do Cells without a tag (run while Collapse was off), which no Collapse can name.
 */
export function listRows(
	{ branch, projection, toolName }: Pick<CheckInput, "branch" | "projection" | "toolName">,
): ListReply {
	const records = collapseRecords(branch);
	const rows: ListRow[] = [];
	for (const unit of units(projection, records, toolName, undefined)) {
		if (unit.kind === "collapsed") {
			const record = records.get(unit.items[0]!.entry.id)!;
			// The summary alone: the row names the Cells, and the header's fixed how-to line would only crowd the summary out.
			const preview = collapseSummary(record.text, unit.tags);
			rows.push({
				tag: formatTags(unit.tags), start: `c${unit.tags[0]}`, end: `c${unit.tags.at(-1)}`, collapsed: true,
				chars: visibleChars(unit.items[0]!.message), preview: clip(preview, LIST_PREVIEW_CHARS),
			});
			continue;
		}
		const calls = new Map(unit.items.flatMap(({ message }) => message.role === "assistant"
			? message.content.flatMap((block) => block.type === "toolCall" ? [[block.id, block] as const] : [])
			: []));
		for (const { message } of unit.items) {
			if (!isResult(message) || message.toolName !== toolName) continue;
			const n = cellTagOf(message);
			if (n === undefined) continue;
			const call = calls.get(message.toolCallId);
			const code = (call?.arguments as { code?: unknown } | undefined)?.code;
			const result = `${message.isError ? "error: " : ""}${resultPreviewText(message)}`;
			const codePreview = clip(typeof code === "string" ? code : "(code not visible)", CODE_PREVIEW_CHARS);
			const tag = `c${n}`;
			rows.push({
				tag, start: tag, end: tag, collapsed: false,
				chars: visibleChars(message) + (call ? call.name.length + JSON.stringify(call.arguments).length : 0),
				preview: clip(`${codePreview} -> ${clip(result, LIST_PREVIEW_CHARS)}`, LIST_PREVIEW_CHARS),
			});
		}
	}
	return { rows: rows.slice(0, LIST_MAX_ROWS), omitted: Math.max(0, rows.length - LIST_MAX_ROWS) };
}

/** What `collapse()` returns to the Cell. */
export function collapseReceipt(span: CheckedSpan): string {
	const widened = span.widened.length > 0 ? ` Widened: ${span.widened.join("; ")}.` : "";
	return `Collapse of ${formatTags(span.tags)} staged, saving about ${formatCount(span.savedTokens)} tokens. It applies from the next request; your current context is unchanged.${widened}`;
}

/** The entries a commit appends: the header replacement, an omission for every other visible entry, and the marker. */
export function collapseDrafts(span: CheckedSpan): SessionBoundaryDraft[] {
	const [headerEntryId, ...rest] = [...new Set(span.entryIds)];
	const record: CollapseRecord = { headerEntryId: headerEntryId!, tags: span.tags, text: span.text };
	return [
		{ type: "context_edit", targetId: headerEntryId!, replacement: { content: [{ type: "text", text: span.text }] } },
		...rest.map((targetId): SessionBoundaryDraft => ({ type: "context_edit", targetId, replacement: null })),
		{ type: "custom", customType: COLLAPSE_COMMIT_TYPE, data: record },
	];
}

/** A Collapse a Cell staged, waiting for its turn to end. */
export interface StagedCollapse {
	/** The staging Cell's tool call. */
	toolCallId: string;
	/** The assistant entry of the turn that staged it. */
	assistantEntryId: string;
	start: number;
	end: number;
	summary: string;
	/** The span as staged, after widening. */
	tags: number[];
	entryIds: string[];
	/** The span as staged (`CheckedSpan.fingerprint`): the commit must find it unchanged. */
	fingerprint: string;
}

/** Throws CollapseError when a checked (so already widened) span shares an entry with one staged in the same turn. */
export function checkDisjoint(span: CheckedSpan, staged: readonly StagedCollapse[]): void {
	const ids = new Set(span.entryIds);
	const earlier = staged.find((s) => s.entryIds.some((id) => ids.has(id)));
	if (!earlier) return;
	throw new CollapseError(
		`The span ${formatTags(span.tags)} overlaps the Collapse of ${formatTags(earlier.tags)} already staged in this turn: collapse only Cells outside it now, or collapse both as one span in a later turn`,
	);
}

/** Parses a `harness.context.collapse` request's tags; throws CollapseError. */
export function parseCollapseTags(data: Record<string, unknown>): { start: number; end: number; summary: string } {
	const start = parseCellTag(data.start);
	if (start === undefined) throw new CollapseError(`Invalid Cell tag ${JSON.stringify(data.start)}: expected a tag such as "c12"`);
	const end = parseCellTag(data.end);
	if (end === undefined) throw new CollapseError(`Invalid Cell tag ${JSON.stringify(data.end)}: expected a tag such as "c12"`);
	if (typeof data.summary !== "string") throw new CollapseError("The summary must be a str");
	return { start, end, summary: data.summary };
}

/** The line ending a failed Cell's result: the receipts it may have printed no longer hold. */
export function collapseDiscardedNotice(staged: readonly Pick<StagedCollapse, "tags">[]): string {
	const spans = staged.map((s) => formatTags(s.tags)).join("; ");
	return element("collapse-failed", {}, `This Cell failed, so what it staged was discarded: the Collapse of ${spans}. These Cells were left as they were; to collapse them, stage them again.`);
}

/** The short notice that a staged Collapse failed its turn-end check and was not applied. */
export function collapseFailedNotice(staged: Pick<StagedCollapse, "start" | "end">, reason: string): string {
	return element("collapse-failed", {}, `Your Collapse of c${staged.start}-c${staged.end} was not applied: ${reason}. These Cells were left as they were; to try again, stage a Collapse of Cells that are still visible.`);
}
