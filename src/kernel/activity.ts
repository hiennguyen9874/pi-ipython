// What the Kernel is running, as the runtime's out-of-band `bash_activity` and `task_activity` lists report it.

/**
 * Whose a piece of work is: the running Cell's (`cell`), or a Cell's that ended (`background`). A `settling` command
 * has given its result and is about to exit; a `done` one ended with its Cell.
 */
export type WorkScope = "cell" | "background" | "settling" | "done";

export interface CommandActivity {
	id: string;
	command: string;
	pid: number;
	durationMs: number;
	running: boolean;
	/** When it ended, in ms since the epoch; for ordering the finished ones. */
	finishedAt?: number;
	exitCode?: number;
	scope: WorkScope;
	/** The user stopped it from `/kernel`. */
	stoppedByUser: boolean;
}

export interface TaskActivity {
	id: string;
	name: string;
	function: string;
	/** Where it waits, such as `<cell-3>:5`, and that source line. */
	location?: string;
	line?: string;
	scope: WorkScope;
	/** A cancel was requested and it has not ended. */
	cancelling: boolean;
}

export interface ThreadActivity {
	name: string;
	function: string;
	scope: WorkScope;
}

export interface KernelActivity {
	commands: CommandActivity[];
	tasks: TaskActivity[];
	threads: ThreadActivity[];
	/** Tasks and threads left out of a long list. */
	omitted: number;
	/** Background tasks and threads, the omitted ones included. */
	backgroundTasks: number;
	backgroundThreads: number;
}

type Frame = Record<string, unknown>;

/** The Kernel's activity from the two `done` frames. */
export function parseActivity(bash: Frame, work: Frame): KernelActivity {
	return {
		commands: rows(bash.activities).map((row) => ({
			id: text(row.id),
			command: text(row.command),
			pid: count(row.pid),
			durationMs: count(row.durationMs),
			running: row.status === "running",
			...(row.status === "running" ? {} : finishedAt(row)),
			...(typeof row.exitCode === "number" ? { exitCode: row.exitCode } : {}),
			scope: scope(row.scope),
			stoppedByUser: row.stoppedByUser === true,
		})),
		tasks: rows(work.tasks).map((row) => ({
			id: text(row.id),
			name: text(row.name),
			function: text(row.function),
			...(typeof row.location === "string" ? { location: row.location, line: text(row.line) } : {}),
			scope: scope(row.scope),
			cancelling: row.cancelling === true,
		})),
		threads: rows(work.threads).map((row) => ({ name: text(row.name), function: text(row.function), scope: scope(row.scope) })),
		omitted: count(work.omitted),
		backgroundTasks: count(work.backgroundTasks),
		backgroundThreads: count(work.backgroundThreads),
	};
}

function rows(value: unknown): Frame[] {
	return Array.isArray(value) ? value.filter((row): row is Frame => typeof row === "object" && row !== null) : [];
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function scope(value: unknown): WorkScope {
	return value === "cell" || value === "settling" || value === "done" ? value : "background";
}

/** Its start plus its duration; nothing when the start does not parse. */
function finishedAt(row: Frame): { finishedAt?: number } {
	const started = typeof row.startedAt === "string" ? Date.parse(row.startedAt) : Number.NaN;
	return Number.isFinite(started) ? { finishedAt: started + count(row.durationMs) } : {};
}
