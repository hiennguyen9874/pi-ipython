// Context pressure (ADR 0009): the one-off notice that the context has grown past a configured token count, and
// what `harness.context.usage()` reports. Pi's own compaction trigger is read from its effective settings, which
// `getContextUsage()` does not report.

import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { CONTEXT_PRESSURE_TYPE, MIN_SAVING_SHARE, MIN_SAVING_TOKENS } from "./collapse.ts";
import { element } from "./harness-markup.ts";
import {
	type ContextUsage,
	DEFAULT_COMPACTION_SETTINGS,
	estimateTokens,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

export { CONTEXT_PRESSURE_TYPE };
export const PI_CONTEXT_USAGE_REQUEST = "harness.context.usage";
export const CONTEXT_OFF_ERROR = "Context management is turned off (contextManagement.enabled: false)";

/** A `reserveTokens` setting as pi validates it: absent, or a non-negative safe integer. */
function reserveSetting(value: unknown, name: string): number | undefined {
	if (value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) return value;
	throw new Error(`Invalid ${name} setting: ${String(value)}. Expected a non-negative safe integer.`);
}

/**
 * The token count above which pi compacts automatically: `contextWindow - reserveTokens` with the model's own
 * override first, as pi resolves it. Null when compaction is disabled. Throws on a setting pi rejects too.
 */
export function compactionTrigger(
	settings: Settings,
	model: { provider: string; id: string } | undefined,
	contextWindow: number,
): number | null {
	const compaction = settings.compaction;
	const ordinary = reserveSetting(compaction?.reserveTokens, "compaction.reserveTokens");
	const key = model ? `${model.provider}/${model.id}` : undefined;
	const override = key === undefined
		? undefined
		: reserveSetting(compaction?.modelOverrides?.[key]?.reserveTokens, `compaction.modelOverrides["${key}"].reserveTokens`);
	if (compaction?.enabled === false) return null;
	return contextWindow - (override ?? ordinary ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens);
}

export interface ContextSnapshot {
	/** Pi's estimate of the context, or null while it is unknown. */
	tokens: number | null;
	context_window: number | null;
	/** Null when compaction is disabled. */
	compaction_trigger: number | null;
	/** The count at which the notice fires, in tokens; null while a fractional threshold's window is unknown. */
	notice_threshold: number | null;
}

/**
 * What `harness.context.usage()` returns. A fractional `noticeThreshold` (`0 < x < 1`) applies to the compaction trigger,
 * or to the context window when compaction is disabled; an integer is an absolute token count.
 */
export function contextSnapshot(
	usage: ContextUsage | undefined,
	settings: Settings,
	model: { provider: string; id: string } | undefined,
	noticeThreshold: number,
): ContextSnapshot {
	const compaction_trigger = usage ? compactionTrigger(settings, model, usage.contextWindow) : null;
	// A fraction applies to the compaction trigger, or to the window when compaction is off.
	const fractionOf = compaction_trigger ?? usage?.contextWindow;
	return {
		tokens: usage?.tokens ?? null,
		context_window: usage?.contextWindow ?? null,
		compaction_trigger,
		notice_threshold: noticeThreshold >= 1 ? noticeThreshold : fractionOf === undefined ? null : Math.floor(noticeThreshold * fractionOf),
	};
}

/** The effective notice threshold while it is known and below pi's compaction trigger (the window without compaction): the notice can fire. */
const firingThreshold = ({ context_window, compaction_trigger, notice_threshold }: ContextSnapshot): number | undefined =>
	context_window !== null && notice_threshold !== null && notice_threshold < (compaction_trigger ?? context_window) ? notice_threshold : undefined;

/**
 * The per-Cell meter line (`contextManagement.meter`), or undefined while the estimate is unknown. It reports pi's
 * latest available estimate, which does not yet count the result it ends, and the effective notice threshold while it
 * is known and below the compaction trigger (the window without compaction), where the notice can fire. `"auto"` shows
 * the line only while the estimate is at or past that threshold, whether or not the notice went out.
 */
export function meterLine(snapshot: ContextSnapshot, mode: true | "auto" = true): string | undefined {
	const { tokens, context_window, compaction_trigger } = snapshot;
	if (tokens === null || context_window === null) return undefined;
	const threshold = firingThreshold(snapshot);
	if (mode === "auto" && (threshold === undefined || tokens < threshold)) return undefined;
	const notice = threshold === undefined ? "" : `, notice at ${threshold}`;
	const compaction = compaction_trigger === null ? "" : `, compaction at ${compaction_trigger}`;
	return `[context ~${tokens}/${context_window} tokens${notice}${compaction}; latest available estimate, not counting this result]`;
}

/** `message` with `line` on its own line after its content: new content only. */
export function withLine(message: ToolResultMessage, line: string): ToolResultMessage {
	const content = [...message.content];
	const last = content.at(-1);
	if (last?.type === "text") content[content.length - 1] = { ...last, text: last.text === "" || last.text.endsWith("\n") ? `${last.text}${line}` : `${last.text}\n${line}` };
	else content.push({ type: "text", text: content.length === 0 ? line : `\n${line}` });
	return { ...message, content };
}

/** The notice text: what happened and what to do about it; how to Collapse only while Collapse is on. */
export function contextPressureNotice(snapshot: ContextSnapshot, collapse = false, candidates?: string): string {
	const compaction = snapshot.compaction_trigger === null
		? ""
		: ` The harness compacts the conversation automatically above ${snapshot.compaction_trigger} tokens, and its summary of older history is lossy.`;
	return element("context-pressure", {}, [
		`The conversation context is now about ${snapshot.tokens} tokens (notice threshold ${snapshot.notice_threshold}, context window ${snapshot.context_window}).${compaction}`,
		"",
		"From here on, keep new results in Python state and print less. Before printing a large result, compare its size with the room left: `await harness.context.usage()` does not count the running Cell's output. " +
			`You may get no further notice${snapshot.compaction_trigger === null ? "" : " before compaction"}.`,
		...(collapse ? [...COLLAPSE_HOW_TO, ...(candidates ? ["", candidates] : [])] : []),
	].join("\n"));
}

/** With Collapse on: when and how to collapse finished work (ADR 0007: the how-to lives here, not in the prompt). */
const COLLAPSE_HOW_TO = [
	"",
	"If a long run of Cells is finished and you no longer need it verbatim, collapse it, then continue the task. Otherwise, continue without collapsing.",
	"- Choose: one long span of your own finished `ipython` turns, ending before any Cell you still need verbatim. Each Collapse makes the provider re-read everything after the span's start without its cache, so collapse rarely. " +
		`It must save at least ${MIN_SAVING_TOKENS.toLocaleString("en-US")} tokens, or ${Math.round(MIN_SAVING_SHARE * 100)}% of the context when that is more.`,
	"- Call: `await harness.context.collapse(start_tag, end_tag, summary)`. It applies from the next request on; `await harness.context.original(tag)` reads a collapsed Cell back. One turn may collapse several spans that do not overlap; a Cell that fails applies none of its own.",
	"- Summarize: dense past-tense bullets that later turns can work from alone. Keep findings and build or test evidence with exact paths (`src/app.ts:42`), error text and values; each decision with its reason; each dead end in one line (\"tried X, failed because Y\"); for data kept in Python, the variable or helper name and what it holds, not its values. End with `Open:` and the work still unfinished, or `Open: none`. Use at most half the span's visible text.",
];

/** Decides when the one-off notice fires; it is armed at the start and after compaction, a known estimate below the count, or a Collapse of the notice itself. */
export class ContextPressure {
	private armed = true;
	/** The latest compaction entry on the branch when last observed. */
	private compactionId: string | undefined;

	/** Re-arm: a new session, or a Collapse that left no notice, and so no how-to, in the context. */
	rearm(): void {
		this.armed = true;
	}

	/**
	 * Re-arm on a known estimate below the count, or on any compaction since the last observation. Compaction is read
	 * from the branch because a compaction an extension drafts at a turn boundary emits no `session_compact`.
	 */
	observe(snapshot: ContextSnapshot, latestCompactionId: string | undefined): void {
		if (latestCompactionId !== this.compactionId) {
			this.compactionId = latestCompactionId;
			this.armed = true;
		}
		if (snapshot.tokens !== null && snapshot.notice_threshold !== null && snapshot.tokens < snapshot.notice_threshold) this.armed = true;
	}

	/**
	 * The notice to append at a turn's end, if it should go out now. It never fires when the count is at or above
	 * pi's compaction trigger (or the context window without compaction), or while the estimate or count is unknown. With
	 * compaction on, it also skips a notice that would leave the context above the trigger: pi checks compaction
	 * after the turn, counting the notice, and would compact before the model sees it.
	 */
	noticeAtTurnEnd(
		snapshot: ContextSnapshot,
		latestCompactionId: string | undefined,
		collapse = false,
		/** The line naming spans to collapse; asked for only when the notice can fire, and counted in its size. */
		candidates?: () => string | undefined,
	): string | undefined {
		this.observe(snapshot, latestCompactionId);
		const { tokens, compaction_trigger } = snapshot;
		const threshold = firingThreshold(snapshot);
		if (!this.armed || tokens === null || threshold === undefined || tokens < threshold) return undefined;
		const content = contextPressureNotice(snapshot, collapse, collapse ? candidates?.() : undefined);
		if (compaction_trigger !== null && tokens + noticeTokens(content) > compaction_trigger) return undefined;
		this.armed = false;
		return content;
	}
}

/** The notice's size as pi estimates it. */
const noticeTokens = (content: string) =>
	estimateTokens({ role: "custom", customType: CONTEXT_PRESSURE_TYPE, content, display: false, timestamp: 0 });

/** The id of the latest compaction on the current branch, if any. */
export const latestCompactionId = (sessionManager: ExtensionContext["sessionManager"]): string | undefined =>
	sessionManager.getBranch().findLast((entry) => entry.type === "compaction")?.id;
