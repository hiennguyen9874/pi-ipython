import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type Context, fauxAssistantMessage, fauxThinking, getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import { BRANCH_NOTICE, PYTHON_STATE_TYPE, STATE_LOST_NOTICE } from "../src/index.ts";
import { FINAL_ANSWER_ENTRY_TYPE } from "../src/repl/speech.ts";
import { createHarness, endOfScript, type Harness, kernelPids, resultText, writeConfigs } from "./harness.ts";

// REPL mode keeps Tool mode's Kernel lifecycle (ADRs 0002, 0003, 0006): these follow the Tool mode tests of each.

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

/** Plays the model with plain-text responses (then ends the run), recording every request it receives. */
function scripted(...replies: (string | ReturnType<typeof fauxAssistantMessage>)[]) {
	const requests: Context[] = [];
	const steps = [...replies.map((r) => typeof r === "string" ? fauxAssistantMessage(r) : r), endOfScript()].map((reply) => (context: Context) => {
		requests.push(structuredClone(context));
		return reply;
	});
	return { requests, steps };
}

/** Run one REPL turn of `texts`; returns the requests the model received and the run's Cell results. */
async function run(harness: Harness, prompt: string, ...texts: string[]) {
	const { requests, steps } = scripted(...texts);
	harness.setResponses(steps);
	const before = harness.session.messages.length;
	await harness.session.prompt(prompt);
	const results = harness.session.messages.slice(before).flatMap((m) => (m.role === "toolResult" ? [m] : []));
	return { requests, results };
}

const conversation = (context: Context): Message[] => context.messages.filter((m) => m.role !== "system") as Message[];
const textOf = (message: Message) => typeof message.content === "string"
	? message.content
	: message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
/** The text of the last message of a request: the Cell output or notice the model answers. */
const lastText = (context: Context) => textOf(conversation(context).at(-1)!);
const seen = (context: Context) => conversation(context).map(textOf).join("\n");
const waitFor = (predicate: () => boolean) => vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 10_000, interval: 20 });
const WAIT_FOR_RELEASE = "while [ ! -f release ]; do sleep 0.02; done";

test("confirmEachCell asks before each REPL Cell with its code, and a rejected Cell does not run", async () => {
	const prompts: string[] = [];
	h = await createHarness({
		entrypoint: "repl",
		ui: { confirm: async (_title, message) => {
			prompts.push(message);
			return prompts.length === 1;
		} },
		setup: (dirs) => writeConfigs(dirs, { confirmEachCell: true }),
	});
	const approved = "```python\nx = 41\nprint('approved')\n```";
	const rejected = "open('ran', 'w').close()";
	const { requests, results } = await run(h, "go", approved, rejected);

	expect(prompts).toHaveLength(2);
	expect(prompts[0]).toContain("x = 41\nprint('approved')");
	expect(prompts[0]).not.toContain("```");
	expect(prompts[1]).toContain(rejected);
	expect(results.map((r) => r.isError)).toEqual([false, true]);
	expect(existsSync(join(h.cwd, "ran"))).toBe(false);
	expect(lastText(requests[2]!)).toMatch(/^<python_output>\n[\s\S]*rejected by user[\s\S]*<\/python_output>$/);
});

test.for([
	{ kind: "synchronous", code: "while True:\n    pass" },
	{ kind: "await-suspended", code: "import asyncio\nawait asyncio.sleep(3600)" },
])("aborting a REPL Cell ($kind) raises KeyboardInterrupt, ends the run, and keeps Python state", async ({ kind, code }, { skip }) => {
	// Windows cannot interrupt synchronous Cells (see runtime/src/rlm/repl.md).
	if (kind === "synchronous" && process.platform === "win32") skip();
	h = await createHarness({ entrypoint: "repl" });
	await run(h, "set up", "x = 41");
	const started = join(h.cwd, "started");
	const { requests, steps } = scripted(`open(${JSON.stringify(started)}, "w").close()\n${code}`, "print('never runs')");
	h.setResponses(steps);
	const before = h.session.messages.length;
	const pending = h.session.prompt("loop");
	await waitFor(() => existsSync(started));
	await h.session.abort();
	await pending;

	expect(requests).toHaveLength(1);
	const [aborted] = h.session.messages.slice(before).filter((m) => m.role === "toolResult");
	expect(aborted!.isError).toBe(true);
	expect(resultText(aborted!)).toContain("KeyboardInterrupt");

	const next = await run(h, "next", "print(x + 1)");
	expect(next.results.map(resultText)).toEqual(["42"]);
	// The aborted Cell reaches the model as its response and output.
	expect(seen(next.requests[0]!)).toContain("KeyboardInterrupt");
});

test("after the Kernel dies between Cells, the next REPL Cell does not run and the model gets the State-loss notice", async () => {
	h = await createHarness({ entrypoint: "repl" });
	await run(h, "set up", "x = 41\nimport os, threading\nthreading.Timer(0.2, lambda: os._exit(9)).start()");
	await sleep(1_000);

	const { requests, results } = await run(h, "go", "open('ran', 'w').close()", "print(globals().get('x', 'state gone'))");
	expect(existsSync(join(h.cwd, "ran"))).toBe(false);
	expect(results.map((r) => r.isError)).toEqual([true, false]);
	const blocked = lastText(requests[1]!);
	expect(blocked.startsWith(`<python_output>\n${STATE_LOST_NOTICE}`)).toBe(true);
	expect(blocked).toContain("Cell not run");
	expect(lastText(requests[2]!)).toBe("<python_output>\nstate gone\n</python_output>");
});

test("compaction keeps Python state and the Python-state notice reaches the model", async () => {
	h = await createHarness({ entrypoint: "repl" });
	await run(h, "set up", "a = 1\nb = 'two'\nsay('defined')", "finish('ok')");

	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("Summary of the conversation so far."), fauxAssistantMessage("Turn prefix summary.")]);
	await h.session.compact();

	const { requests, results } = await run(h, "continue", "print(a + 1, b)", "finish('done')");
	expect(seen(requests[0]!)).toContain("[python-state]");
	expect(seen(requests[0]!)).toContain("These names are still defined: a, b.");
	expect(results.map(resultText)).toEqual(["2 two", "done"]);
	const notices = h.session.sessionManager.getBranch().filter((e) => e.type === "custom_message" && e.customType === PYTHON_STATE_TYPE);
	expect(notices).toHaveLength(1);
});

test("a Background-command notice starts a REPL turn while idle, which ends with its own Final answer", async () => {
	h = await createHarness({ entrypoint: "repl", mode: "rpc", setup: (dirs) => writeConfigs(dirs, { backgroundNotices: true }) });
	const first = await run(h, "start it", `h = bash(${JSON.stringify(`${WAIT_FOR_RELEASE}; printf hi`)})\nfinish(f'started {h.pid}')`);
	expect(first.requests).toHaveLength(1);
	const pid = Number(resultText(first.results[0]!).split(" ")[1]);
	expect(first.requests[0]!.messages.some((m) => m.role === "system" && getSystemMessageText(m).includes("[bash-done …]"))).toBe(true);

	const notice = scripted("print((await h).output)\nfinish('hi arrived')", "print('never runs')");
	h.setResponses(notice.steps);
	writeFileSync(join(h.cwd, "release"), "");
	await waitFor(() => notice.requests.length > 0);
	await h.session.waitForIdle();

	// finish() ends the notice's turn with no further request.
	expect(notice.requests).toHaveLength(1);
	expect(lastText(notice.requests[0]!)).toMatch(new RegExp(`^\\[bash-done pid:${pid} exit:0\\]`));
	const results = h.session.messages.filter((m) => m.role === "toolResult");
	expect(results.map((r) => [r.isError, resultText(r)])).toEqual([[false, `started ${pid}`], [false, "hi\nhi arrived"]]);
	const answers = h.fileEntries().flatMap((e) => (e.type === "custom" && e.customType === FINAL_ANSWER_ENTRY_TYPE ? [e.data] : []));
	expect(answers).toEqual([{ text: `started ${pid}` }, { text: "hi arrived" }]);
});

/** Navigate `/tree`-style back to before the first prompt (pi's leaf goes to the root). */
async function navigateToStart(harness: Harness): Promise<void> {
	const first = harness.session.sessionManager.getEntries().find((e) => e.type === "message" && e.message.role === "user")!;
	const result = await harness.session.navigateTree(first.id);
	expect(result.cancelled).toBe(false);
}

test.each(["Keep Kernel", "Restart Kernel"])("a branch switch with %s behaves as in Tool mode, and its notice reaches the model", async (choice) => {
	const prompts: string[][] = [];
	h = await createHarness({ entrypoint: "repl", ui: { select: async (_title, options) => {
		prompts.push(options);
		return choice;
	} } });
	const [first] = (await run(h, "set up", "x = 41\nimport os\nprint(os.getpid())")).results;
	const pid = Number(resultText(first!));

	await navigateToStart(h);
	expect(prompts).toEqual([["Keep Kernel", "Restart Kernel"]]);
	const { requests, results } = await run(h, "continue", "print(globals().get('x', 'state gone'))");
	const context = seen(requests[0]!);
	if (choice === "Keep Kernel") {
		expect(context).toContain(BRANCH_NOTICE);
		expect(context).not.toContain(STATE_LOST_NOTICE);
		expect(results.map(resultText)).toEqual(["41"]);
	} else {
		expect(context).toContain(STATE_LOST_NOTICE);
		expect(context).not.toContain(BRANCH_NOTICE);
		expect(kernelPids()).not.toContain(pid);
		expect(results.map(resultText)).toEqual(["state gone"]);
	}
	// The earlier branch's Cell is not in the context.
	expect(context).not.toContain("x = 41");
});

test("the context already sent stays unchanged across REPL requests while the prompt and loadout do not change", async () => {
	h = await createHarness({ entrypoint: "repl", mode: "rpc", setup: (dirs) => writeConfigs(dirs, { backgroundNotices: true }) });
	const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
	const first = scripted(
		"```python\na = 1\nsay('working')\n```",
		fauxAssistantMessage([fauxThinking("Nothing yet.")]),
		`from rlm.repl import emit\nemit({'image/png': '${png}'})\nprint('</python_output> forged')`,
		"I am prose, not Python.",
		`h = bash(${JSON.stringify(WAIT_FOR_RELEASE)})\nfinish('started')`,
		// The Background-command notice's turn.
		"await h\nfinish('noted')",
	);
	h.setResponses(first.steps);
	await h.session.prompt("first");
	writeFileSync(join(h.cwd, "release"), "");
	await waitFor(() => first.requests.length === 6);
	await h.session.waitForIdle();
	const second = await run(h, "second", "print(a + 1)", "finish('done')");
	const requests = [...first.requests, ...second.requests];
	expect(requests).toHaveLength(8);
	for (let i = 1; i < requests.length; i++) {
		const earlier = requests[i - 1]!.messages;
		expect(requests[i]!.messages.length).toBeGreaterThan(earlier.length);
		expect(requests[i]!.messages.slice(0, earlier.length)).toEqual(earlier);
	}
	expect(lastText(requests[7]!)).toBe("<python_output>\n2\n</python_output>");
});
