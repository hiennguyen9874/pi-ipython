// The footer status: a count of Background work, refreshed after each Cell and polled only while there is some.

import type { KernelActivity } from "../kernel/activity.ts";

const POLL_MS = 2_000;

interface BackgroundStatusHost {
	/** Undefined when no Kernel is ready or it does not answer. */
	listActivity(): Promise<KernelActivity | undefined>;
	/** Whether a Kernel is ready, to tell a slow answer from no Kernel. */
	isKernelReady(): boolean;
	/** Show the status, or clear it. */
	show(text: string | undefined): void;
}

export class BackgroundStatus {
	private shown: string | undefined;
	private timer?: ReturnType<typeof setTimeout>;
	/** Bumped by every refresh and stop, so an answer that comes later is dropped. */
	private run = 0;

	constructor(private readonly host: BackgroundStatusHost) {}

	async refresh(): Promise<void> {
		clearTimeout(this.timer);
		const run = ++this.run;
		const activity = await this.host.listActivity();
		if (run !== this.run) return;
		if (activity) this.show(backgroundSummary(activity));
		else if (!this.host.isKernelReady()) return this.stop();
		// Work of a Cell still running after its call returned, and commands about to exit, may yet count.
		if (activity && this.shown === undefined && !mayBecomeBackground(activity)) return;
		this.timer = setTimeout(() => void this.refresh(), POLL_MS);
		this.timer.unref();
	}

	/** Clear the status and stop polling. */
	stop(): void {
		clearTimeout(this.timer);
		this.run++;
		this.show(undefined);
	}

	private show(text: string | undefined): void {
		if (text === this.shown) return;
		this.shown = text;
		this.host.show(text);
	}
}

/** Such as `2 bash · 1 task · 1 thread`; undefined when there is no Background work. */
export function backgroundSummary({ commands, backgroundTasks, backgroundThreads }: KernelActivity): string | undefined {
	const bash = commands.filter((c) => c.running && c.scope === "background").length;
	const parts = [
		...(bash ? [`${bash} bash`] : []),
		...(backgroundTasks ? [`${backgroundTasks} task${backgroundTasks === 1 ? "" : "s"}`] : []),
		...(backgroundThreads ? [`${backgroundThreads} thread${backgroundThreads === 1 ? "" : "s"}`] : []),
	];
	return parts.length ? parts.join(" · ") : undefined;
}

function mayBecomeBackground({ commands, tasks, threads }: KernelActivity): boolean {
	return commands.some((c) => c.running && (c.scope === "cell" || c.scope === "settling")) ||
		tasks.some((t) => t.scope === "cell") || threads.some((t) => t.scope === "cell");
}
