import { setTimeout as sleep } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText, runTurns, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const LINE = "Spans large enough to collapse, checked for size and eligibility only:";

const config = (contextManagement: Record<string, unknown> = {}) => (dirs: { cwd: string; agentDir: string }) =>
	writeConfigs(dirs, { contextManagement: { enabled: true, ...contextManagement } });

const untagged = (result: ToolResultMessage) => resultText(result).replace(/^<cell id="c\d+"\/>\n?/, "");

/** A Cell that prints `thousands` * 4,000 characters, about that many 1,000 tokens. */
const printing = (label: string, thousands: number) => `print(${JSON.stringify(label)} * ${thousands * 4000})`;

const tryCollapse = (start: string, end: string) =>
	`try:\n    print(await harness.context.collapse("${start}", "${end}", "Short summary."))\nexcept harness.ContextError as e:\n    print("ContextError:", e)`;

const notices = (harness: Harness) => (harness.session.sessionManager.getEntries() as SessionEntry[]).flatMap((e) =>
	e.type === "custom_message" && e.customType === "ipython_context_pressure" ? [String(e.content)] : []);

const candidateLine = (notice: string) => notice.split("\n").find((line) => line.startsWith(LINE));

const start = (contextManagement: Record<string, unknown> = {}) =>
	createHarness({ fauxModels: [{ id: "faux-1", contextWindow: 50_000 }], setup: config({ noticeThreshold: 9500, ...contextManagement }) });

/** One prompt per Cell, so a user message sits between the Cells. */
async function eachInOwnPrompt(harness: Harness, ...cells: string[]): Promise<ToolResultMessage[]> {
	const results: ToolResultMessage[] = [];
	for (const cell of cells) results.push(...(await runTurns(harness, [cell])).results);
	return results;
}

test("the notice names spans separated by a user message as separate runs, largest saving first, and each is accepted", async () => {
	h = await start();
	await eachInOwnPrompt(h, printing("a", 6), printing("b", 7));
	const [notice] = notices(h);
	const line = candidateLine(notice!)!;
	const parsed = /^Spans large enough to collapse, checked for size and eligibility only: c2 \(~([\d,]+) tokens\), c1 \(~([\d,]+) tokens\)\. Decide yourself whether that work is finished; a shorter span inside one is fine\.$/.exec(line);
	expect(parsed, line).not.toBeNull();
	const [c2, c1] = [parsed![1]!, parsed![2]!].map((n) => Number(n.replace(/,/g, "")));
	expect(c2).toBeGreaterThan(c1!);
	expect(c1).toBeGreaterThan(4000);
	// The how-to comes first, then the spans it applies to.
	expect(notice!.indexOf(line)).toBeGreaterThan(notice!.indexOf("- Summarize:"));
	// Every listed span is accepted as listed, without widening.
	const [first] = await eachInOwnPrompt(h, tryCollapse("c2", "c2"));
	expect(untagged(first!)).toMatch(/^Collapse of c2 staged, saving about [\d,]+ tokens\. It applies from the next request; your current context is unchanged\./);
});

test("a run that is contiguous is one span, named by its first and last tag", async () => {
	h = await start();
	await runTurns(h, [printing("a", 5), printing("b", 5)]);
	const line = candidateLine(notices(h)[0]!)!;
	expect(line).toMatch(/^Spans large enough to collapse, checked for size and eligibility only: c1-c2 \(~[\d,]+ tokens\)\. Decide yourself whether that work is finished; a shorter span inside one is fine\.$/);
	const { results } = await runTurns(h, [tryCollapse("c1", "c2")]);
	expect(untagged(results[0]!)).toMatch(/^Collapse of c1-c2 staged, saving about [\d,]+ tokens\. It applies from the next request; your current context is unchanged\./);
});

test("with no span above the minimum saving the line is absent", async () => {
	h = await start();
	await eachInOwnPrompt(h, printing("a", 3), printing("b", 3), printing("c", 3));
	const [notice] = notices(h);
	expect(notice).toContain("<context-pressure>");
	expect(notice).toContain("harness.context.collapse");
	expect(notice).not.toContain(LINE);
});

test("with collapse off the notice has no candidate line", async () => {
	h = await start({ collapse: false });
	await runTurns(h, [printing("a", 5), printing("b", 5)]);
	const [notice] = notices(h);
	expect(notice).toContain("<context-pressure>");
	expect(notice).not.toContain(LINE);
	expect(notice).not.toContain("harness.context.collapse");
});

test("a Collapse committed in the same turn_end is reflected as a collapsed unit", async () => {
	h = await start({ noticeThreshold: 15_000 });
	// The last Cell stages a Collapse of c1-c2 and prints enough to cross the threshold.
	await runTurns(h, [printing("a", 5), printing("b", 5), `${tryCollapse("c1", "c2")}\n${printing("c", 5)}`]);
	const [notice] = notices(h);
	const line = candidateLine(notice!)!;
	expect(line).toMatch(/^Spans large enough to collapse, checked for size and eligibility only: c1-c3 \(~[\d,]+ tokens\)\. Decide yourself whether that work is finished; a shorter span inside one is fine\.$/);
	const { results } = await runTurns(h, [tryCollapse("c1", "c3")]);
	expect(untagged(results[0]!)).toMatch(/^Collapse of c1-c3 staged/);
	expect(untagged(results[0]!)).not.toContain("Widened");
});

test("every Collapse committed in the same turn_end is reflected, also one over an earlier Collapse", async () => {
	h = await start({ noticeThreshold: 21_000 });
	await runTurns(h, [printing("a", 5), tryCollapse("c1", "c1"), printing("b", 5)]);
	await runTurns(h, [printing("c", 6)]);
	// c1-c3 (over the header of c1) and c4 are collapsed; only the last Cell is still large.
	await runTurns(h, [printing("d", 5), `${tryCollapse("c1", "c3")}\n${tryCollapse("c4", "c4")}\n${printing("e", 6)}`]);
	expect(candidateLine(notices(h).at(-1)!)).toMatch(/only: c5-c6 \(~[\d,]+ tokens\)\. Decide/);
});

const call = (code: string) => fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
const SEPARATE = /^Spans large enough to collapse, checked for size and eligibility only: c3 \(~[\d,]+ tokens\), c1 \(~[\d,]+ tokens\)\. Decide yourself whether that work is finished; a shorter span inside one is fine\.$/;

test("a run broken by another tool's call is listed as separate runs, never as one span", async () => {
	h = await start();
	h.setResponses([
		call(printing("a", 6)),
		fauxAssistantMessage(fauxToolCall("read", { path: "nowhere" }), { stopReason: "toolUse" }),
		call(printing("b", 7)),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	// The failed `read` call takes no tag, so the Cells are c1 and c2.
	expect(candidateLine(notices(h)[0]!)).toMatch(/^Spans large enough to collapse, checked for size and eligibility only: c2 \(~[\d,]+ tokens\), c1 \(~[\d,]+ tokens\)\. Decide yourself whether that work is finished; a shorter span inside one is fine\.$/);
});

test("a run broken by a State-loss notice is listed as separate runs, never as one span", async () => {
	h = await start();
	h.setResponses([
		call(`import os, threading\nthreading.Timer(0.2, lambda: os._exit(9)).start()\n${printing("a", 6)}`),
		async () => {
			await sleep(1_000);
			return call("1");
		},
		call(printing("b", 7)),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	expect(candidateLine(notices(h)[0]!)).toMatch(SEPARATE);
	const { results } = await runTurns(h, [tryCollapse("c3", "c3")]);
	expect(untagged(results[0]!)).toMatch(/^Collapse of c3 staged/);
});
