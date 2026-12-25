import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type Context,
	fauxAssistantMessage,
	fauxToolCall,
	type Message,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { FileEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import { COLLAPSE_COMMIT_TYPE } from "../../src/session/originals.ts";
import { createHarness, type Harness, type HarnessOptions, originalText, resultText, runTurns, withoutUsage, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (contextManagement: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement: { enabled: true, ...contextManagement }, ...extra });

const harness = (options: HarnessOptions = {}) => createHarness({ setup: config(), ...options });

/** A Cell's output without its Cell tag line. */
const untagged = (result: ToolResultMessage) => resultText(result).replace(/^<cell id="c\d+"\/>\n?/, "");

/** A Cell's output without its Cell tag line or the receipt's saving. */
const withoutSaving = (result: ToolResultMessage) => untagged(result).replace(/, saving about [\d,]+ tokens\./, ".");

/** A Cell that prints 20,000 characters (about 5,000 tokens), so collapsing its turn saves more than the 4,000-token minimum. */
const bulky = (label: string) => `print(${JSON.stringify(label)} * 20000)`;

/** Code that stages a Collapse and prints its receipt, or the ContextError it raises. */
const tryCollapse = (start: string, end: string, summary = "Printed the bulky lines; nothing else matters.") =>
	`try:\n    print(await harness.context.collapse(${start}, ${end}, ${JSON.stringify(summary)}))\nexcept harness.ContextError as e:\n    print("ContextError:", e)`;

const entries = (harness: Harness): SessionEntry[] => harness.session.sessionManager.getEntries();

interface Run {
	/** The ipython results of the run, in order. */
	results: ToolResultMessage[];
	/** The messages of the provider request after the last turn. */
	next: Message[];
	/** The messages of every provider request of the prompt, in order; the last is `next`. */
	requests: Message[][];
}

/**
 * One prompt in which the model takes one turn per item: a Cell, or several Cells called at once. The request after
 * the last turn is captured.
 */
async function run(harness: Harness, ...turns: (string | string[])[]): Promise<Run> {
	const { results, requests } = await runTurns(harness, turns);
	const messages = requests.map((context) => context.messages);
	return { results, next: messages.at(-1)!, requests: messages };
}

const edits = (harness: Harness) => entries(harness).filter((e) => e.type === "context_edit");
const commits = (harness: Harness) => entries(harness).filter((e) => e.type === "custom" && e.customType === COLLAPSE_COMMIT_TYPE);

/** The Cell tags of the ipython results a request carries, in order. */
const visibleTags = (messages: Message[]) => messages.flatMap((m) =>
	m.role === "toolResult" ? [Number(/^<cell id="c(\d+)"\/>/.exec(resultText(m))?.[1])] : []);

/** The text of the assistant messages that are Collapse headers. */
const headers = (messages: Message[]) => messages.flatMap((m) =>
	m.role === "assistant" && m.content[0]?.type === "text" && m.content[0].text.startsWith("<collapsed ") ? [m.content[0].text] : []);

/** Every tool result answers a call of the assistant message before it, and every call has its result. */
function expectValidPairing(messages: Message[]): void {
	let open = new Set<string>();
	for (const m of messages) {
		if (m.role === "toolResult") {
			expect(open.has(m.toolCallId)).toBe(true);
			open.delete(m.toolCallId);
			continue;
		}
		expect(open.size).toBe(0);
		open = m.role === "assistant" ? new Set(m.content.flatMap((b) => b.type === "toolCall" ? [b.id] : [])) : new Set();
	}
	expect(open.size).toBe(0);
}

test("after a Collapse the next request carries header plus summary in place of the span, with valid pairing", async () => {
	h = await harness();
	const summary = "Printed x and y lines; a = 1.";
	const { results, next } = await run(h, `a = 1\n${bulky("x")}`, bulky("y"), "b = 2\nprint('kept')", tryCollapse('"c1"', '"c2"', summary));
	// The receipt reports the saving: two Cells of about 5,000 tokens each, less header plus summary.
	const receipt = /^Collapse of c1-c2 staged, saving about ([\d,]+) tokens\. It applies from the next request; your current context is unchanged\.$/
		.exec(untagged(results[3]!));
	expect(Number(receipt?.[1]!.replace(/,/g, ""))).toBeGreaterThan(9_900);
	expect(Number(receipt?.[1]!.replace(/,/g, ""))).toBeLessThan(10_100);

	// The request right after the collapsing Cell: c1 and c2 are gone, the header stands where they were.
	const text = JSON.stringify(next);
	expect(text).not.toContain("x".repeat(100));
	expect(text).not.toContain("y".repeat(100));
	expect(visibleTags(next)).toEqual([3, 4]);
	const [header] = headers(next);
	expect(header).toBe(
		"<collapsed cells=\"c1-c2\">\nYou collapsed Cells c1-c2 into the summary below. Their originals stay in the session: `await harness.context.original(\"c1\")` returns one.\n\n" +
		`${summary}\n</collapsed>`,
	);
	// The header replaced the first assistant entry, so its tool call is gone with the replaced content.
	const headerMessage = next.find((m) => m.role === "assistant" && m.content[0]?.type === "text" && m.content[0].text === header)!;
	expect(headerMessage.role === "assistant" && headerMessage.content).toEqual([{ type: "text", text: header }]);
	expect(next.findIndex((m) => m === headerMessage)).toBe(next.findIndex((m) => m.role === "user") + 1); // right after the prompt
	expectValidPairing(next);
	expect(untagged(next.filter((m): m is ToolResultMessage => m.role === "toolResult")[0]!)).toBe("kept");

	// Committed as edits: one header replacement and an omission for each other entry, plus the commit marker.
	expect(edits(h).map((e) => e.type === "context_edit" && e.replacement === null)).toEqual([false, true, true, true]);
	expect(commits(h)).toHaveLength(1);

	// Raw entries keep the originals, and Python state is untouched.
	const raw = JSON.stringify(entries(h).filter((e) => e.type === "message"));
	expect(raw).toContain("x".repeat(2000));
	expect(raw).toContain("y".repeat(2000));
	const after = await run(h, "print(a, b)");
	expect(untagged(after.results[0]!)).toBe("1 2");
	expect(headers(after.next)).toEqual([header]);
	expectValidPairing(after.next);
	const [original] = (await run(h, "print(await harness.context.original('c2'))")).results;
	expect(untagged(original!)).toContain("y".repeat(2000));
});

test("ends inside a multi-Cell turn widen to the whole turn, and ends inside an earlier Collapse widen to that span", async () => {
	h = await harness();
	const first = await run(h, [bulky("a"), bulky("b")], [bulky("c"), bulky("d")], tryCollapse('"c2"', '"c3"'));
	expect(withoutSaving(first.results[4]!)).toBe(
		"Collapse of c1-c4 staged. It applies from the next request; your current context is unchanged. Widened: " +
		"the start c2 is inside a turn with Cells c1-c2, so the whole turn is included; " +
		"the end c3 is inside a turn with Cells c3-c4, so the whole turn is included.",
	);
	expect(visibleTags(first.next)).toEqual([5]);
	expect(headers(first.next)).toHaveLength(1);
	expectValidPairing(first.next);
	await h.dispose();

	// In one prompt: collapse c1-c4 (Cell c5), run c6 and c7, then collapse from inside the first span.
	h = await harness();
	const second = await run(h, [bulky("a"), bulky("b")], [bulky("c"), bulky("d")], tryCollapse('"c1"', '"c4"'),
		bulky("e"), bulky("f"), tryCollapse('"c3"', '"c7"'));
	expect(untagged(second.results[7]!)).toMatch(
		/^Collapse of c1-c7 staged, saving about [\d,]+ tokens\. .* Widened: the start c3 is inside the earlier Collapsed span c1-c4, so the whole span is included\.$/,
	);
	// One header covers both spans: flattened.
	expect(headers(second.next)).toHaveLength(1);
	expect(headers(second.next)[0]).toMatch(/^<collapsed cells="c1-c7">\n/);
	expect(visibleTags(second.next)).toEqual([8]);
	expectValidPairing(second.next);
	expect(commits(h)).toHaveLength(2);
});

/** Run `code` that tries a Collapse; assert it raised with `message` and appended no edit. */
async function expectRejected(harness: Harness, code: string, message: string | RegExp): Promise<void> {
	const before = edits(harness).length;
	const { results, next } = await run(harness, code);
	const text = untagged(results.at(-1)!);
	expect(text.startsWith("ContextError: ")).toBe(true);
	if (typeof message === "string") expect(text).toContain(message);
	else expect(text).toMatch(message);
	expect(edits(harness).length).toBe(before);
	expect(headers(next)).toEqual([]);
}

test("invalid inputs raise in the Cell and append no edit", async () => {
	h = await harness();
	await run(h, bulky("x"), bulky("y"), "1");
	await expectRejected(h, tryCollapse('"c9"', '"c2"'), "Unknown Cell tag c9: no Cell on the current branch has it");
	await expectRejected(h, tryCollapse('"c2"', '"c1"'), "The start tag c2 comes after the end tag c1");
	await expectRejected(h, tryCollapse('"c1"', '"c2"', ""), "The summary is empty");
	// c3 printed only "1": header plus summary are not clearly shorter than that span.
	await expectRejected(h, tryCollapse('"c3"', '"c3"', "One Cell that printed 1."), /must be at most half of the span c3 as currently visible/);
	await expectRejected(h, tryCollapse('"x1"', '"c2"'), 'Invalid Cell tag "x1"');
	await expectRejected(h, "try:\n    await harness.context.collapse('c1', 'c2', 42)\nexcept harness.ContextError as e:\n    print('ContextError:', e)", "The summary must be a str");
	expect(commits(h)).toEqual([]);
});

test("a summary has no character limit of its own: only the half-size and saving rules bound it", async () => {
	h = await harness();
	const { results, next } = await run(h, bulky("x"), bulky("y"), tryCollapse('"c1"', '"c2"', "s".repeat(10_000)));
	expect(untagged(results[2]!)).toMatch(/^Collapse of c1-c2 staged/);
	expect(headers(next)[0]).toContain("s".repeat(10_000));
});

/** A first prompt of about `tokens` tokens of user text, so pi's context estimate starts that large. */
async function bigPrompt(harness: Harness, tokens: number): Promise<void> {
	harness.setResponses([fauxAssistantMessage("ok")]);
	await harness.session.prompt("p".repeat(tokens * 4));
}

/** The saving and minimum a too-small Collapse names. */
const SAVING_ERROR = /^ContextError: The Collapse of (c[\d-]+) would save about ([\d,]+) tokens; a Collapse must save at least ([\d,]+)(.*): collapse a longer span$/;

test("a span that saves fewer than 4,000 tokens is rejected in the Cell, naming the saving and the minimum", async () => {
	h = await harness();
	// About 2,000 and 3,000 tokens: well under half of each span either way, so only the saving fails.
	await run(h, 'print("s" * 8000)', 'print("t" * 12000)');
	await expectRejected(h, tryCollapse('"c1"', '"c1"'), SAVING_ERROR);
	const [, tags, saving, minimum, share] = SAVING_ERROR.exec(untagged((await run(h, tryCollapse('"c2"', '"c2"'))).results[0]!))!;
	expect([tags, minimum, share]).toEqual(["c2", "4,000", ""]);
	expect(Number(saving!.replace(/,/g, ""))).toBeGreaterThan(2_900);
	expect(Number(saving!.replace(/,/g, ""))).toBeLessThan(3_000);
	// Together they save over 4,000.
	const { results, next } = await run(h, tryCollapse('"c1"', '"c2"'));
	expect(untagged(results[0]!)).toMatch(/^Collapse of c1-c2 staged, saving about [\d,]+ tokens\./);
	expect(headers(next)).toHaveLength(1);
});

test("with a large context, a span that saves less than 5% of pi's estimate is rejected even above 4,000 tokens", async () => {
	// Past the notice threshold: no per-Cell meter line after the results.
	h = await createHarness({ setup: config({ meter: false }) });
	await bigPrompt(h, 120_000);
	// c1 saves about 4,950 tokens, under 5% of about 121,000; c1-c2 saves about 9,900.
	await run(h, bulky("x"), bulky("y"));
	const before = edits(h).length;
	const { results } = await run(h, "print((await harness.context.usage())['tokens'])", tryCollapse('"c1"', '"c1"'));
	const tokens = Number(untagged(results[0]!));
	expect(tokens).toBeGreaterThan(120_000);
	const [, , saving, minimum, share] = SAVING_ERROR.exec(untagged(results[1]!))!;
	expect(Number(saving!.replace(/,/g, ""))).toBeGreaterThan(4_000);
	expect(Number(minimum!.replace(/,/g, ""))).toBeGreaterThan(6_000);
	expect(share).toMatch(/^ \(5% of the current context of about [\d,]+ tokens\)$/);
	expect(edits(h)).toHaveLength(before);
	const accepted = await run(h, tryCollapse('"c1"', '"c2"'));
	expect(untagged(accepted.results[0]!)).toMatch(/^Collapse of c1-c2 staged, saving about [\d,]+ tokens\./);
	expect(headers(accepted.next)).toHaveLength(1);
});

test("while pi's estimate is unknown, only the 4,000-token floor applies", async () => {
	h = await createHarness({ setup: config(), extensions: [withoutUsage] });
	await run(h, "a = 1");
	// A summary of about 120,000 tokens, and assistant usage zeroed: the estimate stays unknown after the compaction.
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("S".repeat(480_000)), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	const { results, next } = await run(h, bulky("x"), "print((await harness.context.usage())['tokens'])", tryCollapse('"c2"', '"c2"'));
	expect(untagged(results[1]!)).toBe("None");
	// About 4,950 tokens: over the floor, though under 5% of the context as it would be known.
	expect(untagged(results[2]!)).toMatch(/^Collapse of c2 staged, saving about 4,9\d\d tokens\./);
	expect(headers(next)).toHaveLength(1);
});

test("the minimum saving is checked again at turn_end, against the estimate as the turn ends", async () => {
	h = await harness();
	await bigPrompt(h, 85_000);
	await run(h, bulky("x"));
	// Staged at about 91,000 tokens (minimum about 4,600); the parallel Cells then add about 20,000 (minimum about 5,600).
	const { results, next } = await run(h, [tryCollapse('"c1"', '"c1"'), 'print("y" * 40000)', 'print("z" * 40000)']);
	expect(untagged(results[0]!)).toMatch(/^Collapse of c1 staged, saving about 4,9\d\d tokens\./);
	expect(commits(h)).toEqual([]);
	const failed = entries(h).filter((e) => e.type === "custom_message" && e.customType === "ipython_collapse_failed");
	expect(failed).toHaveLength(1);
	expect(failed[0]!.type === "custom_message" && failed[0]!.content).toMatch(
		/^<collapse-failed>\nYour Collapse of c1-c1 was not applied: The Collapse of c1 would save about 4,9\d\d tokens; a Collapse must save at least 5,\d{3} \(5% of the current context of about 1\d\d,\d{3} tokens\): collapse a longer span\. These Cells were left as they were/,
	);
	expect(headers(next)).toEqual([]);
});

test("the size check is against the span as currently visible, not its originals", async () => {
	h = await harness();
	// c1-c2 then show only a short header: collapsing them again with c3, with a long summary, would grow the context.
	// A summary that keeps header plus summary at three quarters of the visible span would shrink it, but not by half.
	const threeQuarters = [
		"import re",
		"try:",
		"    await harness.context.collapse('c1', 'c4', 'z' * 1500)",
		"except harness.ContextError as e:",
		"    print('ContextError:', e)",
		"    m = re.search(r'\\((\\d+) characters\\).*\\((\\d+) characters of text\\)', str(e))",
		"    header, span = int(m[1]) - 1500, int(m[2])",
		"size = span * 3 // 4",
		"try:",
		"    await harness.context.collapse('c1', 'c4', 'z' * (size - header))",
		"except harness.ContextError as e:",
		"    print(f'{size} of {span}:', e)",
	].join("\n");
	const { results, next } = await run(h, bulky("x"), bulky("y"), tryCollapse('"c1"', '"c2"', "short"), "1", threeQuarters);
	const [tooLong, notHalf] = untagged(results[4]!).split("\n");
	expect(tooLong).toMatch(/^ContextError: Header plus summary \(\d+ characters\) must be at most half of the span c1-c4 as currently visible/);
	const [, size, span] = /^(\d+) of (\d+): /.exec(notHalf!)!.map(Number);
	expect(size).toBeGreaterThan(span! / 2);
	expect(size).toBeLessThan(span!);
	expect(notHalf).toContain(`Header plus summary (${size} characters) must be at most half of the span c1-c4 as currently visible (${span} characters of text)`);
	expect(headers(next)).toEqual([expect.stringMatching(/^<collapsed cells="c1-c2">\n/)]);
});

test("spans holding a user message, another tool's call, or the current turn are rejected", async () => {
	h = await harness();
	await run(h, bulky("x"));
	await run(h, bulky("y"));
	await expectRejected(h, tryCollapse('"c1"', '"c2"'), "The span c1-c2 holds a user message after c1, which a Collapse may not summarize: collapse c1 and c2 separately instead, each with its own summary");

	// The model calls a tool that is not ipython; pi answers with an error result.
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code: bulky("z") }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("read", { path: "nowhere" }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("ipython", { code: bulky("w") }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("ipython", { code: tryCollapse('"c4"', '"c5"') }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	const last = entries(h).findLast((e) => e.type === "message" && e.message.role === "toolResult")!;
	expect(last.type === "message" && untagged(last.message as ToolResultMessage)).toBe(
		"ContextError: The span c4-c5 holds a call to another tool (read) after c4, which a Collapse may not summarize: collapse c4 and c5 separately instead, each with its own summary");

	// c8 is the first Cell of the turn that tries to collapse it.
	const { results } = await run(h, bulky("v"), ["print(8)", tryCollapse('"c7"', '"c8"')]);
	expect(untagged(results[2]!)).toBe("ContextError: The span c7-c8 reaches the current turn: collapse only turns that have finished");
	expect(edits(h)).toEqual([]);
});

/** A Cell that kills its Kernel shortly after returning. */
const DIE_SOON = "import os, threading\nthreading.Timer(0.2, lambda: os._exit(9)).start()\n" + bulky("d");

test("a span holding a State-loss notice inside a Cell result is rejected", async () => {
	h = await harness();
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code: DIE_SOON }), { stopReason: "toolUse" }),
		async () => {
			await sleep(1_000);
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "1" }), { stopReason: "toolUse" });
		},
		fauxAssistantMessage(fauxToolCall("ipython", { code: bulky("z") }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	await expectRejected(h, tryCollapse('"c1"', '"c3"'), "holds a State-loss notice (in c2)");
	await expectRejected(h, tryCollapse('"c2"', '"c2"'), "The start tag c2 is in a turn no Collapse may hold: a State-loss notice (in c2)");
});

test("a span holding a Python-state notice is rejected, and a compacted tag cannot end a Collapse", async () => {
	h = await harness();
	await run(h, bulky("x"));
	await run(h, bulky("y"));
	// Keep the second prompt's turns; the Python-state notice is appended after the compaction.
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 7000 } });
	h.setResponses([fauxAssistantMessage("Summary."), fauxAssistantMessage("Prefix.")]);
	await h.session.compact();
	const branch = h.session.sessionManager.getBranch();
	expect(branch.some((e) => e.type === "custom_message" && e.customType === "ipython_state")).toBe(true);
	await run(h, bulky("z"));
	await expectRejected(h, tryCollapse('"c2"', '"c3"'), "holds a Python-state notice");
	await expectRejected(h, tryCollapse('"c1"', '"c3"'), 'Cell c1 was already summarized by compaction, so it cannot start or end a Collapse; original("c1") still reads it');
});

const failures = (harness: Harness) => entries(harness).flatMap((e) =>
	e.type === "custom_message" && e.customType === "ipython_collapse_failed" ? [String(e.content)] : []);

const headerOf = (cells: string) => expect.stringMatching(new RegExp(`^<collapsed cells="${cells}">\\n`));

test.each([
	["one Cell", [`${tryCollapse('"c1"', '"c2"')}\n${tryCollapse('"c4"', '"c4"')}`]],
	["two Cells of one turn", [tryCollapse('"c1"', '"c2"'), tryCollapse('"c4"', '"c4"')]],
	["one Cell, the later span first", [`${tryCollapse('"c4"', '"c4"')}\n${tryCollapse('"c1"', '"c2"')}`]],
])("two disjoint spans staged from %s are both applied in the next request", async (_, staging) => {
	h = await harness();
	const { next } = await run(h, bulky("a"), bulky("b"), "print('kept')", bulky("d"), staging);
	expect(headers(next)).toEqual([headerOf("c1-c2"), headerOf("c4")]);
	expect(visibleTags(next)).toEqual([3, ...staging.map((_, i) => 5 + i)]);
	expectValidPairing(next);
	expect(commits(h)).toHaveLength(2);
	expect(failures(h)).toEqual([]);
	const { results } = await run(h, "for t in ('c1', 'c2', 'c4'):\n    o = str(await harness.context.original(t))\n    print([o.count(x * 1000) > 0 for x in 'abd'])");
	expect(untagged(results[0]!).trim()).toBe("[True, False, False]\n[False, True, False]\n[False, False, True]");
});

test("adjacent spans staged in one turn are both applied", async () => {
	h = await harness();
	const { next } = await run(h, bulky("a"), bulky("b"), bulky("c"), `${tryCollapse('"c1"', '"c1"')}\n${tryCollapse('"c2"', '"c3"')}`);
	expect(headers(next)).toEqual([headerOf("c1"), headerOf("c2-c3")]);
	expect(visibleTags(next)).toEqual([4]);
	expectValidPairing(next);
});

test.each([
	["the same span", "c2", "c4", "c2-c4"],
	["a nested span", "c4", "c4", "c4"],
	["a containing span", "c1", "c5", "c1-c5"],
	["a span overlapping only after widening", "c1", "c2", "c1-c3"],
])("%s as one staged in the turn is rejected, and the staged one still applies", async (_, from, to, widened) => {
	h = await harness();
	// c2 and c3 share a turn, so a Collapse of c3-c4 widens to c2-c4.
	const { results, next } = await run(h, bulky("a"), [bulky("b"), bulky("c")], bulky("d"), bulky("e"),
		`${tryCollapse('"c3"', '"c4"')}\n${tryCollapse(`"${from}"`, `"${to}"`)}`);
	expect(untagged(results[5]!)).toMatch(/^Collapse of c2-c4 staged/);
	expect(untagged(results[5]!)).toContain(
		`ContextError: The span ${widened} overlaps the Collapse of c2-c4 already staged in this turn: collapse only Cells outside it now, or collapse both as one span in a later turn`);
	expect(headers(next)).toEqual([headerOf("c2-c4")]);
	expect(commits(h)).toHaveLength(1);
});

test("a failed Cell commits none of its Collapses, while another Cell's still applies", async () => {
	h = await harness();
	const { results, next } = await run(h, bulky("a"), bulky("b"), bulky("c"), [
		`${tryCollapse('"c1"', '"c1"')}\n${tryCollapse('"c2"', '"c2"')}\nraise ValueError('changed my mind')`,
		`${tryCollapse('"c1"', '"c1"')}\n${tryCollapse('"c3"', '"c3"')}`,
	]);
	expect(results[3]!.isError).toBe(true);
	// Its result corrects the receipts, and the next request carries that.
	const discarded = "<collapse-failed>\nThis Cell failed, so what it staged was discarded: the Collapse of c1; c2. These Cells were left as they were; to collapse them, stage them again.\n</collapse-failed>";
	expect(untagged(results[3]!).endsWith(discarded)).toBe(true);
	expect(resultText(results[4]!)).not.toContain("<collapse-failed>");
	expect(JSON.stringify(next)).toContain(JSON.stringify(discarded).slice(1, -1));
	// The next Cell of the turn may stage a span the failed Cell had staged.
	expect(untagged(results[4]!)).toMatch(/^Collapse of c1 staged[^\n]*\nCollapse of c3 staged/);
	expect(headers(next)).toEqual([headerOf("c1"), headerOf("c3")]);
	expect(visibleTags(next)).toEqual([2, 4, 5]);
	expect(commits(h)).toHaveLength(2);
	expect(failures(h)).toEqual([]);
});

test("a Collapse that fails its turn_end check does not stop the others", async () => {
	// Loaded before pi-ipython: it rewrites c1 after the Collapses were staged.
	const rewriter: HarnessOptions["extensionsBefore"] = [(pi) => {
		pi.on("turn_end", (event, ctx) => {
			const calls = event.message.role === "assistant" ? event.message.content : [];
			if (!JSON.stringify(calls).includes("harness.context.collapse")) return;
			const first = ctx.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult")!;
			return { entries: [...event.entries, { type: "context_edit", targetId: first.id, replacement: { content: [{ type: "text", text: '<cell id="c1"/>\nrewritten' + "r".repeat(20_000) }] } }] };
		});
	}];
	h = await harness({ extensionsBefore: rewriter });
	const { next } = await run(h, bulky("a"), bulky("b"), bulky("c"),
		`${tryCollapse('"c1"', '"c1"')}\n${tryCollapse('"c2"', '"c2"')}\n${tryCollapse('"c3"', '"c3"')}`);
	expect(headers(next)).toEqual([headerOf("c2"), headerOf("c3")]);
	expect(failures(h)).toEqual([expect.stringContaining("Your Collapse of c1-c1 was not applied: the span changed after it was staged.")]);
	expectValidPairing(next);
});

test("a turn whose Cell results are not all visible cannot be collapsed", async () => {
	h = await harness();
	await run(h, [bulky("a"), bulky("b")], bulky("c"));
	const sm = h.session.sessionManager;
	const c2 = sm.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult" &&
		(e.message.details as { cellTag?: number }).cellTag === 2)!;
	sm.appendContextEdit(c2.id, null);
	await expectRejected(h, tryCollapse('"c1"', '"c3"'), "The start tag c1 is in a turn no Collapse may hold: a turn with a Cell call whose result is not visible");
});

test("the size check counts text, not images", async () => {
	h = await harness();
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	await run(h, `from rlm.repl import emit\nfor _ in range(4):\n    emit({'image/png': '${png}'})`);
	// Pi's token estimate would credit the four images with thousands of characters; their text is a few dozen.
	await expectRejected(h, tryCollapse('"c1"', '"c1"', "Emitted four tiny PNGs."), /must be at most half of the span c1 as currently visible \(\d+ characters of text\)/);
});

test.each([
	["rewrites the first Cell result", { content: [{ type: "text" as const, text: '<cell id="c1"/>\nrewritten' }] }, "the span changed after it was staged"],
	["omits the first Cell result", null, "Cell c1 is not in the visible context, so it cannot start or end a Collapse"],
])("a Collapse is not applied when an earlier turn_end handler %s", async (_, replacement, reason) => {
	// Loaded before pi-ipython, so its draft is in the projection pi-ipython checks the staged Collapse against.
	// (Pi refuses tree navigation while a response is active, so this is how the target goes stale before turn end.)
	const rewriter: HarnessOptions["extensionsBefore"] = [(pi) => {
		pi.on("turn_end", (event, ctx) => {
			const calls = event.message.role === "assistant" ? event.message.content : [];
			if (!JSON.stringify(calls).includes("harness.context.collapse")) return;
			const first = ctx.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult")!;
			return { entries: [...event.entries, { type: "context_edit", targetId: first.id, replacement }] };
		});
	}];
	h = await harness({ extensionsBefore: rewriter });
	const { results, next } = await run(h, bulky("x"), bulky("y"), tryCollapse('"c1"', '"c2"'));
	expect(untagged(results[2]!)).toMatch(/^Collapse of c1-c2 staged, saving about [\d,]+ tokens\./);
	expect(commits(h)).toEqual([]);
	expect(edits(h)).toHaveLength(1); // the rewriter's only
	const notice = `<collapse-failed>\nYour Collapse of c1-c2 was not applied: ${reason}. These Cells were left as they were; to try again, stage a Collapse of Cells that are still visible.\n</collapse-failed>`;
	const failed = entries(h).filter((e) => e.type === "custom_message" && e.customType === "ipython_collapse_failed");
	expect(failed.map((e) => e.type === "custom_message" && e.content)).toEqual([notice]);
	// The turn ends with the notice, which the next request carries; no header.
	expect(headers(next)).toEqual([]);
	expect(JSON.stringify(next)).toContain(JSON.stringify(notice).slice(1, -1));
	expect(JSON.stringify(next)).toContain("y".repeat(2000));
});

/**
 * Plays `before` Cells, then a Cell that stages collapse(c1, c2) and loops until aborted. Resolves once that Cell
 * is looping, with the running prompt (wrapped, so awaiting this does not wait for it).
 */
async function stageThenLoop(harness: Harness, ...before: string[]): Promise<{ prompt: Promise<void> }> {
	const started = join(harness.cwd, "started");
	harness.setResponses([
		...before.map((code) => fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" })),
		fauxAssistantMessage(fauxToolCall("ipython", {
			code: `print(await harness.context.collapse('c1', 'c2', 'summary'))\nopen(${JSON.stringify(started)}, "w").close()\nwhile True:\n    pass`,
		}), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const prompt = harness.session.prompt("go");
	await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 10_000, interval: 20 });
	return { prompt };
}

// Windows cannot interrupt synchronous Cells (see runtime/src/rlm/repl.md).
test.skipIf(process.platform === "win32")("a staged Collapse does not survive into another branch", async () => {
	h = await harness();
	await run(h, bulky("x"), bulky("y"));
	const leaf = h.session.sessionManager.getLeafId()!;
	const { prompt } = await stageThenLoop(h);
	// While the Collapse is staged, pi refuses to switch branches.
	await expect(h.session.navigateTree(leaf)).rejects.toThrow(/Wait for the current response to finish/);
	await h.session.abort();
	await prompt;

	// Back on the branch before the aborted run, nothing is staged: no commit, no failure notice, and a new Collapse
	// stages and commits on its own.
	expect((await h.session.navigateTree(leaf)).cancelled).toBe(false);
	const { results, next } = await run(h, "1", tryCollapse('"c1"', '"c2"', "Printed x and y lines."));
	expect(untagged(results[1]!)).toMatch(/^Collapse of c1-c2 staged, saving about [\d,]+ tokens\./);
	expect(commits(h)).toHaveLength(1);
	expect(entries(h).filter((e) => e.type === "custom_message" && e.customType === "ipython_collapse_failed")).toEqual([]);
	expect(headers(next)).toHaveLength(1);
	expect(headers(next)[0]).toMatch(/Printed x and y lines\.\n<\/collapsed>$/);
});

test("a Cell that raises after staging leaves no edit", async () => {
	h = await harness();
	const { results, next } = await run(h, bulky("x"), bulky("y"),
		"await harness.context.collapse('c1', 'c2', 'summary')\nraise ValueError('changed my mind')", "raise ValueError('nothing staged')");
	expect(results[2]!.isError).toBe(true);
	expect(resultText(results[3]!)).not.toContain("<collapse-failed>");
	expect(edits(h)).toEqual([]);
	expect(headers(next)).toEqual([]);
});

// Windows cannot interrupt synchronous Cells (see runtime/src/rlm/repl.md).
test.skipIf(process.platform === "win32")("a Cell aborted after staging leaves no edit", async () => {
	h = await harness();
	const { prompt } = await stageThenLoop(h, bulky("x"), bulky("y"));
	await h.session.abort();
	await prompt;
	const aborted = entries(h).findLast((e) => e.type === "message" && e.message.role === "toolResult")!;
	expect(aborted.type === "message" && resultText(aborted.message as ToolResultMessage)).toMatch(/\[Cell aborted\][^]*This Cell failed, so what it staged was discarded: the Collapse of c1-c2\./);
	expect(edits(h)).toEqual([]);
	const { next } = await run(h, "1");
	expect(headers(next)).toEqual([]);
});

test("a span holding a Background-command notice is accepted", async () => {
	h = await createHarness({ setup: config({}, { backgroundNotices: true }), mode: "rpc" });
	await run(h, `h = bash('sleep 1; printf hi')\n${bulky("x")}`);
	// The notice wakes the model, which runs one more Cell and then collapses both.
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code: bulky("y") }), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("ipython", { code: tryCollapse('"c1"', '"c2"') }), { stopReason: "toolUse" }),
		fauxAssistantMessage("noted"),
	]);
	await vi.waitFor(() => expect(commits(h!)).toHaveLength(1), { timeout: 10_000, interval: 20 });
	await h.session.waitForIdle();
	expect(entries(h).some((e) => e.type === "custom_message" && e.customType === "ipython_bash_done")).toBe(true);
	const { next } = await run(h, "1");
	expect(JSON.stringify(next.filter((m) => m.role !== "system"))).not.toContain("<bash-done");
	expect(headers(next)).toHaveLength(1);
	expect(headers(next)[0]).toMatch(/^<collapsed cells="c1-c2">/);
	expectValidPairing(next);
});

test("with collapse off, or the feature off, collapse() raises and appends nothing", async () => {
	h = await createHarness({ setup: config({ collapse: false }) });
	await run(h, bulky("x"));
	await expectRejected(h, tryCollapse('"c1"', '"c1"'), "Collapse is turned off (contextManagement.collapse: false)");
	await h.dispose();
	h = await createHarness({ setup: config({ enabled: false }) });
	await run(h, bulky("x"));
	await expectRejected(h, tryCollapse("None", '"c1"', ""), "Context management is turned off (contextManagement.enabled: false)");
});

test("resuming with the feature off keeps committed Collapses, adds no tags or edits, and leaves only original() working", async () => {
	h = await harness();
	await run(h, bulky("x"), bulky("y"));
	const beforeCollapse = h.session.sessionManager.getLeafId()!;
	await run(h, tryCollapse('"c1"', '"c2"'));
	const saved = h.fileEntries();
	await h.dispose();
	h = await createHarness({ setup: config({ enabled: false }), entries: saved, sessionStartEvent: { type: "session_start", reason: "resume" } });
	const added = () => h!.fileEntries().slice(saved.length);
	// Resume announces State loss; anything else besides messages would be a new edit, notice or bookkeeping entry.
	const unexpectedEntry = (e: FileEntry) => e.type !== "message" && !(e.type === "custom_message" && e.customType === "ipython_state_lost");
	const tryCall = (call: string) => `try:\n    print(await harness.context.${call})\nexcept harness.ContextError as e:\n    print("ContextError:", e)`;
	const { results, next } = await run(h,
		"print(await harness.context.original('c1'))",
		"print(await harness.context.original('c2'))",
		tryCall("usage()"),
		tryCall("collapse('c1', 'c2', 'again')"),
		bulky("z"));

	// The committed Collapse is still in the next request, and nothing new changes the context.
	expect(headers(next)).toHaveLength(1);
	expect(headers(next)[0]).toMatch(/^<collapsed cells="c1-c2">\n/);
	// The originals appear only where original() printed them.
	const shown = next.flatMap((m) => m.role === "toolResult" ? [resultText(m)] : []);
	expect(shown.filter((t) => t.includes("x".repeat(2000)))).toEqual([resultText(results[0]!)]);
	expect(shown.filter((t) => t.includes("y".repeat(2000)))).toEqual([resultText(results[1]!)]);
	expectValidPairing(next);
	expect(added().filter(unexpectedEntry)).toEqual([]);
	for (const result of results) {
		expect(resultText(result)).not.toMatch(/^<cell id="c\d+"\/>/);
		expect((result.details as { cellTag?: number } | undefined)?.cellTag).toBeUndefined();
	}

	// original() still reads collapsed tags back; every other harness.context call says the feature is off.
	expect(resultText(results[0]!)).toBe(originalText(1, bulky("x"), "x".repeat(20000)));
	expect(resultText(results[1]!)).toContain("y".repeat(2000));
	const off = "ContextError: Context management is turned off (contextManagement.enabled: false)";
	expect(resultText(results[2]!)).toBe(off);
	expect(resultText(results[3]!)).toBe(off);

	// A later request, after another turn, still adds nothing.
	const later = await run(h, "1");
	expect(headers(later.next)).toHaveLength(1);
	expect(added().filter(unexpectedEntry)).toEqual([]);

	// On a branch without the Collapse, original() says the feature is off too.
	await h.session.navigateTree(beforeCollapse);
	const branch = await run(h, tryCall("original('c1')"));
	expect(headers(branch.next)).toEqual([]);
	expect(resultText(branch.results[0]!)).toBe(off);
});

test("after a Collapse brings a known estimate below the count, the Context-pressure notice can fire again", async () => {
	// Large enough that the Collapse of three Cells saves over the 4,000-token minimum.
	h = await createHarness({ fauxModels: [{ id: "faux-1", contextWindow: 50_000 }], setup: config({ noticeThreshold: 9500 }) });
	const big = 'print("x" * 12000)'; // about 3,000 tokens
	const notices = () => entries(h!).filter((e) => e.type === "custom_message" && e.customType === "ipython_context_pressure");
	await run(h, big, big, big);
	expect(notices()).toHaveLength(1);
	// Collapse every Cell before the notice, which stays.
	const branch = h.session.sessionManager.getBranch();
	const before = branch.slice(0, branch.indexOf(notices()[0]!));
	const lastTag = Math.max(...before.flatMap((e) =>
		e.type === "message" && e.message.role === "toolResult" ? [(e.message.details as { cellTag: number }).cellTag] : []));
	const { results } = await run(h, tryCollapse('"c1"', `"c${lastTag}"`, "Printed x lines."), "a = 1");
	expect(untagged(results[0]!)).toMatch(new RegExp(`^Collapse of c1-c${lastTag} staged, saving about [\\d,]+ tokens\\.`));
	expect(notices()).toHaveLength(1);
	const [usage] = (await run(h, "print((await harness.context.usage())['tokens'] < 9500)")).results;
	expect(untagged(usage!)).toBe("True");
	await run(h, big, big, big, big, big);
	expect(notices()).toHaveLength(2);
});

const pressureNotices = (messages: Message[]) => messages.filter((m) => JSON.stringify(m).includes("<context-pressure>"));

test("a Collapse may span the Context-pressure notice, which fires again from the next turn while the context is still large", async () => {
	h = await createHarness({ fauxModels: [{ id: "faux-1", contextWindow: 100_000 }], setup: config({ noticeThreshold: 9500 }) });
	// c1-c2 cross the threshold; c4 keeps the context past it after c1-c3 are gone.
	const { results, requests } = await run(h, bulky("x"), bulky("y"), bulky("z"), `print("w" * 60000)\nprint("v" * 60000)`,
		tryCollapse('"c1"', '"c3"'), "a = 1", "b = 2");
	expect(pressureNotices(requests[4]!)).toHaveLength(1);
	expect(untagged(results[4]!)).toMatch(/^Collapse of c1-c3 staged/);
	// Gone with the span at once, and not sent again on the committing turn's stale estimate.
	expect(headers(requests[5]!)).toHaveLength(1);
	expect(pressureNotices(requests[5]!)).toEqual([]);
	expectValidPairing(requests[5]!);
	// The how-to comes back once, a turn later.
	expect(pressureNotices(requests[6]!)).toHaveLength(1);
	expect(pressureNotices(requests[7]!)).toHaveLength(1);
});

test("a Collapse may span the notice that an earlier Collapse was not applied", async () => {
	let rewritten = false;
	const rewriteOnce: HarnessOptions["extensionsBefore"] = [(pi) => {
		pi.on("turn_end", (event, ctx) => {
			const calls = event.message.role === "assistant" ? event.message.content : [];
			if (rewritten || !JSON.stringify(calls).includes("harness.context.collapse")) return;
			rewritten = true;
			const first = ctx.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "toolResult")!;
			const replacement = { content: [{ type: "text" as const, text: '<cell id="c1"/>\nshort' }] };
			return { entries: [...event.entries, { type: "context_edit", targetId: first.id, replacement }] };
		});
	}];
	h = await harness({ extensionsBefore: rewriteOnce });
	const { results, requests } = await run(h, bulky("x"), bulky("y"), tryCollapse('"c1"', '"c2"'), "a = 1", tryCollapse('"c1"', '"c4"'));
	expect(failures(h)).toHaveLength(1);
	expect(JSON.stringify(requests[4]!)).toContain("<collapse-failed>");
	expect(untagged(results[4]!)).toMatch(/^Collapse of c1-c4 staged/);
	expect(headers(requests[5]!)).toEqual([headerOf("c1-c4")]);
	expect(JSON.stringify(requests[5]!)).not.toContain("<collapse-failed>");
	expectValidPairing(requests[5]!);
});

test("User-stop and Branch-switch notices still block a span, and the error names them", async () => {
	h = await harness();
	await run(h, bulky("x"));
	const leaf = h.session.sessionManager.getLeafId()!;
	await h.session.sendCustomMessage({ customType: "ipython_user_stop", content: "<user-stop>stopped</user-stop>", display: true });
	await run(h, bulky("y"));
	await expectRejected(h, tryCollapse('"c1"', '"c2"'), "a User-stop notice after c1");

	// The Kernel keeps running across the switch, so the next prompt carries a Branch-switch notice.
	await h.session.navigateTree(leaf);
	const { results } = await run(h, bulky("z"));
	const tag = (results[0]!.details as { cellTag: number }).cellTag;
	await expectRejected(h, tryCollapse('"c1"', `"c${tag}"`), "a Branch-switch notice after c1");
});

test("a rejected span names every blocker with its Cell, and only the parts that can be collapsed", async () => {
	h = await harness();
	await run(h, bulky("x"));
	await run(h, "print('small')");
	await run(h, bulky("y"));
	await expectRejected(h, tryCollapse('"c1"', '"c3"'),
		/holds a user message after c1 and a user message after c2, which a Collapse may not summarize: collapse c1 and c3 separately instead, each with its own summary$/);
	await expectRejected(h, tryCollapse('"c1"', '"c2"'), /: collapse only c1 instead$/);
	await run(h, "print('small')");
	await expectRejected(h, tryCollapse('"c5"', '"c6"'), /: no part of the span saves enough to collapse on its own$/);
	// Many blockers are counted, not all named.
	for (let i = 0; i < 4; i++) await run(h, "1");
	await expectRejected(h, tryCollapse('"c1"', '"c7"'), /after c5 and 1 more, which/);
});


/** Whether a provider request is the conversation, not one of pi's compaction summary requests. */
const isConversation = (context: Context) => (context.systemPrompt ?? "").includes("persistent CPython") ||
	context.messages.some((m) => (m as { role: string }).role === "system" && JSON.stringify(m).includes("persistent CPython"));

type Reply = (context: Context) => ReturnType<typeof fauxAssistantMessage>;

/**
 * Plays the conversation's replies in order and answers every compaction summary request in between, however many
 * pi makes. Returns the summary requests' messages.
 */
function playThroughCompaction(harness: Harness, replies: Reply[]): string[] {
	const summaryRequests: string[] = [];
	const queue = [...replies];
	const respond = (context: Context) => {
		if (isConversation(context)) return queue.shift()!(context);
		summaryRequests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("Summary.");
	};
	harness.setResponses(Array.from({ length: replies.length + 4 }, () => respond));
	return summaryRequests;
}

const cell = (code: string, before?: (context: Context) => void): Reply => (context) => {
	before?.(context);
	return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
};

/** Pi's threshold compaction runs after the current turn and keeps only that turn; later requests do not compact. */
function compactAfterThisTurn(harness: Harness): void {
	harness.session.settingsManager.applyOverrides({
		compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: harness.session.model!.contextWindow - 1 },
	});
}
const stopCompacting = (harness: Harness) => harness.session.settingsManager.applyOverrides({ compaction: { enabled: false } });

/** The index of the message in a request that carries the Python-state notice. */
const stateNoticeAt = (messages: Message[]) => messages.findIndex((m) => JSON.stringify(m).includes("<python-state>"));
/** The index of the message in a request that carries the Compacted-Cells notice. */
const compactedNoticeAt = (messages: Message[]) => messages.findIndex((m) => JSON.stringify(m).includes("<compacted-cells>"));

test("pi compaction after a Collapse summarizes the projection, the Python-state notice lands after the last Cell, and the Compacted-Cells notice names the collapsed Cells", async () => {
	h = await harness();
	let carried: Message[] = [];
	const summaryRequests = playThroughCompaction(h, [
		cell(`a = 1\n${bulky("x")}`),
		cell(bulky("y")),
		cell(tryCollapse('"c1"', '"c2"', "Printed x and y lines; a = 1."), () => compactAfterThisTurn(h!)),
		cell("print('after')", (context) => {
			stopCompacting(h!);
			carried = context.messages;
		}),
		() => fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	expect(commits(h)).toHaveLength(1);
	expect(entries(h).some((e) => e.type === "compaction")).toBe(true);

	// The summary requests got the projection: the header and summary, not the collapsed originals.
	const summarized = summaryRequests.join("\n");
	expect(summarized).toContain("Printed x and y lines; a = 1.");
	expect(summarized).not.toContain("x".repeat(100));
	expect(summarized).not.toContain("y".repeat(100));

	// The deferred Python-state notice follows the last Cell result the request carried, and keeps that place. The
	// Compacted-Cells notice follows it and names c1-c2: pi summarized their Collapse header, though it kept their
	// omitted raw entries.
	const at = stateNoticeAt(carried);
	expect(at).toBe(carried.length - 2);
	expect(compactedNoticeAt(carried)).toBe(carried.length - 1);
	expect(JSON.stringify(carried.at(-1))).toContain("Compaction summarized your Cells c1-c2.");
	expect(JSON.stringify(carried[at])).toContain("These names are still defined: a.");
	const anchor = carried[at - 1]!;
	expect(anchor.role === "toolResult" && untagged(anchor)).toMatch(/^Collapse of c1-c2 staged, saving about [\d,]+ tokens\./);
	const { next } = await run(h, "print(a)");
	expect(next.filter((m) => JSON.stringify(m).includes("<python-state>"))).toHaveLength(1);
	expect(next[stateNoticeAt(next) - 1]).toEqual(anchor);
});

test("a deferred Python-state notice stays in place when the Cell it followed is collapsed, also after resume, and no span may cross it", async () => {
	h = await harness();
	let carried: Message[] = [];
	let next: Message[] = [];
	// c2's turn ends past the compaction trigger: pi keeps that turn, and the notice follows c2 from the next request.
	playThroughCompaction(h, [
		cell(`a = 1\n${bulky("x")}`),
		cell(bulky("y"), () => compactAfterThisTurn(h!)),
		cell(bulky("z"), (context) => {
			stopCompacting(h!);
			carried = context.messages;
		}),
		cell(tryCollapse('"c2"', '"c3"')),
		cell(tryCollapse('"c2"', '"c2"', "Printed y lines.")),
		(context) => {
			next = context.messages;
			return fauxAssistantMessage("done");
		},
	]);
	const before = entries(h).length;
	await h.session.prompt("go");
	const results = entries(h).slice(before).flatMap((e) => e.type === "message" && e.message.role === "toolResult" ? [e.message] : []);
	expect(visibleTags(carried)).toEqual([2]);
	// The Compacted-Cells notice for c1 follows the Python-state notice at the same anchor.
	expect(stateNoticeAt(carried)).toBe(carried.length - 2);
	expect(compactedNoticeAt(carried)).toBe(carried.length - 1);

	// pi stored the notice after c3's turn, but the model saw it between c2 and c3: c2-c3 crosses it.
	expect(untagged(results[3]!)).toEqual(expect.stringContaining("ContextError: The span c2-c3 holds a Python-state notice after c2, which a Collapse may not summarize: "));
	expect(untagged(results[4]!)).toMatch(/^Collapse of c2 staged, saving about [\d,]+ tokens\./);
	expect(commits(h)).toHaveLength(1);

	// c2 is gone; the notice now follows the header that stands in for it, still before c3.
	const [header] = headers(next);
	expect(header).toMatch(/^<collapsed cells="c2">\n/);
	const headerAt = next.findIndex((m) => m.role === "assistant" && m.content[0]?.type === "text" && m.content[0].text === header);
	expect(stateNoticeAt(next)).toBe(headerAt + 1);
	expect(next.filter((m) => JSON.stringify(m).includes("<python-state>"))).toHaveLength(1);
	expect(visibleTags(next)).toEqual([3, 4, 5]);
	expectValidPairing(next.filter((_, i) => i !== stateNoticeAt(next)));

	// A later request keeps it there, and a span from the header across it is still rejected.
	const after = await run(h, tryCollapse('"c2"', '"c3"'));
	expect(untagged(after.results[0]!)).toEqual(expect.stringContaining("ContextError: The span c2-c3 holds a Python-state notice after c2, which a Collapse may not summarize: "));
	expect(commits(h)).toHaveLength(1);
	expect(stateNoticeAt(after.next)).toBe(after.next.findIndex((m) => headers([m]).length > 0) + 1);

	// Where pi stored the notice, after c3's turn, is not where the model sees it: c3-c4 holds no notice.
	const across = await run(h, tryCollapse('"c3"', '"c4"', "Printed z lines."));
	expect(untagged(across.results[0]!)).toMatch(/^Collapse of c3-c4 staged, saving about [\d,]+ tokens\./);
	expect(commits(h)).toHaveLength(2);
	const placed = (messages: Message[]) => {
		const at = stateNoticeAt(messages);
		expect(messages.filter((m) => JSON.stringify(m).includes("<python-state>"))).toHaveLength(1);
		expect(headers([messages[at - 1]!])[0]).toMatch(/^<collapsed cells="c2">\n/);
		expect(compactedNoticeAt(messages)).toBe(at + 1);
		expect(headers([messages[at + 2]!])[0]).toMatch(/^<collapsed cells="c3-c4">\n/);
	};
	const { next: collapsed } = await run(h, "1");
	placed(collapsed);

	// After resume the notice keeps its place, and a span across it is still rejected.
	const saved = h.fileEntries();
	await h.dispose();
	h = await harness({ entries: saved, sessionStartEvent: { type: "session_start", reason: "resume" } });
	const resumed = await run(h, tryCollapse('"c2"', '"c4"'));
	expect(untagged(resumed.results[0]!)).toMatch(/^ContextError: The span c2-c4 holds a Python-state notice/);
	placed(resumed.next);
});


test("a Collapse over an earlier Collapse inside its span flattens into one header, and original() reads every tag", async () => {
	h = await harness();
	// c2-c3 collapse first (Cell c4); then c1-c5 holds that header in its middle.
	const code = [bulky("a"), bulky("b"), bulky("c"), tryCollapse('"c2"', '"c3"', "Printed b and c lines."), bulky("e"),
		tryCollapse('"c1"', '"c5"', "Printed a, b, c and e lines.")];
	const { results, next, requests } = await run(h, ...code);
	expect(untagged(results[3]!)).toMatch(/^Collapse of c2-c3 staged, saving about [\d,]+ tokens\./);
	expect(withoutSaving(results[5]!)).toBe("Collapse of c1-c5 staged. It applies from the next request; your current context is unchanged.");

	// Before the second Collapse, the earlier header stood between c1 and c4.
	const between = requests[5]!;
	expect(headers(between)).toEqual([expect.stringMatching(/^<collapsed cells="c2-c3">\n[\s\S]*Printed b and c lines\.\n<\/collapsed>$/)]);
	expect(visibleTags(between)).toEqual([1, 4, 5]);

	// One header covers the union of both spans; the earlier header and summary are gone with the rest.
	expect(headers(next)).toEqual([
		"<collapsed cells=\"c1-c5\">\nYou collapsed Cells c1-c5 into the summary below. Their originals stay in the session: `await harness.context.original(\"c1\")` returns one.\n\n" +
		"Printed a, b, c and e lines.\n</collapsed>",
	]);
	const text = JSON.stringify(next);
	expect(text).not.toContain("Printed b and c lines.");
	for (const label of ["a", "b", "c", "e"]) expect(text).not.toContain(label.repeat(100));
	expect(visibleTags(next)).toEqual([6]);
	expectValidPairing(next);

	// Later requests keep the one header, and every tag in it reads back its exact original.
	const tags = [1, 2, 3, 4, 5];
	const after = await run(h, ...tags.map((tag) => `print(await harness.context.original("c${tag}"))`));
	expect(after.results.map(untagged)).toEqual(tags.map((tag) =>
		originalText(tag, code[tag - 1]!, untagged(results[tag - 1]!))));
	expect(headers(after.next)).toHaveLength(1);
	expectValidPairing(after.next);
});

test("original() reads tags inside a nested Collapse that pi compaction has since summarized", async () => {
	h = await harness();
	const nested = await run(h, bulky("a"), bulky("b"), bulky("c"), tryCollapse('"c2"', '"c3"'), tryCollapse('"c1"', '"c4"'));
	expect(headers(nested.next)).toEqual([expect.stringMatching(/^<collapsed cells="c1-c4">\n/)]);
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("Summary of the conversation so far."), fauxAssistantMessage("Turn prefix summary.")]);
	await h.session.compact();
	const { results, next } = await run(h, ...["c1", "c2", "c3"].map((tag) => `print(await harness.context.original(${JSON.stringify(tag)}))`));
	// The header is summarized away, and so are the originals; original() still reads them from the branch.
	expect(headers(next)).toEqual([]);
	expect(JSON.stringify(next)).not.toContain("<collapsed ");
	expect(results.map((r) => untagged(r))).toEqual(["a", "b", "c"].map((label, i) =>
		originalText(i + 1, bulky(label), label.repeat(20000))));
});

test("navigating to before a Collapse shows the originals again, and navigating back shows the summary", async () => {
	h = await harness();
	await run(h, bulky("x"), bulky("y"));
	const beforeCollapse = h.session.sessionManager.getLeafId()!;
	await run(h, tryCollapse('"c1"', '"c2"', "Printed x and y lines."));
	const afterCollapse = h.session.sessionManager.getLeafId()!;

	await h.session.navigateTree(beforeCollapse);
	const before = await run(h, "print('on the branch before the Collapse')");
	expect(headers(before.next)).toEqual([]);
	expect(JSON.stringify(before.next)).toContain("x".repeat(2000));
	expect(JSON.stringify(before.next)).toContain("y".repeat(2000));
	expect(visibleTags(before.next)).toEqual([1, 2, 4]);
	expectValidPairing(before.next);

	await h.session.navigateTree(afterCollapse);
	const back = await run(h, "print('back after the Collapse')");
	expect(headers(back.next)).toHaveLength(1);
	expect(headers(back.next)[0]).toMatch(/^<collapsed cells="c1-c2">\n[\s\S]*Printed x and y lines\.\n<\/collapsed>$/);
	expect(JSON.stringify(back.next)).not.toContain("x".repeat(100));
	expect(visibleTags(back.next)).toEqual([3, 5]);
	expectValidPairing(back.next);
});

test("committed Collapses survive resume and Kernel replacement", async () => {
	h = await harness();
	await run(h, `a = 1\n${bulky("x")}`, bulky("y"), tryCollapse('"c1"', '"c2"', "Printed x and y lines; a = 1."));
	const header = headers((await run(h, "1")).next)[0]!;
	expect(header).toMatch(/^<collapsed cells="c1-c2">\n/);
	const saved = h.fileEntries();
	await h.dispose();

	h = await harness({ entries: saved, sessionStartEvent: { type: "session_start", reason: "resume" } });
	const resumed = await run(h, "print('resumed')");
	expect(headers(resumed.next)).toEqual([header]);
	expect(JSON.stringify(resumed.next)).not.toContain("x".repeat(100));
	expect(visibleTags(resumed.next)).toEqual([3, 4, 5]);

	// This Cell kills its Kernel and carries the State-loss notice; the next Cell runs in a fresh Kernel.
	const replaced = await run(h, "import os\nos._exit(17)", "print(globals().get('a', 'state gone'))");
	expect(replaced.results[0]!.details).toMatchObject({ stateLost: true });
	expect(untagged(replaced.results[1]!)).toBe("state gone");
	expect(headers(replaced.next)).toEqual([header]);
	expect(JSON.stringify(replaced.next)).not.toContain("x".repeat(100));
	expectValidPairing(replaced.next);
	const [original] = (await run(h, "print(await harness.context.original('c1'))")).results;
	expect(untagged(original!)).toContain("x".repeat(2000));
	expect(headers((await run(h, "1")).next)).toEqual([header]);
});
