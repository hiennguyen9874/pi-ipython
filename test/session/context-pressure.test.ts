import { type Context, type FauxResponseStep, fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { Type } from "typebox";
import { afterEach, expect, test } from "vitest";
import { loadConfig } from "../../src/config.ts";
import { CONTEXT_COLLAPSE_HINT_LINE, CONTEXT_HINT_LINE } from "../../src/prompt/system-prompt.ts";
import { CONTEXT_PRESSURE_TYPE } from "../../src/session/context-pressure.ts";
import { autoCompact, bulky, createHarness, type Harness, resultText, withoutUsage, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

// The system prompt and tools put the first request at about 1,300 tokens.
const WINDOW = 5000;
const SMALL_WINDOW = [{ id: "faux-1", contextWindow: WINDOW }];

/** The Collapse how-to's cache-cost sentence, which lives only in the Context-pressure notice. */
const CACHE_COST = "Each Collapse makes the provider re-read everything after the span's start without its cache, so collapse rarely";

const enabled = (contextManagement: Record<string, unknown> = {}) => (dirs: { cwd: string; agentDir: string }) =>
	writeConfigs(dirs, { contextManagement: { enabled: true, ...contextManagement } });

/** A Cell's output without the Cell tag it starts with while Collapse is on, or the per-Cell meter line it may end with. */
const untagged = (result: ToolResultMessage) => resultText(result).replace(/^<cell id="c\d+"\/>\n/, "").replace(/\n\[context ~[^\]\n]*\]$/, "");

interface Request {
	system: string;
	description: string;
	/** The messages as sent: providers do not receive timestamps. */
	messages: string;
	/** Compaction entries on the branch when the request went out. */
	compactions: number;
}

/**
 * Scripted model: the next Cell for each request that carries the `ipython` tool, then "done". Summary requests
 * (no tools) get a summary; they are not recorded.
 */
function play(harness: Harness, codes: string[], summary = "Summary.") {
	const requests: Request[] = [];
	const remaining = [...codes];
	const step: FauxResponseStep = (context: Context) => {
		const tool = getCurrentTools(context.messages).find((t) => t.name === "ipython");
		if (!tool) return fauxAssistantMessage(summary);
		requests.push({
			system: getSystemMessageText(context.messages.find((m) => m.role === "system")!).replaceAll(harness.cwd, "<cwd>"),
			description: tool.description,
			messages: JSON.stringify(context.messages.filter((m) => m.role !== "system"), (key, value) =>
				["timestamp", "durationMs", "api"].includes(key) ? undefined : value).replace(/tool:\d+:\w+/g, "tool"),
			compactions: compactions(harness).length,
		});
		const code = remaining.shift();
		return code === undefined
			? fauxAssistantMessage("done")
			: fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
	};
	harness.setResponses(Array.from({ length: 80 }, () => step));
	return requests;
}

/** What a request carried, compact enough to compare and report. */
const digest = (requests: Request[]) => requests.map((r) => createHash("sha1").update(JSON.stringify(r)).digest("hex"));

const notices = (harness: Harness): SessionEntry[] =>
	harness.session.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === CONTEXT_PRESSURE_TYPE);
const compactions = (harness: Harness) => harness.session.sessionManager.getBranch().filter((e) => e.type === "compaction");
const NOTICE = "<context-pressure>";

/** Each notice reached the provider before pi compacted the context it was appended to. */
function expectDeliveredBeforeCompaction(harness: Harness, requests: Request[]): void {
	const branch = harness.session.sessionManager.getBranch();
	for (const notice of notices(harness)) {
		const before = branch.slice(0, branch.indexOf(notice)).filter((e) => e.type === "compaction").length;
		const text = JSON.stringify((notice as { content: string }).content).slice(1, -1);
		expect(requests.some((r) => r.compactions === before && r.messages.includes(text))).toBe(true);
	}
}

test("with the feature off, requests are unchanged and harness.context raises a feature-off error", async () => {
	const session = ["a = 1", bulky(900), bulky(900), bulky(900)];
	h = await createHarness({ fauxModels: SMALL_WINDOW });
	const baseline = play(h, session);
	await h.session.prompt("go");
	await h.dispose();

	// Explicitly off, with a threshold that would fire at once if the feature were on.
	h = await createHarness({
		fauxModels: SMALL_WINDOW,
		setup: (dirs) => writeConfigs(dirs, { contextManagement: { enabled: false, noticeThreshold: 1 } }),
	});
	const off = play(h, session);
	await h.session.prompt("go");
	expect(digest(off)).toEqual(digest(baseline));
	expect(JSON.stringify(off)).not.toContain(NOTICE);
	expect(JSON.stringify(off)).not.toContain("harness.context");
	expect(notices(h)).toEqual([]);

	const [result] = await h.runCells("try:\n    await harness.context.usage()\nexcept harness.ContextError as e:\n    print(type(e).__name__, e)");
	expect(resultText(result!)).toContain("ContextError");
	expect(resultText(result!)).toContain("turned off");
});

test("usage() returns the estimate, the window, pi's compaction trigger and the notice threshold", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	const usage = "import json; print(json.dumps(await harness.context.usage()))";
	// The harness disables compaction: no trigger.
	const [first] = await h.runCells(usage);
	expect(JSON.parse(untagged(first!))).toEqual({
		tokens: expect.any(Number),
		context_window: WINDOW,
		compaction_trigger: null,
		notice_threshold: 2000,
	});
	expect(JSON.parse(untagged(first!)).tokens).toBeGreaterThan(0);

	autoCompact(h, 500);
	const [second] = await h.runCells(usage);
	expect(JSON.parse(untagged(second!)).compaction_trigger).toBe(WINDOW - 500);
	autoCompact(h, 500, { modelOverrides: { "faux/faux-1": { reserveTokens: 1000 } } });
	const [third] = await h.runCells(usage);
	expect(JSON.parse(untagged(third!)).compaction_trigger).toBe(WINDOW - 1000);
});

test("usage() reports unknown tokens right after compaction", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, extensions: [withoutUsage], setup: enabled() });
	await h.runCells(bulky(200));
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("Summary."), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	const [result] = await h.runCells("print((await harness.context.usage())['tokens'])");
	expect(untagged(result!)).toBe("None");
});

test("in a growing session the notice reaches the provider once, before auto-compaction", async () => {
	// Above the roughly 2,460 tokens left after compaction, notices included, so the re-armed notice stays quiet.
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2650 }) });
	autoCompact(h, 500); // trigger 4500
	const requests = play(h, [...Array.from({ length: 6 }, () => bulky(500)), "a = 1", "b = 2"]);
	await h.session.prompt("go");

	const branch = h.session.sessionManager.getBranch();
	const notice = notices(h);
	expect(notice).toHaveLength(1);
	expect(compactions(h)).toHaveLength(1);
	expect(branch.indexOf(notice[0]!)).toBeLessThan(branch.indexOf(compactions(h)[0]!));
	expectDeliveredBeforeCompaction(h, requests);
	const first = requests.findIndex((r) => r.messages.includes(NOTICE));
	expect(first).toBeGreaterThan(0);
	// Keep data in Python state and print less: what the notice tells the model.
	const text = (notice[0] as { content: string }).content;
	expect(text).toContain("keep new results in Python state and print less");
	// Collapse is on by default: the notice carries its how-to.
	expect(text).toContain("`await harness.context.collapse(start_tag, end_tag, summary)`");
	// With the cost of a Collapse and the least it must save, so small ones are not worth staging.
	expect(text).toContain(CACHE_COST);
	expect(text).toContain("It must save at least 4,000 tokens, or 5% of the context when that is more.");
	// When not to collapse, and that the estimate leaves out what the running Cell prints.
	expect(text).toContain("Otherwise, continue without collapsing.");
	expect(text).toContain("`await harness.context.usage()` does not count the running Cell's output");
	expect(text).toContain("You may get no further notice before compaction.");
	// Before the notice, nothing had crossed the threshold: it names the estimate that did.
	expect(requests[first - 1]!.messages).not.toContain(NOTICE);
});

test("by default the notice fires at 0.75 of the compaction trigger on a small window, where 100,000 never fires", async () => {
	const small = [{ id: "faux-1", contextWindow: 32_000 }];
	const session = Array.from({ length: 10 }, () => bulky(2500));
	h = await createHarness({ fauxModels: small, setup: enabled() });
	autoCompact(h, 2000); // trigger 30,000: the notice fires at 22,500
	const requests = play(h, session);
	await h.session.prompt("go");
	expect(notices(h)).toHaveLength(1);
	const content = (notices(h)[0] as { content: string }).content;
	expect(content).toContain("notice threshold 22500,");
	// It fires on the first turn at or past the threshold: one bulky Cell (about 2,500 tokens) past it at most.
	const tokens = Number(/about (\d+) tokens/.exec(content)![1]);
	expect(tokens).toBeGreaterThanOrEqual(22_500);
	expect(tokens).toBeLessThan(22_500 + 3000);
	expectDeliveredBeforeCompaction(h, requests);
	const [result] = await h.runCells("print((await harness.context.usage())['notice_threshold'])");
	expect(untagged(result!)).toBe("22500");
	await h.dispose();

	// The old absolute default is above the trigger on this window.
	h = await createHarness({ fauxModels: small, setup: enabled({ noticeThreshold: 100_000 }) });
	autoCompact(h, 2000);
	play(h, session);
	await h.session.prompt("go");
	expect(notices(h)).toEqual([]);
});

test("a fractional threshold follows the compaction trigger, per-model reserveTokens included, or the window without compaction", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 0.5 }) });
	const threshold = async () => {
		const [result] = await h!.runCells("print((await harness.context.usage())['notice_threshold'])");
		return untagged(result!);
	};
	// The harness disables compaction: a fraction of the window.
	expect(await threshold()).toBe(String(WINDOW / 2));
	autoCompact(h, 1000);
	expect(await threshold()).toBe(String((WINDOW - 1000) / 2));
	autoCompact(h, 1000, { modelOverrides: { "faux/faux-1": { reserveTokens: 2000 } } });
	expect(await threshold()).toBe(String((WINDOW - 2000) / 2));
});

test("with compaction disabled a fractional threshold fires at that fraction of the window", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 0.4 }) });
	play(h, [bulky(500), bulky(500), bulky(500), bulky(500)]);
	await h.session.prompt("go");
	expect(notices(h)).toHaveLength(1);
	expect((notices(h)[0] as { content: string }).content).toContain(`notice threshold ${WINDOW * 0.4},`);
});

test("the notice does not fire when the count is at or above pi's compaction trigger", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 4500 }) });
	autoCompact(h, 500); // trigger 4500: the count equals it
	play(h, Array.from({ length: 8 }, () => bulky(500)));
	await h.session.prompt("go");
	expect(notices(h)).toEqual([]);
	expect(compactions(h).length).toBeGreaterThan(0);
});

test("a notice that would itself push the context past the compaction trigger is held back", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	// The second turn-end estimate is over the count and under the trigger, 2,710, but not by the notice's own
	// size. The trigger sits mid-band (about 2,680 to 2,740 passes) so small prompt changes do not move the test.
	autoCompact(h, WINDOW - 2710);
	const requests = play(h, Array.from({ length: 5 }, () => bulky(500)));
	await h.session.prompt("go");
	expect(compactions(h).length).toBeGreaterThan(0);
	const branch = h.session.sessionManager.getBranch();
	const firstCompaction = branch.indexOf(compactions(h)[0]!);
	expect(notices(h).every((n) => branch.indexOf(n) > firstCompaction)).toBe(true);
	expectDeliveredBeforeCompaction(h, requests);
});

test("a per-model reserveTokens override that lowers the trigger silences the notice", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2700 }) });
	// The ordinary trigger, 4500, would leave room for the notice; this model's trigger is 2500, and the
	// estimates are about 2,460 and then 2,980 tokens.
	autoCompact(h, 500, { modelOverrides: { "faux/faux-1": { reserveTokens: WINDOW - 2500 } } });
	play(h, Array.from({ length: 5 }, () => bulky(500)));
	await h.session.prompt("go");
	expect(notices(h)).toEqual([]);
	expect(compactions(h).length).toBeGreaterThan(0);
});

test("with compaction disabled the notice only needs the count below the context window", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	play(h, [bulky(500), bulky(500), bulky(500), bulky(500)]);
	await h.session.prompt("go");
	expect(notices(h)).toHaveLength(1);

	await h.dispose();
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: WINDOW }) });
	play(h, [bulky(1500), bulky(1500), bulky(1500)]);
	await h.session.prompt("go");
	expect(notices(h)).toEqual([]);

	// Without a trigger, a Cell that jumps past the window still gets the notice.
	await h.dispose();
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	play(h, ["a = 1", bulky(5000)]);
	await h.session.prompt("go");
	expect(notices(h)).toHaveLength(1);
});

test("a Cell that jumps past both the notice count and the compaction trigger is compacted before the model sees a notice", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	autoCompact(h, 500);
	const requests = play(h, ["a = 1", bulky(4000), "b = 2"]);
	await h.session.prompt("go");
	// pi keeps the last big result, so it may compact once more; none of the requests carries a notice.
	expect(compactions(h).length).toBeGreaterThan(0);
	expect(requests.some((r) => r.messages.includes(NOTICE))).toBe(false);
	expect(notices(h)).toEqual([]);
});

test("the notice fires again after a compaction even when the first known estimate is already above the count", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 1800 }) });
	const requests = play(h, [bulky(300), bulky(300), bulky(100), bulky(100)]);
	await h.session.prompt("go");
	// One notice, and not a second while the estimate stays above the count.
	expect(notices(h)).toHaveLength(1);

	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("S".repeat(4000)), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	// The summary alone is above the count.
	const after = play(h, ["c = 1", "d = 2"]);
	await h.session.prompt("again");
	expect(notices(h).length).toBe(2);
	// Without auto-compaction the notice does not speak of it.
	const { content } = notices(h)[0] as { content: string };
	expect(content).toContain("You may get no further notice.");
	expect(content).not.toMatch(/compact/i);
	expect(after.filter((r) => r.messages.includes(NOTICE)).length).toBeGreaterThan(0);
	expect(requests.length).toBeGreaterThan(0);
});

test("the notice fires again after a known estimate below the count, and not twice without one", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	play(h, [bulky(300), bulky(300), bulky(300), bulky(300), bulky(300)]);
	await h.session.prompt("first");
	expect(notices(h)).toHaveLength(1);

	// Back to before the first prompt: the next estimates are small and known.
	const start = h.session.sessionManager.getEntries().find((e) => e.type === "message" && e.message.role === "user")!;
	await h.session.navigateTree(start.id);
	play(h, ["a = 1"]);
	await h.session.prompt("second");
	expect(notices(h)).toEqual([]);
	play(h, [bulky(300), bulky(300), bulky(300), bulky(300)]);
	await h.session.prompt("third");
	expect(notices(h)).toHaveLength(1);
});

test("a known estimate below the count seen by usage() re-arms the notice", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	play(h, [bulky(300), bulky(300), bulky(300), bulky(300), bulky(300)]);
	await h.session.prompt("first");
	expect(notices(h)).toHaveLength(1);

	// Back to the start, then one Cell that reads a small estimate and jumps past the count before its turn ends.
	const start = h.session.sessionManager.getEntries().find((e) => e.type === "message" && e.message.role === "user")!;
	await h.session.navigateTree(start.id);
	play(h, [`assert (await harness.context.usage())["tokens"] < 2000\n${bulky(1500)}`]);
	await h.session.prompt("second");
	expect(notices(h)).toHaveLength(1);
});

// Drafts a compaction at the turn boundary once `armed` is set: pi appends it without emitting `session_compact`.
let draftCompaction = false;
const boundaryCompactor: ExtensionFactory = (pi) => {
	pi.on("turn_end", (event) => {
		if (!draftCompaction) return;
		draftCompaction = false;
		return { entries: [...event.entries, { type: "compaction", summary: "S".repeat(9000), firstKeptEntryId: null }] };
	});
};

test("a compaction another extension drafts at a turn boundary re-arms the notice", async () => {
	draftCompaction = false;
	h = await createHarness({ fauxModels: SMALL_WINDOW, extensions: [boundaryCompactor], setup: enabled({ noticeThreshold: 1800 }) });
	play(h, [bulky(300), bulky(300), bulky(100), bulky(100)]);
	await h.session.prompt("go");
	expect(notices(h)).toHaveLength(1);

	draftCompaction = true;
	// The summary alone keeps the estimate above the count.
	play(h, ["a = 1", "b = 2", "c = 3"]);
	await h.session.prompt("again");
	expect(compactions(h)).toHaveLength(1);
	expect(notices(h)).toHaveLength(2);
});

test("the notice is skipped while the estimate is unknown", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, extensions: [withoutUsage], setup: enabled({ noticeThreshold: 200 }) });
	play(h, [bulky(300)]);
	await h.session.prompt("go");
	expect(notices(h)).toHaveLength(1);
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("S".repeat(4000)), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	// Assistant usage is zeroed, so the estimate stays unknown after the compaction: nothing fires.
	play(h, ["a = 1", "b = 2"]);
	await h.session.prompt("again");
	expect(notices(h)).toHaveLength(1);
});

test("the tool description gets one hint line only when the feature is on, and it stays fixed for the run", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ noticeThreshold: 2000 }) });
	const on = play(h, ["a = 1", bulky(400), bulky(400), bulky(400)]);
	await h.session.prompt("go");
	expect(new Set(on.map((r) => r.description)).size).toBe(1);
	expect(new Set(on.map((r) => r.system)).size).toBe(1);
	expect(on[0]!.description.split(CONTEXT_COLLAPSE_HINT_LINE)).toHaveLength(2);
	expect(on[0]!.description.split("harness.context")).toHaveLength(5); // the hint line names it four times
	// The how-to for Collapse lives in the Context-pressure notice, not in the prompt.
	expect(on[0]!.system).not.toMatch(/collapse/i);
	expect(on[0]!.description).not.toContain(CACHE_COST);
	expect(on[0]!.description).toContain("help(harness.context)");
	expect(on[0]!.description).not.toContain("collapse(start_tag");
	expect(on[0]!.system).not.toContain("harness.context");
	await h.dispose();

	h = await createHarness({ fauxModels: SMALL_WINDOW });
	const off = play(h, ["a = 1"]);
	await h.session.prompt("go");
	expect(off[0]!.description).not.toContain("harness.context");
	expect(off[0]!.system).toBe(on[0]!.system);
});

test("with a Harness tool callable, the hint line is part of the harness API section", async () => {
	const codemodeTool: ExtensionFactory = (pi) => pi.registerTool({
		name: "late",
		label: "late",
		description: "A Harness tool.",
		exposure: "codemode",
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: {} }),
	});
	h = await createHarness({ extensions: [codemodeTool], setup: enabled() });
	const requests = play(h, ["a = 1"]);
	await h.session.prompt("go");
	const { description } = requests[0]!;
	const start = description.indexOf("- `harness`:");
	expect(start).toBeGreaterThan(0);
	const end = description.indexOf("\n\n", start);
	expect(description.slice(start, end < 0 ? undefined : end)).toContain(CONTEXT_COLLAPSE_HINT_LINE);
	expect(description.split(CONTEXT_COLLAPSE_HINT_LINE)).toHaveLength(2);
});

test("with collapse off, the hint line names only usage() and the notice runs alone, without mentioning Collapse", async () => {
	h = await createHarness({ fauxModels: SMALL_WINDOW, setup: enabled({ collapse: false, noticeThreshold: 2000 }) });
	const requests = play(h, [bulky(500), bulky(500), bulky(500), bulky(500)]);
	await h.session.prompt("go");
	expect(requests[0]!.description.split(CONTEXT_HINT_LINE)).toHaveLength(2);
	expect(requests[0]!.description).not.toContain("original(");
	expect(requests[0]!.description).not.toMatch(/collapse/i);
	const notice = notices(h);
	expect(notice).toHaveLength(1);
	expect((notice[0] as { content: string }).content).not.toMatch(/collapse|original\(|\bc\d/i);
	expect((notice[0] as { content: string }).content).not.toContain(CACHE_COST);
	expect(requests.some((r) => r.messages.includes(NOTICE))).toBe(true);
});

test("contextManagement merges global then project, validates values, and ignores list without collapse", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs,
			{ contextManagement: { enabled: true, noticeThreshold: 5000, meter: true } },
			{ contextManagement: { noticeThreshold: 7000, collapse: false, list: true } }),
	});
	const loaded = loadConfig(h.cwd, h.agentDir);
	expect(loaded.config.contextManagement).toEqual({ enabled: true, noticeThreshold: 7000, collapse: false, list: false, meter: true });
	expect(loaded.errors).toEqual([]);
	expect(loaded.warnings).toEqual(['"contextManagement.list" is ignored because contextManagement.collapse is off']);

	await h.dispose();
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { contextManagement: { enabled: "yes", noticeThreshold: 0, bogus: 1 } }) });
	const bad = loadConfig(h.cwd, h.agentDir);
	expect(bad.errors).toHaveLength(2);
	expect(bad.warnings).toEqual([expect.stringContaining('"contextManagement.noticeThreshold" must be')]);
	expect(bad.config.contextManagement).toEqual({ enabled: false, noticeThreshold: 0.75, collapse: true, list: false, meter: "auto" });
});

test("noticeThreshold takes a fraction or a positive integer; anything else is a config warning and the default 0.75 applies", async () => {
	// The harness disables compaction, so a fraction applies to the window.
	const cases: [global: unknown, project: unknown, threshold: number, warned: boolean][] = [
		[0.5, undefined, WINDOW / 2, false],
		[1, undefined, 1, false],
		[2000, undefined, 2000, false],
		...[-0.5, -100, 1.5, "0.5", null].map((invalid): [unknown, unknown, number, boolean] => [invalid, undefined, WINDOW * 0.75, true]),
		// An invalid project value falls back to the default, not to the global value.
		[2000, 0, WINDOW * 0.75, true],
	];
	for (const [global, project, threshold, warned] of cases) {
		const reported: { message: string; type?: string }[] = [];
		h = await createHarness({
			fauxModels: SMALL_WINDOW,
			ui: { notify: (message, type) => reported.push({ message, type }) },
			setup: (dirs) => writeConfigs(dirs,
				{ contextManagement: { enabled: true, noticeThreshold: global } },
				...(project === undefined ? [] : [{ contextManagement: { noticeThreshold: project } }])),
		});
		const [result] = await h.runCells("print((await harness.context.usage())['notice_threshold'])");
		expect(untagged(result!)).toBe(String(threshold));
		expect(reported).toEqual(warned
			? [{ message: expect.stringMatching(/"contextManagement\.noticeThreshold" must be .*; using the default$/), type: "warning" }]
			: []);
		await h.dispose();
		h = undefined;
	}
});
