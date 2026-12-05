import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { STATE_LOST_NOTICE } from "../src/index.ts";
import { createHarness, type Harness, type HarnessOptions, resultText, writeConfigs } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (extra: Record<string, unknown> = {}, contextManagement: Record<string, unknown> = { enabled: true }) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement, ...extra });

/** The Cell tag numbers the results start with, in order; NaN for a result without one. */
const tags = (results: ToolResultMessage[]) => results.map((r) => Number(/^\[c(\d+)\]\n/.exec(resultText(r))?.[1]));

/** The ipython results the provider receives on the next request. */
async function seenResults(harness: Harness): Promise<ToolResultMessage[]> {
	let seen: ToolResultMessage[] = [];
	harness.setResponses([(context: Context) => {
		seen = context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult" && m.toolName === "ipython");
		return fauxAssistantMessage("ok");
	}]);
	await harness.session.prompt("look");
	return seen;
}

/** A Cell that defines `x`, then kills its Kernel shortly after returning. */
const DIE_SOON = "x = 41\nimport os, threading\nthreading.Timer(0.2, lambda: os._exit(9)).start()";

test("with Collapse on, every kind of Cell result starts with a Cell tag, and tags increase by Cell", async () => {
	let approve = true;
	h = await createHarness({
		setup: config({ confirmEachCell: true }),
		ui: { confirm: async () => approve },
	});
	const [ok, failed] = await h.runCells("40 + 2", "raise ValueError('boom')");
	expect(resultText(ok!)).toBe("[c1]\n42");
	expect(failed!.isError).toBe(true);
	expect(resultText(failed!)).toMatch(/^\[c2\]\nTraceback[\s\S]*ValueError: boom/);

	approve = false;
	const [rejected] = await h.runCells("1");
	expect(rejected!.isError).toBe(true);
	expect(resultText(rejected!)).toBe("[c3]\nCell rejected by user: it did not run.");

	approve = true;
	await h.runCells(DIE_SOON);
	await sleep(1_000);
	const [lost] = await h.runCells("1");
	expect(lost!.isError).toBe(true);
	expect(resultText(lost!).startsWith(`[c5]\n${STATE_LOST_NOTICE}`)).toBe(true);

	// After the Kernel replacement, numbering goes on.
	const [fresh] = await h.runCells("globals().get('x', 'state gone')");
	expect(resultText(fresh!)).toBe("[c6]\n'state gone'");

	expect(tags(await seenResults(h))).toEqual([1, 2, 3, 4, 5, 6]);
});

// Windows cannot interrupt synchronous Cells (see runtime/src/rlm/repl.md).
test.skipIf(process.platform === "win32")("an aborted Cell's result starts with a Cell tag", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("1");
	const started = join(h.cwd, "started");
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code: `open(${JSON.stringify(started)}, "w").close()\nwhile True:\n    pass` }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const before = h.session.messages.length;
	const run = h.session.prompt("run it");
	const deadline = Date.now() + 10_000;
	while (!existsSync(started)) {
		if (Date.now() > deadline) throw new Error("Cell did not start");
		await sleep(20);
	}
	await h.session.abort();
	await run;
	const aborted = h.session.messages.slice(before).find((m): m is ToolResultMessage => m.role === "toolResult")!;
	expect(resultText(aborted)).toMatch(/^\[c2\]\n[\s\S]*\[Cell aborted\]/);
});

test("numbering continues after resuming the session from its file entries", async () => {
	h = await createHarness({ setup: config() });
	expect(tags(await h.runCells("1", "2"))).toEqual([1, 2]);
	const entries = h.fileEntries();
	await h.dispose();

	h = await createHarness({ setup: config(), entries, sessionStartEvent: { type: "session_start", reason: "resume" } });
	expect(tags(await h.runCells("3"))).toEqual([3]);
	expect(tags(await seenResults(h))).toEqual([1, 2, 3]);
});

test("after branch navigation, new Cells get tags no other branch uses", async () => {
	h = await createHarness({ setup: config() });
	expect(tags(await h.runCells("1", "2", "3"))).toEqual([1, 2, 3]);
	const first = h.session.sessionManager.getEntries().find((e) => e.type === "message" && e.message.role === "user")!;
	expect((await h.session.navigateTree(first.id)).cancelled).toBe(false);
	expect(tags(await h.runCells("4"))).toEqual([4]);
	// The new branch carries only its own Cell.
	expect(tags(await seenResults(h))).toEqual([4]);
});

test("with the feature off, or with collapse off, Cell results are byte-identical to the current behavior", async () => {
	const cells = ["40 + 2", "raise ValueError('boom')", "print('hi')", "None"];
	const run = async (setup?: HarnessOptions["setup"]) => {
		h = await createHarness({ setup });
		await h.runCells(...cells);
		const seen = await seenResults(h);
		await h.dispose();
		h = undefined;
		return seen.map(({ content, isError }) => JSON.stringify({ content, isError }));
	};
	const baseline = await run();
	expect(baseline.join("")).not.toContain("[c1]");
	expect(await run(config({}, { enabled: false, collapse: true }))).toEqual(baseline);
	expect(await run(config({}, { enabled: true, collapse: false }))).toEqual(baseline);
});
