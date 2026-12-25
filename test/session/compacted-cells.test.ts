import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@earendil-works/pi-ai";
import { type FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { COMPACTED_CELLS_TYPE, PYTHON_STATE_TYPE } from "../../src/index.ts";
import { createHarness, type Harness, originalText, resultText, runTurns, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (contextManagement: Record<string, unknown> = {}) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement: { enabled: true, ...contextManagement } });

/** A Cell's output without its Cell tag line. */
const untagged = (result: ToolResultMessage) => resultText(result).replace(/^<cell id="c\d+"\/>\n?/, "");

/** `/compact`, with the faux model writing the summary. Keeps almost nothing, so small sessions compact. */
async function compact(harness: Harness, keepRecentTokens = 1): Promise<void> {
	harness.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens } });
	harness.setResponses([fauxAssistantMessage("Summary of the conversation so far."), fauxAssistantMessage("Turn prefix summary.")]);
	await harness.session.compact();
}

/** Run one Cell in a new turn; returns its result and the context the model saw before calling it. */
async function runCellSeeing(harness: Harness, code: string): Promise<{ result: ToolResultMessage; seen: string }> {
	let seen = "";
	harness.setResponses([
		(context: Context) => {
			seen = JSON.stringify(context.messages);
			return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
		},
		fauxAssistantMessage("done"),
	]);
	const before = harness.session.messages.length;
	await harness.session.prompt("continue");
	const result = harness.session.messages.slice(before).find((m): m is ToolResultMessage => m.role === "toolResult")!;
	return { result, seen };
}

/** The Compacted-Cells notices stored on the active branch. */
const noticeEntries = (harness: Harness) => harness.session.sessionManager.getBranch()
	.flatMap((e) => e.type === "custom_message" && e.customType === COMPACTED_CELLS_TYPE ? [e.content as string] : []);

/** The Cell tags of the ipython results on the active branch, in order. */
const branchTags = (harness: Harness) => harness.session.sessionManager.getBranch().flatMap((e) =>
	e.type === "message" && e.message.role === "toolResult" ? [Number(/^<cell id="c(\d+)"\/>/.exec(resultText(e.message))?.[1])] : []);

/** The Cell tags of the ipython results a request carries, in order. */
const seenTags = (seen: string) => (JSON.parse(seen) as { role: string; content: unknown }[]).flatMap((m) =>
	m.role === "toolResult" ? [Number(/^<cell id=\\"c(\d+)\\"\/>/.exec(JSON.stringify(m.content).replace(/^\[\{"type":"text","text":"/, ""))?.[1])] : []);

const notice = (named: string, first: string) =>
	`<compacted-cells>\nCompaction summarized your Cells ${named}. Their originals stay in the session: \`await harness.context.original("${first}")\` returns one's code and result.\n</compacted-cells>`;
const singleNotice = (tag: string) =>
	`<compacted-cells>\nCompaction summarized your Cell ${tag}. Its original stays in the session: \`await harness.context.original("${tag}")\` returns its code and result.\n</compacted-cells>`;

test("after /compact the next request names exactly the summarized tags, with other branches' Cells as gaps, and original() reads one back", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("print('one')", "print('two')");
	const forkAt = h.session.sessionManager.getLeafId()!;
	await h.runCells("print('three')", "print('four')");
	// c3 and c4 live only on the branch left behind.
	expect((await h.session.navigateTree(forkAt)).cancelled).toBe(false);
	await h.runCells("print('five')", "print('six')");
	await h.runCells("print('seven')");
	expect(branchTags(h)).toEqual([1, 2, 5, 6, 7]);

	// Keeps the last Cell's turn.
	await compact(h, 10);
	const { result, seen } = await runCellSeeing(h, "print(await harness.context.original('c5'))");
	expect(seenTags(seen)).toEqual([7]);
	expect(seen.match(/<compacted-cells>/g)).toHaveLength(1);
	expect(noticeEntries(h)).toEqual([notice("c1-c2, c5-c6", "c1")]);
	expect(JSON.stringify(JSON.parse(seen).at(-2))).toContain(JSON.stringify(notice("c1-c2, c5-c6", "c1")).slice(1, -1));
	expect(untagged(result)).toBe(originalText(5, "print('five')", "five"));
});

test("a long tag list names only its ends and the count", async () => {
	// A session whose active branch holds every other tag, c1 to c299: the list folds no runs.
	const sm = SessionManager.inMemory("/tmp");
	sm.appendMessage({ role: "user", content: "go", timestamp: 1 });
	for (let n = 1; n < 300; n += 2) {
		const call = fauxToolCall("ipython", { code: `${n}` });
		sm.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
		sm.appendMessage({
			role: "toolResult", toolCallId: call.id, toolName: "ipython", isError: false, timestamp: n,
			content: [{ type: "text", text: `[c${n}]\n${n}` }], details: { cellTag: n },
		});
	}
	sm.appendMessage(fauxAssistantMessage("done"));
	const entries: FileEntry[] = [sm.getHeader()!, ...sm.getEntries()];
	h = await createHarness({ setup: config(), entries, sessionStartEvent: { type: "session_start", reason: "resume" } });

	await compact(h);
	const [content] = noticeEntries(h);
	expect(content).toBe(notice("c1 … c299 (150 Cells)", "c1"));
	expect(content!.length).toBeLessThan(500);
	const [read] = await h.runCells("print(await harness.context.original('c151'))");
	expect(untagged(read!)).toBe(originalText(151, "151", "151"));
});

test.each(["threshold", "overflow"] as const)("%s compaction during a run sends it too, after the Python-state notice, and later requests keep both in place", async (reason) => {
	h = await createHarness({ setup: config() });
	await h.runCells("a = 1");
	h.session.settingsManager.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 1 } });
	let seen = "";
	const reasons: string[] = [];
	h.session.subscribe((event) => {
		if (event.type === "compaction_start") reasons.push(event.reason);
	});
	const reply = (context: Context) => {
		if (!context.messages.some((m) => m.role === "system" && typeof m.content === "string" && m.content.includes("persistent CPython"))) {
			return fauxAssistantMessage("Summary.");
		}
		seen = JSON.stringify(context.messages);
		h!.session.settingsManager.applyOverrides({ compaction: { enabled: false } });
		return fauxAssistantMessage("done");
	};
	h.setResponses([
		() => {
			if (reason === "overflow") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "context window exceeded" });
			h!.session.settingsManager.applyOverrides({ compaction: { reserveTokens: h!.session.model!.contextWindow - 1 } });
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "b = 2" }), { stopReason: "toolUse" });
		},
		reply, reply, reply, reply,
	]);
	await h.session.prompt("continue");
	expect(reasons).toContain(reason);
	expect(seen.match(/<compacted-cells>/g)).toHaveLength(1);
	expect(seen).toContain("Compaction summarized your Cell c1.");
	expect(seen.indexOf("<python-state>")).toBeGreaterThan(0);
	expect(seen.indexOf("<python-state>")).toBeLessThan(seen.indexOf("<compacted-cells>"));
	expect(noticeEntries(h)).toHaveLength(1);

	const { seen: later } = await runCellSeeing(h, "a + 1");
	expect(later.match(/<compacted-cells>/g)).toHaveLength(1);
	// pi persisted both notices after the turn; later requests keep them where the model first saw them (ADR 0006).
	// As sent, without timestamps; the system prompt names each harness's own cwd.
	const sent = (json: string) => (JSON.parse(json) as { role: string }[]).filter((m) => m.role !== "system")
		.map((m) => JSON.stringify(m, (key, value) => key === "timestamp" ? undefined : value));
	expect(sent(later).slice(0, sent(seen).length)).toEqual(sent(seen));

	// Both keep their place after resume.
	const saved = h.fileEntries();
	await h.dispose();
	h = await createHarness({ setup: config(), entries: saved, sessionStartEvent: { type: "session_start", reason: "resume" } });
	const { seen: resumed } = await runCellSeeing(h, "1");
	expect(sent(resumed).slice(0, sent(seen).length)).toEqual(sent(seen));
});

test("sent with no running Kernel; with a running one the Python-state notice is unchanged", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("a = 1");
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	await compact(h);
	expect(noticeEntries(h)).toEqual([singleNotice("c1")]);
	expect(h.session.sessionManager.getBranch().some((e) => e.type === "custom_message" && e.customType === PYTHON_STATE_TYPE)).toBe(false);
	const { seen: delivered } = await runCellSeeing(h, "1");
	expect(delivered).toContain(JSON.stringify(singleNotice("c1")).slice(1, -1));
	expect(delivered).not.toContain("<python-state>");
	await h.dispose();

	const stateNotice = async (setup: ReturnType<typeof config>) => {
		h = await createHarness({ setup });
		await h.runCells("a = 1", "b = 2");
		await compact(h);
		const branch = h.session.sessionManager.getBranch();
		const state = branch.filter((e) => e.type === "custom_message" && e.customType === PYTHON_STATE_TYPE);
		const compacted = noticeEntries(h);
		await h.dispose();
		h = undefined;
		return { state: state.map((e) => e.type === "custom_message" && e.content), compacted };
	};
	const on = await stateNotice(config());
	const off = await stateNotice(config({ collapse: false }));
	expect(on.state).toEqual(off.state);
	expect(on.state[0]).toContain("These names are still defined: a, b.");
	expect(on.compacted).toEqual([notice("c1-c2", "c1")]);
	expect(off.compacted).toEqual([]);
});

test("not sent with the feature off, with collapse off, or when the compaction summarized no tagged Cell", async () => {
	for (const setup of [undefined, config({ enabled: false }), config({ collapse: false })]) {
		h = await createHarness({ setup });
		await h.runCells("a = 1", "b = 2");
		await compact(h);
		const { seen } = await runCellSeeing(h, "1");
		expect(seen).not.toContain("<compacted-cells>");
		expect(h.session.sessionManager.getEntries().some((e) => e.type === "custom_message" && e.customType === COMPACTED_CELLS_TYPE)).toBe(false);
		await h.dispose();
		h = undefined;
	}

	// Only replies, no Cells.
	h = await createHarness({ setup: config() });
	h.setResponses([fauxAssistantMessage("hi")]);
	await h.session.prompt("hello");
	h.setResponses([fauxAssistantMessage("hi again")]);
	await h.session.prompt("hello again");
	await compact(h);
	expect(noticeEntries(h)).toEqual([]);

	// A later compaction does not repeat tags an earlier one summarized. Every summary here is the same text, so pi's
	// session_compact event reports the oldest compaction: the notice must read the latest one from the branch.
	await h.runCells("1", "2");
	await compact(h);
	expect(noticeEntries(h)).toEqual([notice("c1-c2", "c1")]);
	h.setResponses([fauxAssistantMessage("hi")]);
	await h.session.prompt("hello");
	h.setResponses([fauxAssistantMessage("hi")]);
	await h.session.prompt("hello");
	await compact(h);
	expect(h.session.sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(3);
	expect(noticeEntries(h)).toEqual([notice("c1-c2", "c1")]);
	await h.runCells("3");
	await compact(h);
	expect(noticeEntries(h)).toEqual([notice("c1-c2", "c1"), singleNotice("c3")]);
});

test("no Collapse span may cross the notice", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("print('one')", "print('two')");
	// No Kernel runs at compaction: the Compacted-Cells notice comes alone.
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	await compact(h, 10);
	expect(noticeEntries(h)).toHaveLength(1);
	await h.runCells("print('x' * 20000)", "print('y' * 20000)");
	const tryCollapse = (start: string, end: string) =>
		`try:\n    print(await harness.context.collapse("${start}", "${end}", "Printed lines."))\nexcept harness.ContextError as e:\n    print("ContextError:", e)`;
	const [crossing] = await h.runCells(tryCollapse("c2", "c3"));
	expect(untagged(crossing!)).toContain("ContextError: The span c2-c3 holds a Compacted-Cells notice after c2 and a user message after c2, which a Collapse may not summarize: collapse only c3 instead");
	// A committed Collapse shrinks `session.messages`: read the result from stored entries.
	const { results: [after] } = await runTurns(h, [tryCollapse("c3", "c4")]);
	expect(untagged(after!)).toMatch(/^Collapse of c3-c4 staged, saving about [\d,]+ tokens\./);
});

test("original() keeps working after collapse is turned off while the branch carries the notice", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("print('one')", "print('two')");
	await compact(h, 10);
	expect(noticeEntries(h)).toEqual([singleNotice("c1")]);
	const saved = h.fileEntries();
	await h.dispose();
	h = await createHarness({ setup: config({ collapse: false }), entries: saved, sessionStartEvent: { type: "session_start", reason: "resume" } });
	const [read] = await h.runCells("print(await harness.context.original('c1'))");
	expect(resultText(read!)).toBe(originalText(1, "print('one')", "one"));
});

test("compactions in consecutive turns: a notice whose anchor the second summarized follows its summary, and new notices follow the last message", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("a = 1");
	const compactAfterThisTurn = (keepRecentTokens: number) => h!.session.settingsManager.applyOverrides({
		compaction: { enabled: true, keepRecentTokens, reserveTokens: h!.session.model!.contextWindow - 1 },
	});
	const textOf = (m: unknown) => JSON.stringify(m);
	let seen: { role: string }[] = [];
	const replies = [
		() => {
			compactAfterThisTurn(1);
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "b = 2" }), { stopReason: "toolUse" });
		},
		// After the first compaction, its notices follow c2's result. The second compaction keeps exactly this turn and
		// those notices, which pi stores after it: it summarizes their anchor but not them.
		(context: Context) => {
			const notices = context.messages.filter((m) => /<(python-state|compacted-cells)>/.test(textOf(m)));
			const chars = (m: Context["messages"][number]) => typeof m.content === "string"
				? m.content.length
				: (m.content as { type: string; text?: string }[]).reduce((sum, b) => sum + (b.text?.length ?? 0), 0);
			const tokens = notices.reduce((sum, m) => sum + Math.ceil(chars(m) / 4), 0);
			// c3's call, about 200 tokens, crosses the budget: pi cuts there.
			compactAfterThisTurn(tokens + 100);
			return fauxAssistantMessage(fauxToolCall("ipython", { code: `c = 3  # ${"z".repeat(800)}` }), { stopReason: "toolUse" });
		},
		(context: Context) => {
			seen = context.messages as { role: string }[];
			h!.session.settingsManager.applyOverrides({ compaction: { enabled: false } });
			return fauxAssistantMessage("done");
		},
	];
	const respond = (context: Context) => {
		const conversation = context.messages.some((m) => m.role === "system" && typeof m.content === "string" && m.content.includes("persistent CPython"));
		return conversation ? replies.shift()!(context) : fauxAssistantMessage("Summary.");
	};
	h.setResponses(Array.from({ length: 10 }, () => respond));
	await h.session.prompt("continue");
	expect(h.session.sessionManager.getBranch().filter((e) => e.type === "compaction")).toHaveLength(2);

	const shown = seen.filter((m) => m.role !== "system").map((m) => {
		const text = textOf(m);
		if (text.includes("<python-state>")) return "state";
		if (text.includes("<compacted-cells>")) return /Cells? (c\d+(?:-c\d+)?)/.exec(text)![1]!;
		if (m.role === "toolResult") return `result ${/<cell id=\\"c(\d+)\\"\/>/.exec(text)?.[1]}`;
		return text.includes("Summary.") ? "summary" : m.role;
	});
	// The first compaction's notices (state, c1) followed c2's result, which the second summarized: they follow its
	// summary, where the model saw them. The second's (state, c2) follow c3's result, the last message.
	expect(shown).toEqual(["summary", "state", "c1", "assistant", "result 3", "state", "c2"]);
});
