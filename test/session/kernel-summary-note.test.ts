import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { KERNEL_SUMMARY_NOTE } from "../../src/session/kernel-summary-note.ts";
import { createHarness, type Harness } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const NOTE_LINE = `[User]: ${KERNEL_SUMMARY_NOTE}`;
const occurrences = (text: string) => text.split(NOTE_LINE).length - 1;

/** The prompt of a summary request, or undefined for a request of the session itself. */
function summaryPrompt(context: Context): string | undefined {
	if (context.messages.some((m) => m.role === "system" && JSON.stringify(m).includes("persistent CPython"))) return undefined;
	const content = context.messages.at(-1)!.content;
	return typeof content === "string" ? content : content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
}

/** `/compact`, keeping almost nothing; returns the prompt of each summary pi requested. */
async function compact(harness: Harness, instructions?: string): Promise<string[]> {
	const prompts: string[] = [];
	const reply = (context: Context) => {
		prompts.push(summaryPrompt(context)!);
		return fauxAssistantMessage(`Summary ${prompts.length}.`);
	};
	harness.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	harness.setResponses([reply, reply, reply]);
	await harness.session.compact(instructions);
	return prompts;
}

const latestCompaction = (harness: Harness) =>
	harness.session.sessionManager.getBranch().findLast((e) => e.type === "compaction")!;

test("/compact gives the note to the history and split-turn summaries, beside the user's instructions", async () => {
	h = await createHarness();
	await h.runCells("a = 1");
	await h.runCells("b = 2");

	const prompts = await compact(h, "Focus on b.");
	expect(prompts).toHaveLength(2);
	for (const prompt of prompts) {
		expect(occurrences(prompt)).toBe(1);
		// The note closes the conversation; pi's own instructions and the user's follow it.
		expect(prompt.indexOf(NOTE_LINE)).toBeGreaterThan(prompt.lastIndexOf("[Assistant tool calls]"));
		expect(prompt.endsWith("Additional focus: Focus on b.")).toBe(true);
	}
	// Pi still wrote the summary, and the session does not store the note.
	expect(latestCompaction(h).fromHook).toBeFalsy();
	expect(JSON.stringify(h.fileEntries())).not.toContain("<kernel-summary-note>");

	// The next compaction updates that summary and carries one note again.
	await h.runCells("c = 3");
	const updates = await compact(h);
	expect(updates.some((p) => p.includes("<previous-summary>"))).toBe(true);
	expect(updates.map(occurrences)).toEqual(updates.map(() => 1));
});

test("the note does not make pi summarize an empty history", async () => {
	h = await createHarness();
	await h.runCells("a = 1");
	const prompts = await compact(h);
	expect(prompts.map(occurrences)).toEqual([1]);
	expect(latestCompaction(h).summary).toMatch(/^No prior history\./);
});

test.each(["threshold", "overflow"] as const)("%s compaction during a run carries the note, and the next request does not", async (reason) => {
	h = await createHarness();
	await h.runCells("a = 1");
	h.session.settingsManager.applyOverrides({ compaction: { enabled: true, keepRecentTokens: 1 } });
	const reasons: string[] = [];
	h.session.subscribe((event) => {
		if (event.type === "compaction_start") reasons.push(event.reason);
	});
	const prompts: string[] = [];
	let next = "";
	const reply = (context: Context) => {
		const prompt = summaryPrompt(context);
		if (prompt !== undefined) {
			prompts.push(prompt);
			return fauxAssistantMessage("Summary.");
		}
		next = JSON.stringify(context.messages);
		h!.session.settingsManager.applyOverrides({ compaction: { enabled: false } });
		return fauxAssistantMessage("done");
	};
	h.setResponses([
		() => {
			if (reason === "overflow") return fauxAssistantMessage("", { stopReason: "error", errorMessage: "context window exceeded" });
			// Cross the threshold only after this request starts, forcing compaction between Cells.
			h!.session.settingsManager.applyOverrides({ compaction: { reserveTokens: h!.session.model!.contextWindow - 1 } });
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "b = 2" }), { stopReason: "toolUse" });
		},
		reply, reply, reply, reply,
	]);
	await h.session.prompt("continue");
	expect(reasons).toContain(reason);
	expect(prompts.length).toBeGreaterThan(0);
	expect(prompts.map(occurrences)).toEqual(prompts.map(() => 1));
	expect(next).toContain("<python-state>");
	expect(next).not.toContain("<kernel-summary-note>");
});

test("no note without a running Kernel", async () => {
	h = await createHarness();
	h.setResponses([fauxAssistantMessage("hi")]);
	await h.session.prompt("hello");
	const never = await compact(h);
	expect(never.length).toBeGreaterThan(0);
	expect(never.join()).not.toContain("<kernel-summary-note>");

	await h.runCells("a = 1");
	await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	const stopped = await compact(h);
	expect(stopped.length).toBeGreaterThan(0);
	expect(stopped.join()).not.toContain("<kernel-summary-note>");
});
