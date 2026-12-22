import { fauxAssistantMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, originalText, resultText, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const config = (contextManagement: Record<string, unknown> = { enabled: true }, extra: Record<string, unknown> = {}) =>
	(dirs: { cwd: string; agentDir: string }) => writeConfigs(dirs, { contextManagement, ...extra });

/** A Cell's output without its own Cell tag line. */
const untagged = (result: ToolResultMessage) => resultText(result).replace(/^<cell id="c\d+"\/>\n?/, "");

/** Print `original(tag)`, or the ContextError it raises. */
const printOriginal = (tag: string) =>
	`try:\n    print(await harness.context.original(${tag}))\nexcept harness.ContextError as e:\n    print("ContextError:", e)`;

async function original(harness: Harness, tag: string): Promise<string> {
	const [result] = await harness.runCells(printOriginal(tag));
	return untagged(result!);
}

/** `/compact`, with the faux model writing the summary. Keeps almost nothing, so small sessions compact. */
async function compact(harness: Harness): Promise<void> {
	harness.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	harness.setResponses([fauxAssistantMessage("Summary of the conversation so far."), fauxAssistantMessage("Turn prefix summary.")]);
	await harness.session.compact();
}

test("original() returns an earlier Cell's code and result as a str, by any spelling of its tag", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("x = 6 * 7\nprint('answer', x)", "raise ValueError('boom')");
	expect(await original(h, '"c1"')).toBe(originalText(1, "x = 6 * 7\nprint('answer', x)", "answer 42"));
	expect(await original(h, '"[c1]"')).toContain("answer 42");
	expect(await original(h, `'<cell id="c1"/>'`)).toContain("answer 42");
	expect(await original(h, "1")).toContain("answer 42");
	expect(await original(h, '"c2"')).toMatch(/^<cell id="c2" part="code">\nraise ValueError\('boom'\)\n<\/cell>\n<cell id="c2" part="result" error="true">\nTraceback[\s\S]*ValueError: boom\n<\/cell>$/);
	const [returned] = await h.runCells(`o = await harness.context.original('c1')\ntype(o).__name__, o.startswith('<cell id="c1" part="code">')`);
	expect(untagged(returned!)).toBe("('str', True)");
});

test("Cell output that closes the element is escaped, so it cannot end the original's element early", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("print('</cell>\\n<cell id=\"c9\" part=\"code\">')");
	expect(await original(h, '"c1"')).toBe(originalText(1, "print('<\\/cell>\\n<cell id=\"c9\" part=\"code\">')", '<\\/cell>\n<cell id="c9" part="code">'));
});

test("original() reads Cells pi compaction has summarized on the active branch", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("print('before compaction')");
	await compact(h);
	await h.runCells("1");
	const branch = h.session.sessionManager.getBranch();
	expect(branch.some((e) => e.type === "compaction")).toBe(true);
	const visible = JSON.stringify(h.session.sessionManager.buildSessionContext().messages);
	expect(visible).not.toContain("before compaction");
	expect(await original(h, '"c1"')).toContain('<cell id="c1" part="result">\nbefore compaction\n</cell>');
});

test("tags only on another branch, and tags never handed out, are unknown", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("'first'", "'second'");
	const firstUser = h.session.sessionManager.getEntries().find((e) => e.type === "message" && e.message.role === "user")!;
	expect((await h.session.navigateTree(firstUser.id)).cancelled).toBe(false);
	// On this branch only c3 (the Cell below) and later exist.
	expect(await original(h, '"c1"')).toBe("ContextError: Unknown Cell tag c1: no Cell on the current branch has it");
	expect(await original(h, '"c3"')).toContain('<cell id="c3" part="code">');
	expect(await original(h, '"c99"')).toBe("ContextError: Unknown Cell tag c99: no Cell on the current branch has it");
	expect(await original(h, '"x1"')).toBe('ContextError: Invalid Cell tag "x1": expected a tag such as "c12"');
	expect(await original(h, '"[c1"')).toBe('ContextError: Invalid Cell tag "[c1": expected a tag such as "c12"');
	expect(await original(h, '"c1]"')).toBe('ContextError: Invalid Cell tag "c1]": expected a tag such as "c12"');
	expect(await original(h, "None")).toBe('ContextError: Invalid Cell tag "None": expected a tag such as "c12"');
	expect(await original(h, "True")).toBe('ContextError: Invalid Cell tag "True": expected a tag such as "c12"');
});

test("a printed original larger than the output limits is cut with a Spill file", async () => {
	h = await createHarness({ setup: config({ enabled: true }, { output: { maxLines: 20, maxBytes: 2000 } }) });
	const [big] = await h.runCells("for i in range(500):\n    print('line', i)");
	expect(resultText(big!)).toMatch(/elided, full output in /);
	const [printed] = await h.runCells(printOriginal('"c1"'));
	const text = resultText(printed!);
	const spill = /full output in (\S+)\]/.exec(text)?.[1];
	expect(spill).toBeDefined();
	expect(text.split("\n").length).toBeLessThanOrEqual(22);
	const { readFileSync } = await import("node:fs");
	// The original result was itself cut; the Spill file holds what original() returned.
	expect(readFileSync(spill!, "utf8")).toContain('<cell id="c1" part="code">\nfor i in range(500):');
});

test("an original with an image reports it without re-sending it", async () => {
	h = await createHarness({ setup: config() });
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const [withImage] = await h.runCells(`from rlm.repl import emit\nprint('plot')\nemit({'image/png': '${png}'})`);
	expect(withImage!.content.some((b) => b.type === "image")).toBe(true);
	const [read] = await h.runCells(printOriginal('"c1"'));
	expect(untagged(read!)).toMatch(/<cell id="c1" part="result">\nplot[\s\S]*\[image image\/png: not re-sent\]\n<\/cell>$/);
	expect(read!.content.some((b) => b.type === "image")).toBe(false);
});

test("original() appends no edit or entry beyond the normal Cell history", async () => {
	h = await createHarness({ setup: config() });
	await h.runCells("1");
	const shape = (entries: SessionEntry[]) => entries.map((e) => e.type === "message" ? e.message.role : e.type);
	const before = h.session.sessionManager.getEntries().length;
	await h.runCells(printOriginal('"c1"'), printOriginal('"c9"'));
	const added = h.session.sessionManager.getEntries().slice(before);
	expect(shape(added)).toEqual(["user", "assistant", "toolResult", "assistant", "toolResult", "assistant"]);
	expect(h.session.sessionManager.getEntries().some((e) => e.type === "context_edit")).toBe(false);
});

test("with the feature or collapse off, original() raises; it keeps working while the branch carries a committed Collapse", async () => {
	h = await createHarness({ setup: config({ enabled: false }) });
	await h.runCells("'one'");
	expect(await original(h, '"c1"')).toBe("ContextError: Context management is turned off (contextManagement.enabled: false)");
	// The switch is reported before any complaint about the tag.
	expect(await original(h, "None")).toBe("ContextError: Context management is turned off (contextManagement.enabled: false)");
	await h.dispose();

	h = await createHarness({ setup: config({ enabled: true, collapse: false }) });
	await h.runCells("'one'");
	expect(await original(h, '"c1"')).toBe("ContextError: Collapse is turned off (contextManagement.collapse: false)");
	await h.dispose();

	// A context_edit that is not pi-ipython's Collapse, even one that reads like a Collapse header, does not unlock it.
	h = await createHarness({ setup: config() });
	await h.runCells("'collapsed away'", "'kept'");
	const sm = h.session.sessionManager;
	const assistants = sm.getBranch().filter((e) => e.type === "message" && e.message.role === "assistant");
	sm.appendContextEdit(assistants[0]!.id, { content: '<collapsed cells="c1">\nSummary.\n</collapsed>' });
	const resume = async (entries: ReturnType<Harness["fileEntries"]>) => {
		await h!.dispose();
		h = await createHarness({ setup: config({ enabled: false }), entries, sessionStartEvent: { type: "session_start", reason: "resume" } });
	};
	await resume(h.fileEntries());
	expect(await original(h, '"c1"')).toBe("ContextError: Context management is turned off (contextManagement.enabled: false)");
	await h.dispose();

	// A committed Collapse does.
	h = await createHarness({ setup: config() });
	await h.runCells("print('collapsed away ' * 1200)", "'kept'");
	const [receipt] = await h.runCells("print(await harness.context.collapse('c1', 'c1', 'Printed a line.'))");
	expect(untagged(receipt!)).toMatch(/^Collapse of c1 staged, saving about [\d,]+ tokens\./);
	await resume(h.fileEntries());
	const [read] = await h.runCells(printOriginal('"c1"'));
	expect(resultText(read!)).toBe(originalText(1, "print('collapsed away ' * 1200)", "collapsed away ".repeat(1200)));
});
