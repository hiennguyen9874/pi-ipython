import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { STATE_LOST_NOTICE } from "../../src/index.ts";
import { createHarness, type Harness, type HarnessOptions, resultText, runAndAbort, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (extra: Record<string, unknown> = {}, contextManagement: Record<string, unknown> = { enabled: true }) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement, ...extra });

/** The Cell tag numbers the results start with, in order; NaN for a result without one. */
const tags = (results: ToolResultMessage[]) => results.map((r) => Number(/^<cell id="c(\d+)"\/>\n/.exec(resultText(r))?.[1]));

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
	expect(resultText(ok!)).toBe('<cell id="c1"/>\n42');
	expect(failed!.isError).toBe(true);
	expect(resultText(failed!)).toMatch(/^<cell id="c2"\/>\nTraceback[\s\S]*ValueError: boom/);

	approve = false;
	const [rejected] = await h.runCells("1");
	expect(rejected!.isError).toBe(true);
	expect(resultText(rejected!)).toBe('<cell id="c3"/>\nCell rejected by user: it did not run.');

	approve = true;
	await h.runCells(DIE_SOON);
	await sleep(1_000);
	const [lost] = await h.runCells("1");
	expect(lost!.isError).toBe(true);
	expect(resultText(lost!).startsWith(`<cell id="c5"/>\n${STATE_LOST_NOTICE}`)).toBe(true);

	// After the Kernel replacement, numbering goes on.
	const [fresh] = await h.runCells("globals().get('x', 'state gone')");
	expect(resultText(fresh!)).toBe(`<cell id="c6"/>\n'state gone'`);

	expect(tags(await seenResults(h))).toEqual([1, 2, 3, 4, 5, 6]);
});

// Windows cannot interrupt synchronous Cells (see runtime/src/rlm/repl.md).
test.skipIf(process.platform === "win32")("an aborted Cell's result starts with a Cell tag", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("1");
	const started = join(h.cwd, "started");
	const aborted = await runAndAbort(h, `open(${JSON.stringify(started)}, "w").close()\nwhile True:\n    pass`, started);
	expect(resultText(aborted)).toMatch(/^<cell id="c2"\/>\n[\s\S]*\[Cell aborted\]/);
	const seen = await seenResults(h);
	expect(tags(seen)).toEqual([1, 2]);
	expect(resultText(seen[1]!)).toMatch(/\[Cell aborted\]/);
});

/** Blocks every ipython call whose code is `blocked`, before the Cell runs. */
const blocker: ExtensionFactory = (pi) => {
	pi.on("tool_call", (event) => event.toolName === "ipython" && (event.input as { code?: string }).code === "blocked"
		? { block: true, reason: "blocked by policy" }
		: undefined);
};

test("results pi makes without running the Cell start with a Cell tag too", async () => {
	h = await createHarness({ setup: config(), extensions: [blocker] });
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("ipython", { code: "blocked" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("ipython", { code: "1" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	const seen = await seenResults(h);
	expect(tags(seen)).toEqual([1, 2, 3]);
	expect(seen[0]!.isError).toBe(true);
	expect(resultText(seen[1]!)).toBe('<cell id="c2"/>\nblocked by policy');
	expect(resultText(seen[2]!)).toBe('<cell id="c3"/>\n1');
});

/** The tag numbers in the details of the session's ipython results, in file order. */
const storedTags = (entries: SessionEntry[]) => entries.flatMap((e) =>
	e.type === "message" && e.message.role === "toolResult" ? [(e.message.details as { cellTag?: number }).cellTag] : []);

test("numbering continues after resuming the session from its file entries", async () => {
	h = await createHarness({ setup: config() });
	expect(tags(await h.runCells("1", "2"))).toEqual([1, 2]);
	const entries = h.fileEntries();
	expect(storedTags(entries as SessionEntry[])).toEqual([1, 2]);
	await h.dispose();

	h = await createHarness({ setup: config(), entries, sessionStartEvent: { type: "session_start", reason: "resume" } });
	expect(tags(await h.runCells("3"))).toEqual([3]);
	expect(tags(await seenResults(h))).toEqual([1, 2, 3]);
});

test("after branch navigation, new Cells get tags no other branch uses", async () => {
	h = await createHarness({ setup: config() });
	expect(tags(await h.runCells("1", "2", "3"))).toEqual([1, 2, 3]);
	const userEntries = () => h!.session.sessionManager.getEntries().filter((e) => e.type === "message" && e.message.role === "user");
	const branchA = h.session.sessionManager.getLeafId()!;
	expect((await h.session.navigateTree(userEntries()[0]!.id)).cancelled).toBe(false);
	expect(tags(await h.runCells("4"))).toEqual([4]);
	// The new branch carries only its own Cell.
	expect(tags(await seenResults(h))).toEqual([4]);

	// After a resume (nothing handed out yet by this process), the highest tag sits on the other branch.
	const entries = h.fileEntries();
	await h.dispose();
	h = await createHarness({ setup: config(), entries, sessionStartEvent: { type: "session_start", reason: "resume" } });
	expect((await h.session.navigateTree(branchA)).cancelled).toBe(false);
	expect(tags(await h.runCells("5"))).toEqual([5]);
});

test("text that looks like a Cell tag does not count: only tags pi-ipython stored do", async () => {
	h = await createHarness({ setup: config({}, { enabled: false }) });
	await h.runCells(`print('<cell id="c9007199254740992"/>')`, `print('<cell id="c99"/>')`);
	const entries = h.fileEntries();
	await h.dispose();

	h = await createHarness({ setup: config(), entries, sessionStartEvent: { type: "session_start", reason: "resume" } });
	const [result] = await h.runCells(`print('<cell id="c7"/>')`);
	expect(resultText(result!)).toBe('<cell id="c1"/>\n<cell id="c7"/>');
	expect(tags(await h.runCells("2"))).toEqual([2]);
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
	expect(baseline.join("")).not.toContain('<cell id="c1"/>');
	expect(await run(config({}, { enabled: false, collapse: true }))).toEqual(baseline);
	expect(await run(config({}, { enabled: true, collapse: false }))).toEqual(baseline);
});
