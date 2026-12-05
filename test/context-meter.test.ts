import { type Context, fauxAssistantMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText, runTurns, withoutUsage, writeConfigs } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const WINDOW = 5000;
const SMALL_WINDOW = [{ id: "faux-1", contextWindow: WINDOW }];

const config = (contextManagement: Record<string, unknown>) => (dirs: { cwd: string; agentDir: string }) =>
	writeConfigs(dirs, { contextManagement: { enabled: true, ...contextManagement } });

const METER = /\[context ~(\d+)\/(\d+) tokens(?:, notice at (\d+))?(?:, compaction at (\d+))?; latest available estimate, not counting this result\]/g;

/** The meter lines in a Cell result. */
const meters = (text: string) => [...text.matchAll(METER)];

/** The ipython results a request carried, as the provider saw them. */
const carried = (context: Context) =>
	context.messages.filter((m): m is ToolResultMessage => m.role === "toolResult").map(resultText);

test("with the meter on, each Cell result the provider sees ends with one usage line, labelled as the latest available estimate", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true }) });
	h.session.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 1000 } });
	const { requests } = await runTurns(h, ["print('a')", ["print('b')", "print('c')"], "print('x' * 400)"]);
	const last = carried(requests.at(-1)!);
	expect(last).toHaveLength(4);
	for (const text of last) {
		expect(meters(text)).toHaveLength(1);
		// The tag starts the result and the meter ends it, on its own line.
		expect(text).toMatch(/^\[c\d+\]\n[\s\S]*\n\[context ~\d+\/5000 tokens, notice at 3000, compaction at 4000; latest available estimate, not counting this result\]$/);
	}
	expect(last[0]).toMatch(/^\[c1\]\na\n\[context ~/);
	// Each result's meter is the estimate before that result: it grows across turns.
	const tokens = last.map((text) => Number(meters(text)[0]![1]));
	expect(tokens[3]!).toBeGreaterThan(tokens[0]!);
	// Earlier results are never rewritten: what the second request carried is a prefix of what the last one carries.
	expect(last.slice(0, 1)).toEqual(carried(requests[1]!));
});

test("the meter shows the estimate usage() reads in the same Cell: it does not count the Cell's own result", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true }) });
	await h.runCells("print('warm up')");
	const [result] = await h.runCells("print((await pi.context.usage())['tokens'])\nprint('y' * 2000)");
	const text = resultText(result!);
	const [meter] = meters(text);
	expect(meter![1]).toBe(text.split("\n")[1]);
	// No compaction trigger while compaction is disabled; the default 0.75 then applies to the window.
	expect(meter![4]).toBeUndefined();
	expect(meter![3]).toBe(String(WINDOW * 0.75));
	expect(meter![2]).toBe(String(WINDOW));
});

test("a per-model reserveTokens override sets the compaction trigger the meter shows", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true }) });
	h.session.settingsManager.applyOverrides({
		compaction: { enabled: true, reserveTokens: 1000, modelOverrides: { "faux/faux-1": { reserveTokens: 1500 } } },
	});
	const [result] = await h.runCells("print(1)");
	const [meter] = meters(resultText(result!));
	expect(meter![4]).toBe("3500");
	expect(meter![3]).toBe(String(Math.floor(3500 * 0.75)));
});

test("with the meter off, results are unchanged", async () => {
	for (const setup of [config({}), config({ meter: false }), config({ enabled: false, meter: true })]) {
		h = await createHarness({ fauxModels: SMALL_WINDOW, setup });
		const { requests } = await runTurns(h, ["print('a')", "1/0"]);
		for (const text of carried(requests.at(-1)!)) expect(text).not.toContain("[context ~");
		await h.dispose();
		h = undefined;
	}
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: false }) });
	const [result] = await h.runCells("print('a')");
	expect(resultText(result!)).toBe("[c1]\na");
});

test("with collapse off the meter still runs, on results without a Cell tag, failed ones included", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true, collapse: false }) });
	const [ok, failed] = await h.runCells("print('a')", "1/0");
	expect(resultText(ok!)).toMatch(/^a\n\[context ~\d+\/5000 tokens, notice at 3750; latest available estimate, not counting this result\]$/);
	expect(failed!.isError).toBe(true);
	expect(meters(resultText(failed!))).toHaveLength(1);
	expect(resultText(failed!)).toMatch(/\[context ~[^\]]+\]$/);
});

test("the meter is omitted while the estimate is unknown", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, extensions: [withoutUsage], setup: config({ meter: true }) });
	const [before] = await h.runCells("print('x' * 800)");
	expect(meters(resultText(before!))).toHaveLength(1);
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("Summary."), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	const [after] = await h.runCells("print('after')");
	expect(resultText(after!)).toMatch(/^\[c\d+\]\nafter$/);
});

test("a result ending in an image gets the meter as a text block after the image", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true }) });
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const { requests } = await runTurns(h, [`from rlm.repl import emit\nemit({'image/png': '${png}'})`]);
	const result = requests.at(-1)!.messages.find((m): m is ToolResultMessage => m.role === "toolResult")!;
	const types = result.content.map((block) => block.type);
	expect(types.indexOf("image")).toBeGreaterThanOrEqual(0);
	expect(types.at(-1)).toBe("text");
	expect(types.lastIndexOf("image")).toBeLessThan(types.length - 1);
	const last = result.content.at(-1)!;
	expect(last.type === "text" && meters(last.text)).toHaveLength(1);
	expect(meters(resultText(result))).toHaveLength(1);
});

test("a meter pi's settings cannot produce is left out, and the result keeps its Cell tag", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true }) });
	h.session.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: -1 } });
	// Pi then rejects the settings itself when it checks compaction after the run; the stored result is what matters.
	await expect(h.runCells("print('a')")).rejects.toThrow("Invalid compaction.reserveTokens setting");
	const result = h.session.messages.findLast((m): m is ToolResultMessage => m.role === "toolResult");
	expect(resultText(result!)).toBe("[c1]\na");
});
