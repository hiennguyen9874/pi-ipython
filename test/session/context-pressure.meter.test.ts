import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentTools, type ToolResultMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../../src/config.ts";
import { CONTEXT_PRESSURE_TYPE } from "../../src/session/context-pressure.ts";
import { autoCompact, bulky, createHarness, type Harness, resultText, runTurns, withoutUsage, writeConfigs } from "../harness.ts";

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
		expect(text).toMatch(/^<cell id="c\d+"\/>\n[\s\S]*\n\[context ~\d+\/5000 tokens, notice at 3000, compaction at 4000; latest available estimate, not counting this result\]$/);
	}
	expect(last[0]).toMatch(/^<cell id="c1"\/>\na\n\[context ~/);
	// Each result's meter is the estimate before that result: it grows across turns.
	const tokens = last.map((text) => Number(meters(text)[0]![1]));
	expect(tokens[3]!).toBeGreaterThan(tokens[0]!);
	// Earlier results are never rewritten: what the second request carried is a prefix of what the last one carries.
	expect(last.slice(0, 1)).toEqual(carried(requests[1]!));
});

test("the meter shows the estimate usage() reads in the same Cell: it does not count the Cell's own result", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: true }) });
	await h.runCells("print('warm up')");
	const [result] = await h.runCells("print((await harness.context.usage())['tokens'])\nprint('y' * 2000)");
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
	for (const setup of [config({ meter: false }), config({ enabled: false, meter: true })]) {
		h = await createHarness({ fauxModels: SMALL_WINDOW, setup });
		const { requests } = await runTurns(h, ["print('a')", "1/0"]);
		for (const text of carried(requests.at(-1)!)) expect(text).not.toContain("[context ~");
		await h.dispose();
		h = undefined;
	}
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ meter: false }) });
	const [result] = await h.runCells("print('a')");
	expect(resultText(result!)).toBe('<cell id="c1"/>\na');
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
	expect(resultText(after!)).toMatch(/^<cell id="c\d+"\/>\nafter$/);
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
	expect(resultText(result!)).toBe('<cell id="c1"/>\na');
});

/** A Cell that prints pi's estimate as `usage()` reads it (the one its meter would show), then about `tokens` more. */
const probe = (tokens = 0) => `print((await harness.context.usage())['tokens'])\n${bulky(tokens)}`;

/** The estimate a `probe` Cell printed. */
const probed = (result: ToolResultMessage) => Number(resultText(result).replace(/^<cell id="c\d+"\/>\n/, "").split("\n")[0]);

/**
 * One prompt with one Cell per turn that also answers pi's compaction summary requests (they carry no tools); returns
 * the ipython results stored on the branch.
 */
async function runCompacting(harness: Harness, codes: string[]): Promise<ToolResultMessage[]> {
	const remaining = [...codes];
	harness.setResponses(Array.from({ length: 40 }, () => (context: Context) => {
		if (!getCurrentTools(context.messages).some((t) => t.name === "ipython")) return fauxAssistantMessage("Summary.");
		const code = remaining.shift();
		return code === undefined ? fauxAssistantMessage("done") : fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
	}));
	await harness.session.prompt("go");
	return harness.session.sessionManager.getEntries().flatMap((e) =>
		e.type === "message" && e.message.role === "toolResult" ? [e.message] : []);
}

test("by default (\"auto\") the meter appears once the estimate reaches the notice threshold, and stops after a Collapse brings it below", async () => {
	// The harness disables compaction: the default threshold is 0.75 of the window, 15000. The window is large enough
	// that collapsing the three bulky Cells saves over the 4,000-token minimum.
	h = await createHarness({ fauxModels: [{ id: "faux-1", contextWindow: 20_000 }], setup: config({}) });
	expect(loadConfig(h.cwd, h.agentDir).config.contextManagement.meter).toBe("auto");
	const turns = ["print('a')", bulky(4800), bulky(4800), bulky(4800), "print('e')",
		`print(await harness.context.collapse("c2", "c4", "Printed bulky lines."))`, "print('f')", "print('g')"];
	// What each request carried, serialized when it was sent: a later in-place edit cannot hide a rewrite.
	const sent: string[][] = [];
	const { results, requests } = await runTurns(h, turns, (context) => sent.push(carried(context)));
	const lines = results.map((r) => meters(resultText(r)));
	// Below the threshold: no line; at or past it: one line per result, with the unchanged wording.
	expect(lines.map((m) => m.length)).toEqual([0, 0, 0, 0, 1, 1, 0, 0]);
	for (const [meter] of lines.slice(4, 6)) {
		expect(Number(meter![1])).toBeGreaterThanOrEqual(15000);
		expect(meter![3]).toBe("15000");
	}
	expect(resultText(results[4]!)).toMatch(/^<cell id="c5"\/>\ne\n\[context ~\d+\/20000 tokens, notice at 15000; latest available estimate, not counting this result\]$/);
	// Earlier results are never rewritten: each request carries the earlier ones byte-identical, before and after the
	// Collapse (whose span is replaced by its header).
	const firstSeen = new Map<string, string>();
	for (const texts of sent) {
		for (const text of texts) {
			const tag = /^<cell id="c\d+"\/>/.exec(text)![0];
			expect(text).toBe(firstSeen.get(tag) ?? text);
			firstSeen.set(tag, text);
		}
	}
	expect(sent.at(-1)!).toEqual(carried(requests.at(-1)!));
	expect(sent.at(-1)!.map((t) => /^<cell id="c\d+"\/>/.exec(t)![0])).toEqual([1, 5, 6, 7, 8].map((n) => `<cell id="c${n}"/>`));
});

test("a Context-pressure notice held back because it would trip compaction still starts the \"auto\" meter", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ noticeThreshold: 2000 }) });
	// Turn-end estimates grow about 520 a turn: the second, about 2,430, is past the count and under the trigger, 2,680, but
	// not by the notice's own size, so the notice is held back. The trigger sits mid-band, so small prompt changes do not
	// move the test.
	autoCompact(h, WINDOW - 2680);
	await runTurns(h, Array.from({ length: 3 }, () => bulky(500)));
	const branch = h.session.sessionManager.getBranch();
	const metered = branch.findIndex((e) => e.type === "message" && e.message.role === "toolResult" && meters(resultText(e.message)).length === 1);
	const isNotice = (e: SessionEntry) => e.type === "custom_message" && e.customType === CONTEXT_PRESSURE_TYPE;
	expect(metered).toBeGreaterThan(0);
	expect(branch.slice(0, metered).some(isNotice)).toBe(false);
	const [meter] = meters(resultText((branch[metered] as { message: ToolResultMessage }).message));
	expect(meter![3]).toBe("2000");
	// The estimate was at or past the count and below the trigger, so the notice was due: only its own size held it back.
	expect(Number(meter![1])).toBeGreaterThanOrEqual(2000);
	expect(Number(meter![1])).toBeLessThan(2680);
});

test("with the notice threshold at or above the trigger, \"auto\" never shows the meter", async () => {
	// The trigger must equal an estimate a probe will read, so measure them first, with compaction on but out of reach: a fixed
	// number would break whenever the prompt changes size.
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ noticeThreshold: WINDOW - 1 }) });
	autoCompact(h, 1); // compaction and the notice out of reach
	const estimates = (await runCompacting(h, Array.from({ length: 7 }, () => probe(500)))).map(probed);
	await h.dispose();
	const trigger = estimates.findLast((tokens) => tokens <= WINDOW - 500)!;
	expect(trigger).toBeGreaterThan(WINDOW / 2);

	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ noticeThreshold: trigger }) });
	autoCompact(h, WINDOW - trigger); // the count equals the trigger
	const results = await runCompacting(h, Array.from({ length: 8 }, () => probe(500)));
	expect(h.session.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(true);
	// A Cell ended with the estimate at or past the threshold, and still got no line.
	expect(Math.max(...results.map(probed))).toBeGreaterThanOrEqual(trigger);
	for (const result of results) expect(meters(resultText(result))).toHaveLength(0);
	await h.dispose();

	// Without compaction the window is the limit.
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ noticeThreshold: WINDOW }) });
	const uncompacted = await runCompacting(h, Array.from({ length: 4 }, () => probe(1500)));
	expect(Math.max(...uncompacted.map(probed))).toBeGreaterThanOrEqual(WINDOW);
	for (const result of uncompacted) expect(meters(resultText(result))).toHaveLength(0);
});

test("\"auto\" stops after a compaction brings a known estimate below the threshold", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ noticeThreshold: 3000 }) });
	autoCompact(h, 1000); // trigger 4000
	const results = await runCompacting(h, [bulky(900), bulky(900), bulky(1200), probe(), probe()]);
	expect(h.session.sessionManager.getBranch().some((e) => e.type === "compaction")).toBe(true);
	expect(results.map((r) => meters(resultText(r)).length)).toEqual([0, 0, 1, 0, 0]);
	// After the compaction the estimate is known, and below the threshold.
	for (const result of results.slice(3)) expect(probed(result)).toBeLessThan(3000);
});

test("with collapse off, \"auto\" adds the meter to untagged results once the estimate reaches the threshold", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: config({ collapse: false }) });
	const { requests } = await runTurns(h, ["print('a')", bulky(800), bulky(800), bulky(800), "print('e')"]);
	const last = carried(requests.at(-1)!);
	expect(last.map((text) => meters(text).length)).toEqual([0, 0, 0, 0, 1]);
	expect(last[0]).toBe("a");
	expect(last[4]).toMatch(/^e\n\[context ~\d+\/5000 tokens, notice at 3750; latest available estimate, not counting this result\]$/);
});

test("\"auto\" shows no meter while the estimate is unknown", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, extensions: [withoutUsage], setup: config({ noticeThreshold: 1 }) });
	const [before] = await h.runCells("print('x' * 800)");
	expect(meters(resultText(before!))).toHaveLength(1);
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("S".repeat(8000)), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	const [after] = await h.runCells("print('after')");
	expect(resultText(after!)).toMatch(/^<cell id="c\d+"\/>\nafter$/);
});

test("an invalid meter value is a config warning and falls back to \"auto\"", async () => {
	const reported: string[] = [];
	h = await createHarness({
		fauxModels: SMALL_WINDOW,
		ui: { notify: (message) => reported.push(message) },
		setup: (dirs) => writeConfigs(dirs, { contextManagement: { enabled: true, meter: true } }, { contextManagement: { meter: "always" } }),
	});
	const loaded = loadConfig(h.cwd, h.agentDir);
	expect(loaded.errors).toEqual([]);
	expect(loaded.warnings).toEqual([expect.stringContaining('"contextManagement.meter" must be')]);
	expect(loaded.config.contextManagement.meter).toBe("auto");
	expect(reported).toEqual([expect.stringContaining('"contextManagement.meter" must be')]);
	const [result] = await h.runCells("print('a')");
	expect(resultText(result!)).toBe('<cell id="c1"/>\na');
});
