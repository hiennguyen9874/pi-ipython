import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { type ExtensionUIContext, initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, KeybindingsManager, TUI_KEYBINDINGS, type TUI, visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, beforeAll, expect, test, vi } from "vitest";
import { KernelClient } from "../../src/kernel/client.ts";
import { createHarness, type Harness, type HarnessOptions, kernelPids, resultText } from "../harness.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const ENTER = "\r";
const ESC = "\x1b";
const ANSI = /\x1b\[[0-9;]*m/g;

let h: Harness | undefined;
let view: (Component & { dispose?(): void }) | undefined;
let statuses: (string | undefined)[] = [];
let notified: string[] = [];
beforeAll(() => initTheme("dark"));
afterEach(async () => {
	view?.dispose?.();
	view = undefined;
	await h?.dispose();
	h = undefined;
	vi.restoreAllMocks();
});

/** A session whose UI keeps the footer statuses and notifications and opens custom components as `view`. */
async function harness(options: HarnessOptions = {}): Promise<Harness> {
	statuses = [];
	notified = [];
	const ui: Partial<ExtensionUIContext> = {
		notify: (message) => void notified.push(message),
		setStatus: (_key, text) => void statuses.push(text),
		custom: ((factory: (tui: TUI, theme: Theme, keys: KeybindingsManager, done: (result: never) => void) => Component) =>
			new Promise((resolve) => {
				const theme = (globalThis as Record<symbol, unknown>)[Symbol.for("@earendil-works/pi-coding-agent:theme")] as Theme;
				view = factory({ requestRender: () => {}, terminal: { rows: 50 } } as unknown as TUI, theme, new KeybindingsManager(TUI_KEYBINDINGS), resolve as (result: never) => void);
			})) as ExtensionUIContext["custom"],
	};
	h = await createHarness({ ui, ...options });
	return h;
}

const screen = (width = 160) => view!.render(width).map((line) => line.replace(ANSI, "").trimEnd()).join("\n");

function until(predicate: () => boolean, timeout = 10_000): Promise<void> {
	return vi.waitFor(() => expect(predicate()).toBe(true), { timeout, interval: 20 });
}

/** Open the view and wait for its first list; `closed` resolves when the view closes. */
async function open(harness: Harness): Promise<{ closed: Promise<void> }> {
	const closed = harness.session.prompt("/kernel");
	await until(() => view !== undefined && !screen().includes("Loading"));
	return { closed };
}

/** The lines of one group of the view. */
function group(title: string): string {
	return screen().split("\n\n").find((block) => block.startsWith(title)) ?? "";
}

function select(text: string): void {
	for (let i = 0; i < 20; i++) view!.handleInput!(UP);
	for (let i = 0; i < 20 && !screen().split("\n").some((l) => l.startsWith("❯") && l.includes(text)); i++) view!.handleInput!(DOWN);
	expect(screen()).toMatch(new RegExp(`❯.*${text}`));
}

const custom = (harness: Harness, type: string) =>
	harness.session.messages.filter((m) => m.role === "custom" && m.customType === type) as unknown as { content: string }[];
const stops = (harness: Harness) => custom(harness, "ipython_user_stop");
const requestText = (context: Context) => JSON.stringify(context.messages);
const occurrences = (text: string, part: string) => text.split(part).length - 1;

const BACKGROUND = [
	"import threading",
	"stop = threading.Event()",
	"def work(): stop.wait()",
	"async def f(): await asyncio.sleep(100)",
	"_ = bash('echo hello; sleep 100')",
	"asyncio.create_task(f())",
	"_ = await asyncio.to_thread(int)",
	"threading.Thread(target=work, name='my-thread', daemon=True).start()",
	"await asyncio.sleep(0.1)",
].join("\n");

test("work that outlives its Cell is listed and counted, without the runtime's own", async () => {
	h = await harness();
	await h.runCells(BACKGROUND);
	await until(() => statuses.at(-1) === "1 bash · 1 task · 1 thread");
	const { closed } = await open(h);
	expect(group("Current Cell")).toBe("");
	const lines = group("Background work").split("\n").slice(1);
	expect(lines).toHaveLength(3);
	expect(lines[0]).toMatch(/^❯ bash  pid \d+  \d+s  running  echo hello; sleep 100$/);
	expect(lines[1]).toMatch(/^  task  Task-\d+  f  at <cell-\d+>:4  async def f\(\): await asyncio\.sleep\(100\)$/);
	expect(lines[2]).toBe("  thread  my-thread  work");
	expect(screen(30).split("\n").every((l) => visibleWidth(l) <= 30)).toBe(true);

	view!.handleInput!(ENTER);
	await until(() => /Output of pid \d+\nhello/.test(screen()));

	const before = h.session.messages.length;
	view!.handleInput!(ESC);
	await closed;
	expect(h.session.messages.length).toBe(before);
});

test("a command the running Cell awaits is under Current Cell; killing it lets the Cell continue", async () => {
	h = await harness();
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code: "r = await bash('sleep 100')\nprint('went on', r.ok)" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("ipython", { code: "1" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const run = h.session.prompt("go");
	// Until the Kernel is up, the command only says that there is none.
	await until(() => {
		void h!.session.prompt("/kernel");
		return view !== undefined;
	});
	await until(() => group("Current Cell").includes("sleep 100"));
	expect(group("Background work")).toBe("");
	expect(statuses.filter((s) => s !== undefined)).toEqual([]);

	view!.handleInput!("k");
	view!.handleInput!("k");
	await run;
	const result = h.session.messages.find((m): m is ToolResultMessage => m.role === "toolResult")!;
	expect(result.isError).toBe(false);
	expect(resultText(result)).toMatch(/^went on False\n\n\[bash stopped by the user, exit -?\d+, \d+\.\ds: sleep 100\]$/);
	expect(stops(h)).toEqual([]);
});

test("the footer clears after the last Background work ends, and polling stops", async () => {
	const list = vi.spyOn(KernelClient.prototype, "listActivity");
	h = await harness({ mode: "rpc" });
	// RPC would wake the model for the finished command.
	h.setResponses([]);
	await h.runCells("h = bash('while [ ! -f release ]; do sleep 0.02; done')");
	h.setResponses([fauxAssistantMessage("noted")]);
	await until(() => statuses.at(-1) === "1 bash");
	writeFileSync(join(h.cwd, "release"), "");
	await until(() => statuses.at(-1) === undefined);
	const calls = list.mock.calls.length;
	await sleep(2_500);
	expect(list.mock.calls.length).toBe(calls);
});

test("one key press stops nothing; killing while idle starts no turn and tells the model once", async () => {
	h = await harness({ mode: "tui" });
	await h.runCells("h = bash('trap \"\" TERM; echo $$ > pid; while :; do sleep 0.1; done')");
	await until(() => existsSync(join(h!.cwd, "pid")));
	await open(h);
	view!.handleInput!("k");
	expect(screen()).toContain("Press k again to kill this command.");
	// Another key disarms it.
	view!.handleInput!(DOWN);
	view!.handleInput!("k");
	await sleep(500);
	expect(group("Background work")).toContain("running");
	expect(stops(h)).toEqual([]);

	const before = h.session.messages.length;
	view!.handleInput!("k");
	await until(() => stops(h!).length === 1);
	await until(() => group("Background work").includes("stopping"));
	// Again, while it ignores SIGTERM.
	view!.handleInput!("k");
	view!.handleInput!("k");
	await until(() => /exit -?\d+, stopped by you/.test(group("Recently finished")), 15_000);
	await sleep(500);
	expect(h.session.isIdle).toBe(true);
	expect(h.session.messages.length).toBe(before + 1);
	expect(stops(h)[0]!.content).toMatch(/^\[user-stop pid:\d+\]\n\nCommand: "trap .*"\n\nThe user stopped this command from \/kernel, so its exit code does not mean it failed\. If you kept its handle/);

	let request = "";
	h.setResponses([(context) => {
		request = requestText(context);
		return fauxAssistantMessage("ok");
	}]);
	await h.session.prompt("next");
	expect(occurrences(request, "[user-stop pid:")).toBe(1);
	expect(request).not.toContain("[bash-done pid:");
});

test("stopping Background work during a run tells that run's next request", async () => {
	h = await harness();
	await h.runCells(BACKGROUND);
	const requests: string[] = [];
	h.setResponses([
		(context) => {
			requests.push(requestText(context));
			return fauxAssistantMessage(fauxToolCall("ipython", {
				code: "import os\nwhile not os.path.exists('release'): await asyncio.sleep(0.02)",
			}), { stopReason: "toolUse" });
		},
		(context) => {
			requests.push(requestText(context));
			return fauxAssistantMessage("done");
		},
	]);
	const run = h.session.prompt("go");
	await until(() => requests.length === 1);
	await open(h);
	select("hello; sleep 100");
	view!.handleInput!("k");
	view!.handleInput!("k");
	await until(() => group("Recently finished").includes("stopped by you"));
	select("task  Task-");
	view!.handleInput!("c");
	expect(screen()).toContain("Press c again");
	// Past the next refresh, the task still runs.
	await sleep(1_500);
	expect(group("Background work")).toMatch(/task  Task-\S+  f  at/);
	expect(group("Background work")).not.toContain("cancel requested");
	view!.handleInput!("c");
	await until(() => !group("Background work").includes("task  Task-"));
	expect(group("Background work")).toContain("my-thread");
	writeFileSync(join(h.cwd, "release"), "");
	await run;
	expect(requests).toHaveLength(2);
	expect(requests[0]).not.toContain("[user-stop");
	expect(occurrences(requests[1]!, "[user-stop pid:")).toBe(1);
	expect(occurrences(requests[1]!, "[user-stop task:")).toBe(1);
	expect(requests[1]).toContain("The user asked this asyncio task to cancel");
	await until(() => statuses.at(-1) === "1 thread");
});

test("a finished command's notice does not wait for a command the user stopped", async () => {
	h = await harness();
	await h.runCells("a = bash('while [ ! -f release ]; do sleep 0.02; done')\nb = bash('sleep 100')");
	h.setResponses([fauxAssistantMessage("noted")]);
	writeFileSync(join(h.cwd, "release"), "");
	await open(h);
	await until(() => group("Recently finished").includes("release"));
	await sleep(300);
	expect(custom(h, "ipython_bash_done")).toEqual([]);
	select("sleep 100");
	view!.handleInput!("k");
	view!.handleInput!("k");
	await until(() => custom(h!, "ipython_bash_done").length === 1);
	await h.session.waitForIdle();
	expect(custom(h, "ipython_bash_done")[0]!.content).not.toContain("sleep 100");
	expect(stops(h)).toHaveLength(1);
});

test("Recently finished puts the command that ended last first, whatever the launch order", async () => {
	h = await harness();
	h.setResponses([fauxAssistantMessage("noted"), fauxAssistantMessage("noted")]);
	await h.runCells("a = bash('while [ ! -f release ]; do sleep 0.02; done')\nb = bash('sleep 0.3; echo quick')");
	// The quick one ends first.
	await sleep(1_000);
	writeFileSync(join(h.cwd, "release"), "");
	await until(() => custom(h!, "ipython_bash_done").length > 0);
	await h.session.waitForIdle();
	await open(h);
	const lines = group("Recently finished").split("\n").slice(1);
	expect(lines).toHaveLength(2);
	expect(lines[0]).toContain("release");
	expect(lines[1]).toContain("echo quick");
});

test("without a Kernel /kernel says so and starts none", async () => {
	h = await harness();
	const pids = kernelPids();
	await h.session.prompt("/kernel");
	expect(notified).toEqual(["No Kernel is running. The first Cell starts one."]);
	expect(view).toBeUndefined();
	expect(kernelPids()).toEqual(pids);
	expect(h.session.messages).toEqual([]);
});

test("RPC mode gets the list as text", async () => {
	h = await harness({ mode: "rpc" });
	await h.runCells("1");
	await h.session.prompt("/kernel");
	expect(notified).toEqual(["Nothing is running."]);
	await h.runCells(BACKGROUND);
	await h.session.prompt("/kernel");
	expect(view).toBeUndefined();
	expect(notified[1]).toMatch(/^Background work\n  bash  pid \d+  \d+s  running  echo hello; sleep 100\n  task  Task-\d+  f  at .*\n  thread  my-thread  work$/);
});
