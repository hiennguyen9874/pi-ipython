// Context pressure (ADR 0009): the one-off notice that the context has grown past a configured token count, and
// what `pi.context.usage()` reports. Pi's own compaction trigger is read from its effective settings, which
// `getContextUsage()` does not report.

import type { ContextUsage, ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Settings = ReturnType<ExtensionAPI["getSettings"]>;

export const CONTEXT_PRESSURE_TYPE = "ipython_context_pressure";
export const PI_CONTEXT_USAGE_REQUEST = "pi.context.usage";
export const CONTEXT_OFF_ERROR = "Context management is turned off (contextManagement.enabled: false)";

/** pi's built-in `compaction.reserveTokens`, used when no setting says otherwise. */
const DEFAULT_RESERVE_TOKENS = 16384;

const isTokenCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/**
 * The token count above which pi compacts automatically: `contextWindow - reserveTokens` with the model's own
 * override first, as pi resolves it. Null when compaction is disabled.
 */
export function compactionTrigger(
	settings: Settings,
	model: { provider: string; id: string } | undefined,
	contextWindow: number,
): number | null {
	const compaction = settings.compaction;
	if (compaction?.enabled === false) return null;
	const override = model ? compaction?.modelOverrides?.[`${model.provider}/${model.id}`]?.reserveTokens : undefined;
	const reserve = [override, compaction?.reserveTokens].find(isTokenCount) ?? DEFAULT_RESERVE_TOKENS;
	return contextWindow - reserve;
}

export interface ContextSnapshot {
	/** Pi's estimate of the context, or null while it is unknown. */
	tokens: number | null;
	context_window: number | null;
	/** Null when compaction is disabled. */
	compaction_trigger: number | null;
	notice_threshold: number;
}

/** What `pi.context.usage()` returns. */
export function contextSnapshot(
	usage: ContextUsage | undefined,
	settings: Settings,
	model: { provider: string; id: string } | undefined,
	noticeThreshold: number,
): ContextSnapshot {
	return {
		tokens: usage?.tokens ?? null,
		context_window: usage?.contextWindow ?? null,
		compaction_trigger: usage ? compactionTrigger(settings, model, usage.contextWindow) : null,
		notice_threshold: noticeThreshold,
	};
}

/** The notice text: what happened and what to do about it. */
export function contextPressureNotice(snapshot: ContextSnapshot): string {
	const compaction = snapshot.compaction_trigger === null
		? ""
		: ` pi compacts the conversation automatically above ${snapshot.compaction_trigger} tokens, and its summary of older history is lossy.`;
	return [
		"[context-pressure]",
		"",
		`The conversation context is now about ${snapshot.tokens} tokens (notice threshold ${snapshot.notice_threshold}, context window ${snapshot.context_window}).${compaction}`,
		"Keep bulky data in Python variables or files and print only what you need: slice, filter, count, or summarize in Python before printing.",
		"This notice arrives once and can come late; during Cells that may produce large output, check `await pi.context.usage()` yourself.",
	].join("\n");
}

/** Decides when the one-off notice fires; it is armed at the start and after compaction or a known estimate below the count. */
export class ContextPressure {
	private armed = true;

	/** Re-arm: a new session, or any compaction. */
	rearm(): void {
		this.armed = true;
	}

	/**
	 * Whether the notice should go out now, given the estimate at a turn's end. It never fires when the count is at
	 * or above pi's compaction trigger (or the context window without compaction), while the estimate is unknown, or
	 * when the estimate is already above the trigger: pi compacts before the next request.
	 */
	shouldFire(snapshot: ContextSnapshot): boolean {
		const { tokens, context_window, compaction_trigger, notice_threshold } = snapshot;
		if (tokens === null || context_window === null) return false;
		if (tokens < notice_threshold) {
			this.armed = true;
			return false;
		}
		const ceiling = compaction_trigger ?? context_window;
		if (notice_threshold >= ceiling || tokens > ceiling) return false;
		if (!this.armed) return false;
		this.armed = false;
		return true;
	}
}
