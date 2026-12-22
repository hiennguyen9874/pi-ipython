// Simple TUI renderer for Cells: highlighted Python code and a compact result.
// The full Cell component port (Unharnessed's ipython-cell.ts) is v2.

import {
	type AgentToolResult,
	highlightCode,
	type Theme,
	type ToolDefinition,
	type ToolRenderResultOptions,
	truncateTail,
	truncateToVisualLines,
} from "@earendil-works/pi-coding-agent";
import { type Component, Container, getCapabilities, getImageDimensions, imageFallback, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type { ModelCallsSummary } from "../bridge/model-calls.ts";
import { formatBuiltinRebind } from "../kernel/builtin-rebind.ts";
import { formatCommandStatus } from "../kernel/command-status.ts";
import type { IpythonToolDetails } from "../tool/ipython-tool.ts";

const CODE_PREVIEW_LINES = 10;
const OUTPUT_PREVIEW_LINES = 5;

type CellArgs = { code: string };
// pi does not export ToolRenderContext by name.
type Context = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/** "ipython", then the Cell's code highlighted as Python; long code shows its first lines until expanded. */
export function renderCellCall(args: CellArgs, theme: Theme, context: Context): Component {
	const lines = highlightCode(typeof args?.code === "string" ? args.code : "", "python");
	const shown = context.expanded ? lines : lines.slice(0, CODE_PREVIEW_LINES);
	let text = `${theme.fg("toolTitle", theme.bold("ipython"))}\n${shown.join("\n")}`;
	if (shown.length < lines.length) text += `\n${expandHint(`${lines.length - shown.length} more lines`, theme, context)}`;
	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	component.setText(text);
	return component;
}

/**
 * Output collapsed to its last lines until expanded, then the exception name and message.
 * The traceback is shown only when expanded.
 */
export function renderCellResult(
	result: AgentToolResult<IpythonToolDetails | undefined>,
	{ expanded, isPartial }: ToolRenderResultOptions,
	theme: Theme,
	context: Context,
): Component {
	const container = new Container();
	const add = (text: string) => container.addChild(new Text(text, 0, 0));
	const d = result.details;
	const elapsed = elapsedText(context, isPartial && d?.running ? d.startedAt : undefined);
	if (isPartial) {
		if (d?.running) addStreams(container, d, expanded, theme, context);
		if (d?.running && d.modelCalls) add(theme.fg("muted", modelCallsLine(d.modelCalls)));
		if (elapsed !== undefined) add(theme.fg("muted", `Running… ${elapsed}`));
		return container;
	}
	// A thrown error leaves no Cell result (pi sets details to {}).
	if (!d?.status || d.stateLost) {
		// The Cell did not run or its Kernel died (refused, busy Kernel, Kernel failure): the reason is the content.
		if (d?.stateLost) add(theme.fg("warning", "Kernel replaced: earlier Python state is gone."));
		if (d?.stateLost && !expanded && d.stateLossCause !== undefined) {
			const cause = theme.fg("error", d.stateLossCause);
			const heading = theme.fg("error", d.stateLossCause.split("\n", 1)[0]!);
			container.addChild(new TailPreview(cause, theme, context, heading));
			add(theme.fg("warning", d.stateLossCellRan ? "Cell may have run; external effects may remain." : "Cell not run."));
			add(expandHint("full result", theme, context));
		} else {
			add(theme.fg("error", result.content.map((b) => (b.type === "text" ? b.text : "")).join("\n")));
		}
	} else {
		addStreams(container, d, expanded, theme, context);
		if (d.error) {
			const message = truncateTail(d.error.evalue, d.outputLimits).content;
			const text = (theme.bold(d.error.ename) + (message ? `: ${message}` : ""))
				.split("\n").map((line) => theme.fg("error", line)).join("\n");
			const heading = theme.fg("error", theme.bold(d.error.ename));
			container.addChild(expanded ? new Text(text, 0, 0) : new TailPreview(text, theme, context, heading));
		}
		if (d.status === "aborted") add(theme.fg("warning", "Cell aborted"));
		for (const status of d.commandStatuses ?? []) add(theme.fg("warning", formatCommandStatus(status)));
		for (const rebind of d.builtinRebinds ?? []) add(theme.fg("warning", formatBuiltinRebind(rebind)));
		if (d.imageNotice) add(theme.fg("warning", d.imageNotice));
		if (d.outputWarning) add(theme.fg("warning", d.outputWarning));
		else if (d.fullOutputPath) add(theme.fg("warning", `[Output truncated. Full output: ${d.fullOutputPath}]`));
	}
	// Images the terminal draws itself need no placeholder.
	if (!getCapabilities().images || !context.showImages) {
		for (const block of result.content) {
			if (block.type !== "image") continue;
			add(theme.fg("muted", imageFallback(block.mimeType, getImageDimensions(block.data, block.mimeType) ?? undefined)));
		}
	}
	if (d?.modelCalls) add(theme.fg("muted", modelCallsLine(d.modelCalls)));
	return container;
}

/** `N model calls · X tok · $Y`, with unknown usage counted as zero. */
function modelCallsLine({ count, totalTokens, cost }: ModelCallsSummary): string {
	return `${count} model call${count === 1 ? "" : "s"} · ${formatTokens(totalTokens)} tok · $${cost === 0 ? "0" : cost.toFixed(3)}`;
}

/** Token counts as pi's footer shows them (its `formatTokens` is not exported). */
function formatTokens(count: number): string {
	if (count < 1000) return count.toString();
	if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
	if (count < 1000000) return `${Math.round(count / 1000)}k`;
	if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
	return `${Math.round(count / 1000000)}M`;
}

/** Stream tails, followed by the traceback on expanded final results. */
function addStreams(container: Container, details: IpythonToolDetails, expanded: boolean, theme: Theme, context: Context): void {
	const lines: { text: string; color: Parameters<Theme["fg"]>[0] }[] = [];
	const append = (text: string, color: Parameters<Theme["fg"]>[0]) => {
		for (const line of trimNewline(text).split("\n")) lines.push({ text: line, color });
	};
	if (details.stdout) append(details.stdout, "toolOutput");
	if (details.stderr) append(details.stderr, "warning");
	if (details.result !== undefined) append(details.result, "toolOutput");
	if (details.backgroundOutput) append(`[background output]\n${details.backgroundOutput}`, "muted");
	if (!details.running && details.error && expanded) {
		const { ename, evalue } = details.error;
		const errorLine = evalue ? `${ename}: ${evalue}` : ename;
		// The traceback ends with the error line, which is drawn highlighted below.
		let traceback = trimNewline(details.error.traceback.join(""));
		if (errorLine && traceback.endsWith(errorLine)) traceback = traceback.slice(0, -errorLine.length).trimEnd();
		if (traceback) append(traceback, "toolOutput");
	}
	if (!lines.length) return;
	let kept = lines;
	if (!details.running) {
		// Final results use the model-facing limits; live details already bound each stream.
		const raw = lines.map((line) => line.text).join("\n");
		const body = truncateTail(raw, details.outputLimits).content;
		if (!body) return;
		const firstLine = raw.slice(0, raw.lastIndexOf(body)).split("\n").length - 1;
		kept = body.split("\n").map((text, i) => ({ text, color: lines[firstLine + i]!.color }));
	}
	const styled = kept.map(({ text, color }) => theme.fg(color, text)).join("\n");
	container.addChild(expanded ? new Text(styled, 0, 0) : new TailPreview(styled, theme, context));
}

/** How long the Cell has been running since dispatch, redrawn every second while partial. */
function elapsedText(context: Context, startedAt: number | undefined): string | undefined {
	const state = context.state as { ipythonTimer?: ReturnType<typeof setInterval> };
	if (startedAt === undefined || context.isError) {
		clearInterval(state.ipythonTimer);
		state.ipythonTimer = undefined;
		return;
	}
	state.ipythonTimer ??= setInterval(() => context.invalidate(), 1000);
	return formatElapsed(Date.now() - startedAt);
}

/** `4.2s` below a minute, then `1m 30s` and `2h 3m 4s`, as pi formats tool durations. */
function formatElapsed(ms: number): string {
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const total = Math.floor(ms / 1000);
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m ${total % 60}s`;
	return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${total % 60}s`;
}

const trimNewline = (s: string) => s.replace(/\n$/, "");

function expandHint(what: string, theme: Theme, context: Context): string {
	return `${theme.fg("muted", `... (${what},`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

/** The last visual lines of the output at the width it is drawn, after a hint to expand. */
class TailPreview implements Component {
	private cache?: { width: number; lines: string[] };
	constructor(
		private readonly text: string,
		private readonly theme: Theme,
		private readonly context: Context,
		private readonly heading?: string,
	) {}

	render(width: number): string[] {
		if (this.cache?.width === width) return this.cache.lines;
		const { visualLines, skippedCount } = truncateToVisualLines(this.text, OUTPUT_PREVIEW_LINES, width, 0, "end");
		const lines = skippedCount > 0
			? [
				// Error names stay visible when their message's first lines are hidden.
				...(this.heading ? new Text(this.heading, 0, 0).render(width) : []),
				truncateToWidth(expandHint(`${skippedCount} earlier lines`, this.theme, this.context), width, "..."),
				...visualLines,
			]
			: [...visualLines];
		this.cache = { width, lines };
		return lines;
	}

	invalidate(): void {
		this.cache = undefined;
	}
}
