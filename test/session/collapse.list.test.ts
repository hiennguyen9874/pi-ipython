import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, type HarnessOptions, resultText, runTurns, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (contextManagement: Record<string, unknown> = {}) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement: { enabled: true, list: true, ...contextManagement } });

const harness = (options: HarnessOptions = {}) => createHarness({ setup: config(), ...options });

/** A Cell's output without its Cell tag line. */
const untagged = (result: ToolResultMessage) => resultText(result).replace(/^<cell id="c\d+"\/>\n?/, "");

/** A Cell that prints 20,000 characters (about 5,000 tokens), so collapsing its turn saves more than the 4,000-token minimum. */
const bulky = (label: string) => `print(${JSON.stringify(label)} * 20000)`;

const collapse = (start: string, end: string, summary: string) =>
	`print(await harness.context.collapse(${JSON.stringify(start)}, ${JSON.stringify(end)}, ${JSON.stringify(summary)}))`;

const LIST = "import json\nrows = await harness.context.list()\nprint(json.dumps({'rows': rows, 'omitted': rows.omitted}))";
const tryList = "try:\n    await harness.context.list()\nexcept harness.ContextError as e:\n    print('ContextError:', e)";

interface Row { tag: string; start: string; end: string; collapsed: boolean; chars: number; preview: string }

/** One prompt with one turn per item (a Cell, or several Cells in one reply); returns the ipython results and requests. */
async function run(harness: Harness, ...turns: (string | string[])[]): Promise<{ results: ToolResultMessage[]; requests: string[] }> {
	const requests: string[] = [];
	/** The request as sent (system prompt, messages, tools); providers do not receive timestamps. */
	const record = (context: Context) => requests.push(JSON.stringify(context, (key, value) =>
		["timestamp", "durationMs", "api"].includes(key) ? undefined : value).replace(/tool:\d+:\w+/g, "tool").replaceAll(harness.cwd, "<cwd>"));
	const { results } = await runTurns(harness, turns, record);
	return { results, requests };
}

async function listReply(harness: Harness): Promise<{ rows: Row[]; omitted: number }> {
	const { results } = await run(harness, LIST);
	return JSON.parse(untagged(results[0]!)) as { rows: Row[]; omitted: number };
}

const list = async (harness: Harness): Promise<Row[]> => (await listReply(harness)).rows;

/** A UTF-16 surrogate without its partner: what cutting inside an emoji leaves. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

test("list() returns one bounded row per visible Cell and per visible Collapsed span, flattened after a nested Collapse", async () => {
	h = await harness();
	await run(h, `a = 1\n${bulky("x")}`, bulky("y"), bulky("z"), "print('kept')");

	const before = await list(h);
	expect(before.map((r) => [r.tag, r.collapsed])).toEqual([["c1", false], ["c2", false], ["c3", false], ["c4", false]]);
	expect(before[0]).toEqual({
		tag: "c1", start: "c1", end: "c1", collapsed: false, chars: expect.any(Number),
		preview: expect.stringMatching(/^a = 1 print\("x" \* 20000\) -> x+…$/),
	});
	expect(before[0]!.chars).toBeGreaterThan(20000);
	expect(before[3]!.preview).toBe("print('kept') -> kept");
	for (const row of before) expect(row.preview.length).toBeLessThanOrEqual(120);

	// c5 is the list Cell above; c6 stages the Collapse, which applies from the next request.
	const [staged] = (await run(h, collapse("c1", "c2", "Printed x and y lines; a = 1."))).results;
	expect(untagged(staged!)).toContain("Collapse of c1-c2 staged");
	const after = await list(h);
	expect(after.map((r) => [r.tag, r.start, r.end, r.collapsed])).toEqual([
		["c1-c2", "c1", "c2", true], ["c3", "c3", "c3", false], ["c4", "c4", "c4", false],
		["c5", "c5", "c5", false], ["c6", "c6", "c6", false],
	]);
	expect(after[0]!.preview).toBe("Printed x and y lines; a = 1.");
	expect(after[0]!.chars).toBeLessThan(500);

	// A nested Collapse whose start falls inside the earlier span widens to it and flattens into one row.
	const [nested] = (await run(h, collapse("c2", "c3", "x, y and z lines </collapsed>; a = 1."))).results;
	expect(untagged(nested!)).toContain("Collapse of c1-c3 staged");
	const flattened = await list(h);
	expect(flattened.map((r) => [r.tag, r.collapsed])).toEqual([
		["c1-c3", true], ["c4", false], ["c5", false], ["c6", false], ["c7", false], ["c8", false],
	]);
	// A closing tag in the summary is escaped, so it cannot end the Collapse early.
	expect(flattened[0]!.preview).toBe("x, y and z lines <\\/collapsed>; a = 1.");
});

test("the list and each preview stay bounded on a long session of parallel Cells, with code and result paired", async () => {
	h = await harness();
	// 22 replies of 10 parallel Cells each; the first Cell has long code and long output.
	const long = `# ${"c".repeat(500)}\nprint("o" * 5000)`;
	const codes = [long, ...Array.from({ length: 219 }, (_, i) => `print(${i + 1})`)];
	await run(h, ...Array.from({ length: 22 }, (_, t) => codes.slice(t * 10, t * 10 + 10)));
	const { rows, omitted } = await listReply(h);
	expect(rows).toHaveLength(200);
	expect(omitted).toBe(20);
	expect(new Set(rows.map((r) => r.tag)).size).toBe(200);
	expect(rows[0]!.preview.length).toBe(120);
	expect(rows[0]!.preview).toMatch(/^# c+… -> o+…$/);
	// Every other row pairs a Cell's code with its own result, and the oldest 200 Cells are the ones listed.
	const listed = rows.slice(1).map((r) => {
		const m = /^print\((\d+)\) -> (\d+)$/.exec(r.preview);
		expect(m?.[1]).toBe(m?.[2]);
		return Number(m![1]);
	});
	expect(listed.sort((x, y) => x - y)).toEqual(Array.from({ length: 199 }, (_, i) => i + 1));
	for (const row of rows) expect(row.preview.length).toBeLessThanOrEqual(120);

	const [shown] = (await run(h, "print(repr(await harness.context.list())[-40:])")).results;
	expect(untagged(shown!)).toMatch(/\]  # 21 newer units not listed\n?$/);
});

test("previews never split an emoji", async () => {
	h = await harness();
	// The code cut (60) and the result cut (120) both land inside an emoji, and so does the cut of the whole preview.
	await run(h, `ss="${"😀".repeat(40)}"\nprint(ss * 3)`);
	const [row] = await list(h);
	expect(row!.preview).toMatch(/^ss="(😀)+… -> (😀)+…$/u);
	expect(row!.preview.length).toBeLessThanOrEqual(120);
	expect(row!.preview).not.toMatch(LONE_SURROGATE);
});

test("Cells without a tag get no rows", async () => {
	h = await harness({ setup: config({ enabled: false }) });
	await run(h, "print('before tags')");
	const saved = h.fileEntries();
	await h.dispose();
	h = await harness({ entries: saved, sessionStartEvent: { type: "session_start", reason: "resume" } });
	await run(h, "print('tagged')");
	const rows = await list(h);
	expect(rows.map((r) => r.preview)).toEqual(["print('tagged') -> tagged"]);
});

test("list on with collapse off is reported as a config warning and list() raises", async () => {
	const notices: { message: string; type?: string }[] = [];
	h = await harness({ ui: { notify: (message, type) => notices.push({ message, type }) }, setup: config({ collapse: false }) });
	const [result] = await h.runCells(tryList);
	expect(notices).toContainEqual({
		message: 'pi-ipython config: "contextManagement.list" is ignored because contextManagement.collapse is off',
		type: "warning",
	});
	expect(resultText(result!)).toBe("ContextError: Collapse is turned off (contextManagement.collapse: false)");
});

test("list is off by default", async () => {
	h = await harness({ setup: (dirs) => writeConfigs(dirs, { contextManagement: { enabled: true } }) });
	const [result] = await h.runCells(tryList);
	expect(untagged(result!)).toBe("ContextError: harness.context.list() is turned off (contextManagement.list: false)");
});

test("calling list() without printing its rows leaves requests unchanged", async () => {
	const called = "rows = await harness.context.list()";
	const capture = async (code: string) => {
		h = await harness();
		const { requests } = await run(h, "a = 1", bulky("x"), code, "print(a)");
		await h.dispose();
		h = undefined;
		// The faux provider's usage counts the code's length; providers are not sent it.
		return requests.map((r) => JSON.stringify(JSON.parse(r.replaceAll(JSON.stringify(code).slice(1, -1), "<code>")),
			(key, value) => key === "usage" ? undefined : value));
	};
	const listed = await capture(called);
	const unlisted = await capture("rows = None");
	expect(listed).toHaveLength(5);
	expect(listed).toEqual(unlisted);
});

test("with list off, list() raises, and the switch leaves requests unchanged", async () => {
	const session = ["a = 1", bulky("x"), "print(a)"];
	const capture = async (contextManagement: Record<string, unknown>) => {
		h = await harness({ setup: config(contextManagement) });
		return (await run(h, ...session)).requests;
	};
	const on = await capture({ list: true });
	await h!.dispose();
	const off = await capture({ list: false });
	expect(off).toHaveLength(on.length);
	expect(off).toEqual(on);

	const [result] = await h!.runCells(tryList);
	expect(untagged(result!)).toBe("ContextError: harness.context.list() is turned off (contextManagement.list: false)");

	await h!.dispose();
	h = await harness({ setup: config({ enabled: false }) });
	const [disabled] = await h.runCells(tryList);
	expect(resultText(disabled!)).toContain("ContextError: Context management is turned off");
});
