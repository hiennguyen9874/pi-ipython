// The `/kernel` view: what the Kernel is running, in three groups, with tail, kill and cancel. In RPC mode the same
// groups go out as text.

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	type Component,
	isKeyRepeat,
	type KeybindingsManager,
	matchesKey,
	replaceControlCharacters,
	stripTerminalSequences,
	truncateToWidth,
	type TUI,
} from "@earendil-works/pi-tui";
import type { CommandActivity, KernelActivity, TaskActivity, ThreadActivity } from "../kernel/activity.ts";

const REFRESH_MS = 1_000;
const MAX_FINISHED = 10;
const TAIL_LINES = 10;
/** Lines around the rows: title, message, hint and spacing. */
const CHROME_LINES = 8;
const MIN_BODY_LINES = 5;

type Row =
	| { kind: "command"; key: string; item: CommandActivity }
	| { kind: "task"; key: string; item: TaskActivity }
	| { kind: "thread"; key: string; item: ThreadActivity };

interface Group {
	title: string;
	rows: Row[];
}

export interface KernelViewSource {
	/** Undefined when no Kernel is ready or it does not answer. */
	list(): Promise<KernelActivity | undefined>;
	isKernelReady(): boolean;
	tail(command: CommandActivity, lines: number): Promise<string | undefined>;
	/** False when it already ended. */
	kill(command: CommandActivity): Promise<boolean>;
	cancel(task: TaskActivity): Promise<boolean>;
}

/** The view's groups; a group without rows is left out. */
function groupActivity({ commands, tasks, threads }: KernelActivity): Group[] {
	const threadCounts = new Map<string, number>();
	const threadRows = threads.map((item): Row => {
		// Threads have no id: number the ones that look the same.
		const label = JSON.stringify([item.name, item.function]);
		const n = threadCounts.get(label) ?? 0;
		threadCounts.set(label, n + 1);
		return { kind: "thread", key: `thread:${label}:${n}`, item };
	});
	const commandRow = (item: CommandActivity): Row => ({ kind: "command", key: item.id, item });
	const running: Row[] = [
		...commands.filter((c) => c.running && c.scope !== "settling").map(commandRow),
		...tasks.map((item): Row => ({ kind: "task", key: item.id, item })),
		...threadRows,
	];
	// Newest end first; equal ends keep the newer launch first.
	const finished = commands
		.filter((c) => !c.running && c.scope === "background")
		.reverse()
		.sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
		.slice(0, MAX_FINISHED);
	return [
		{ title: "Current Cell", rows: running.filter((row) => row.item.scope === "cell") },
		{ title: "Background work", rows: running.filter((row) => row.item.scope === "background") },
		{ title: "Recently finished", rows: finished.map(commandRow) },
	].filter((group) => group.rows.length > 0);
}

function rowText({ kind, item }: Row): string {
	if (kind === "command") {
		const status = item.running
			? item.stoppedByUser ? "stopping" : "running"
			: `exit ${item.exitCode ?? "?"}${item.stoppedByUser ? ", stopped by you" : ""}`;
		return clean(`bash  pid ${item.pid}  ${formatDuration(item.durationMs)}  ${status}  ${item.command}`);
	}
	if (kind === "task") {
		const at = item.location === undefined ? "" : `  at ${item.location}${item.line ? `  ${item.line}` : ""}`;
		return clean(`task  ${item.name}  ${item.function}${item.cancelling ? "  cancel requested" : ""}${at}`);
	}
	return clean(`thread  ${item.name}  ${item.function}`);
}

const NOTHING = "Nothing is running.";

function omittedText(omitted: number): string {
	return `${omitted} more tasks and threads not shown.`;
}

/** The list as plain text, for RPC mode. */
export function activityText(activity: KernelActivity): string {
	const groups = groupActivity(activity).map(({ title, rows }) => [title, ...rows.map((row) => `  ${rowText(row)}`)].join("\n"));
	return [
		...(groups.length ? groups : [NOTHING]),
		...(activity.omitted ? [omittedText(activity.omitted)] : []),
	].join("\n\n");
}

export class KernelView implements Component {
	private groups: Group[] = [];
	private omitted = 0;
	private loaded = false;
	/** The Kernel is gone or not answering. */
	private problem: string | undefined;
	private selectedKey: string | undefined;
	/** The command whose output is shown. */
	private tailKey: string | undefined;
	private tail: string | undefined;
	/** The key and row waiting for a second press. */
	private armed: { key: string; row: string } | undefined;
	private message: string | undefined;
	private timer?: ReturnType<typeof setTimeout>;
	private closed = false;
	/** Bumped by every refresh, so only the newest answer is shown. */
	private run = 0;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly source: KernelViewSource,
		private readonly close: () => void,
	) {
		void this.refresh();
	}

	dispose(): void {
		this.closed = true;
		clearTimeout(this.timer);
	}

	invalidate(): void {}

	handleInput(data: string): void {
		const rows = this.rows();
		const index = rows.findIndex((row) => row.key === this.selectedKey);
		const row = rows[index];
		const armed = this.armed;
		// A held key repeats: that is one press, not the second one.
		if (armed && isKeyRepeat(data)) return;
		this.armed = undefined;
		this.message = undefined;
		if (this.keybindings.matches(data, "tui.select.cancel") || matchesKey(data, "q")) {
			this.dispose();
			this.close();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.up")) this.selectedKey = rows[Math.max(0, index - 1)]?.key;
		else if (this.keybindings.matches(data, "tui.select.down")) this.selectedKey = rows[Math.min(rows.length - 1, index + 1)]?.key;
		else if (this.keybindings.matches(data, "tui.select.confirm") && row?.kind === "command") {
			this.tailKey = this.tailKey === row.key ? undefined : row.key;
			this.tail = undefined;
			void this.refresh();
		} else if (matchesKey(data, "k") && row?.kind === "command" && row.item.running) {
			this.confirm("k", row, "kill this command", armed, () => this.source.kill(row.item), "Stopping the command.");
		} else if (matchesKey(data, "c") && row?.kind === "task") {
			this.confirm("c", row, "cancel this task", armed, () => this.source.cancel(row.item), "Cancel requested; the task may ignore it.");
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		const { theme } = this;
		const line = (text: string) => truncateToWidth(text, width, "…");
		const body: string[] = [];
		let selectedLine = 0;
		if (this.problem) body.push(theme.fg("warning", this.problem));
		else if (!this.loaded) body.push(theme.fg("dim", "Loading…"));
		else if (this.groups.length === 0) body.push(theme.fg("dim", NOTHING));
		for (const [i, group] of this.groups.entries()) {
			if (i > 0) body.push("");
			body.push(theme.fg("muted", group.title));
			for (const row of group.rows) {
				const selected = row.key === this.selectedKey;
				if (selected) selectedLine = body.length;
				body.push(selected ? theme.fg("accent", `❯ ${rowText(row)}`) : `  ${rowText(row)}`);
			}
		}
		if (this.omitted) body.push("", theme.fg("dim", omittedText(this.omitted)));

		const tail = this.tailLines();
		const room = Math.max(MIN_BODY_LINES, (this.tui.terminal?.rows ?? 40) - CHROME_LINES - tail.length);
		const start = Math.max(0, Math.min(selectedLine - Math.floor(room / 2), body.length - room));
		const shown = body.slice(start, start + room);
		return [
			theme.fg("accent", theme.bold("Kernel")),
			"",
			...shown,
			...tail,
			"",
			...(this.message ? [theme.fg("warning", this.message)] : []),
			theme.fg("dim", this.hint()),
		].map(line);
	}

	private rows(): Row[] {
		return this.groups.flatMap((group) => group.rows);
	}

	private hint(): string {
		const row = this.rows().find((r) => r.key === this.selectedKey);
		return [
			"↑/↓ select",
			...(row?.kind === "command" ? ["enter output"] : []),
			...(row?.kind === "command" && row.item.running ? ["k k kill"] : []),
			...(row?.kind === "task" ? ["c c cancel"] : []),
			...(row?.kind === "thread" ? ["a thread cannot be stopped"] : []),
			"esc close",
		].join(" · ");
	}

	private tailLines(): string[] {
		const row = this.rows().find((r) => r.key === this.tailKey);
		if (row?.kind !== "command") return [];
		const title = this.theme.fg("muted", clean(`Output of pid ${row.item.pid}`));
		if (this.tail === undefined) return ["", title];
		// A carriage return overwrites the line: show what a terminal would.
		const lines = this.tail.split("\n").map((l) => clean(l.replace(/\r+$/, "").split("\r").at(-1)!));
		return ["", title, ...(this.tail === "" ? [this.theme.fg("dim", "(no output)")] : lines.slice(-TAIL_LINES))];
	}

	/** Run `act` on the second press of `key` on the same row. */
	private confirm(key: string, row: Row, what: string, armed: typeof this.armed, act: () => Promise<boolean>, sent: string): void {
		if (armed?.key !== key || armed.row !== row.key) {
			this.armed = { key, row: row.key };
			this.message = `Press ${key} again to ${what}.`;
			return;
		}
		void act().then((stopped) => {
			this.message = stopped ? sent : "It could not be stopped: it already ended.";
			return this.refresh();
		}).catch((error: unknown) => {
			this.message = error instanceof Error ? error.message : String(error);
			this.tui.requestRender();
		});
	}

	private async refresh(): Promise<void> {
		clearTimeout(this.timer);
		if (this.closed) return;
		const run = ++this.run;
		const activity = await this.source.list();
		const groups = activity ? groupActivity(activity) : [];
		const rows = groups.flatMap((group) => group.rows);
		const tailRow = rows.find((row) => row.key === this.tailKey);
		const tail = tailRow?.kind === "command" ? await this.source.tail(tailRow.item, TAIL_LINES) : undefined;
		if (this.closed || run !== this.run) return;
		if (activity) {
			const previous = this.rows().findIndex((row) => row.key === this.selectedKey);
			this.groups = groups;
			this.omitted = activity.omitted;
			this.loaded = true;
			this.problem = undefined;
			this.tail = tail;
			// The selected row ended: stay near its place.
			if (!rows.some((row) => row.key === this.selectedKey)) {
				this.selectedKey = rows[Math.min(Math.max(previous, 0), rows.length - 1)]?.key;
			}
			// The armed row may be gone or finished.
			const armed = rows.find((row) => row.key === this.armed?.row);
			if (this.armed && (!armed || (armed.kind === "command" && !armed.item.running))) this.armed = this.message = undefined;
		} else if (this.source.isKernelReady()) {
			this.problem = "The Kernel is not answering.";
		} else {
			this.groups = [];
			this.omitted = 0;
			this.problem = "No Kernel is running.";
		}
		this.timer = setTimeout(() => void this.refresh(), REFRESH_MS);
		this.timer.unref();
		this.tui.requestRender();
	}
}

/** One line of text that cannot move the cursor or change colours. */
function clean(text: string): string {
	return replaceControlCharacters(stripTerminalSequences(text));
}

/** `4s`, `2m 05s`, `1h 03m`. */
function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const pad = (n: number) => String(n).padStart(2, "0");
	const minutes = Math.floor(seconds / 60);
	return minutes < 60 ? `${minutes}m ${pad(seconds % 60)}s` : `${Math.floor(minutes / 60)}h ${pad(minutes % 60)}m`;
}
