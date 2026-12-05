import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, type HarnessOptions, resultText, writeConfigs } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (contextManagement: Record<string, unknown> = {}) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement: { enabled: true, list: true, ...contextManagement } });

const harness = (options: HarnessOptions = {}) => createHarness({ setup: config(), ...options });

/** A Cell's output without its Cell tag line. */
const untagged = (result: ToolResultMessage) => resultText(result).replace(/^\[c\d+\]\n?/, "");

/** A Cell that prints about 2,000 characters, so a short summary is well under half of its turn. */
const bulky = (label: string) => `print(${JSON.stringify(label)} * 2000)`;

const collapse = (start: string, end: string, summary: string) =>
	`print(await pi.context.collapse(${JSON.stringify(start)}, ${JSON.stringify(end)}, ${JSON.stringify(summary)}))`;

const LIST = "import json\nprint(json.dumps(await pi.context.list()))";
const tryList = "try:\n    await pi.context.list()\nexcept pi.ContextError as e:\n    print('ContextError:', e)";

interface Row { tag: string; start: string; end: string; collapsed: boolean; chars: number; preview: string }

/** One prompt in which the model runs one Cell per turn; returns the ipython results and every request's messages. */
async function run(harness: Harness, ...codes: string[]): Promise<{ results: ToolResultMessage[]; requests: string[] }> {
	const requests: string[] = [];
	/** The request as sent (system prompt, messages, tools); providers do not receive timestamps. */
	const record = (context: Context) => requests.push(JSON.stringify(context, (key, value) =>
		["timestamp", "durationMs", "api"].includes(key) ? undefined : value).replace(/tool:\d+:\w+/g, "tool").replaceAll(harness.cwd, "<cwd>"));
	harness.setResponses([
		...codes.map((code) => (context: Context) => {
			record(context);
			return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
		}),
		(context: Context) => {
			record(context);
			return fauxAssistantMessage("done");
		},
	]);
	const before = harness.session.sessionManager.getEntries().length;
	await harness.session.prompt("go");
	const results = harness.session.sessionManager.getEntries().slice(before).flatMap((e) =>
		e.type === "message" && e.message.role === "toolResult" ? [e.message] : []);
	return { results, requests };
}

async function list(harness: Harness): Promise<Row[]> {
	const { results } = await run(harness, LIST);
	return JSON.parse(untagged(results[0]!)) as Row[];
}

test("list() returns one bounded row per visible Cell and per visible Collapsed span, flattened after a nested Collapse", async () => {
	h = await harness();
	await run(h, `a = 1\n${bulky("x")}`, bulky("y"), bulky("z"), "print('kept')");

	const before = await list(h);
	expect(before.map((r) => [r.tag, r.collapsed])).toEqual([["c1", false], ["c2", false], ["c3", false], ["c4", false]]);
	expect(before[0]).toEqual({
		tag: "c1", start: "c1", end: "c1", collapsed: false, chars: expect.any(Number),
		preview: expect.stringMatching(/^a = 1 print\("x" \* 2000\) -> x+…$/),
	});
	expect(before[0]!.chars).toBeGreaterThan(2000);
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
	const [nested] = (await run(h, collapse("c2", "c3", "x, y and z lines; a = 1."))).results;
	expect(untagged(nested!)).toContain("Collapse of c1-c3 staged");
	const flattened = await list(h);
	expect(flattened.map((r) => [r.tag, r.collapsed])).toEqual([
		["c1-c3", true], ["c4", false], ["c5", false], ["c6", false], ["c7", false], ["c8", false],
	]);
	expect(flattened[0]!.preview).toBe("x, y and z lines; a = 1.");
});

test("the list and each preview stay bounded on a long session", async () => {
	h = await harness();
	// One turn of many parallel Cells, one of them with long code and long output.
	const long = `# ${"c".repeat(500)}\nprint("o" * 5000)`;
	await h.runCells(long, ...Array.from({ length: 219 }, (_, i) => `print(${i})`));
	const rows = await list(h);
	expect(rows).toHaveLength(200);
	expect(rows[0]!.tag).toBe("c1");
	expect(rows.at(-1)!.tag).toBe("c200");
	expect(rows[0]!.preview.length).toBe(120);
	expect(rows[0]!.preview).toContain("…");
	for (const row of rows) expect(row.preview.length).toBeLessThanOrEqual(120);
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
	expect(untagged(result!)).toBe("ContextError: pi.context.list() is turned off (contextManagement.list: false)");

	await h!.dispose();
	h = await harness({ setup: config({ enabled: false }) });
	const [disabled] = await h.runCells(tryList);
	expect(resultText(disabled!)).toContain("ContextError: Context management is turned off");
});
