// CLI smoke tests: the real `pi` binary in a subprocess, with REPL mode and a scripted faux provider
// (`fixtures/scripted-provider.ts`), checking what an in-process session cannot see: stdout, and the exit code.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterAll, describe, expect, test } from "vitest";
import type { Reply } from "./fixtures/scripted-provider.ts";

const repo = fileURLToPath(new URL("..", import.meta.url));
const piBin = join(repo, "node_modules/.bin/pi");
const replEntrypoint = join(repo, "src/repl/index.ts");
const scriptedProvider = join(repo, "test/fixtures/scripted-provider.ts");
const mcpServer = join(repo, "test/fixtures/mcp-server.mjs");

interface PiRun {
	exitCode: number | null;
	stdout: Buffer;
	stderr: string;
	/** The messages of each model request, in order. */
	requests: Message[][];
}

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

/** Runs `pi` in print mode (or `--mode json`) with only REPL mode, `builtin:mcp`, and the scripted provider loaded. */
async function runPi(replies: (Reply | string)[], {
	prompts = ["go"], mode = "print", autoCompact, config, history,
}: { prompts?: string[]; mode?: "print" | "json"; autoCompact?: boolean; config?: unknown; history?: Message[] } = {}): Promise<PiRun> {
	const root = mkdtempSync(join(tmpdir(), "pi-ipython-cli-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "work");
	mkdirSync(agentDir);
	mkdirSync(cwd);
	// Tool mode is configured as installed: `-ne` must keep it from loading next to REPL mode.
	writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
		extensions: [join(repo, "src/index.ts")],
		compaction: { enabled: autoCompact },
		retry: { baseDelayMs: 1 },
	}));
	writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({
		autoEnableCodemode: false,
		mcpServers: { docs: { command: process.execPath, args: [mcpServer], exposure: "direct" } },
	}));
	if (config !== undefined) writeFileSync(join(agentDir, "pi-ipython.json"), JSON.stringify(config));
	const script = join(root, "script.json");
	const requestsPath = join(root, "requests.jsonl");
	writeFileSync(script, JSON.stringify(replies.map((reply) => typeof reply === "string" ? { text: reply } : reply)));
	writeFileSync(requestsPath, "");

	let sessionArgs = ["--no-session"];
	if (history) {
		const session = SessionManager.create(cwd, join(root, "sessions"));
		for (const message of history) session.appendMessage(message);
		sessionArgs = ["--session", session.getSessionFile()!];
	}
	const args = [
		...(mode === "json" ? ["--mode", "json"] : ["-p"]),
		"-ne", "-ns", ...sessionArgs, "--offline",
		"-e", "builtin:mcp", "-e", replEntrypoint, "-e", scriptedProvider,
		"--model", "scripted/model", "--thinking", "off",
		...prompts,
	];
	const child = spawn(piBin, args, {
		cwd,
		env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_IPYTHON_SCRIPT: script, PI_IPYTHON_REQUESTS: requestsPath },
		stdio: ["ignore", "pipe", "pipe"],
		signal: AbortSignal.timeout(90_000),
	});
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
	child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
	const exitCode = await new Promise<number | null>((resolve, reject) => {
		child.on("error", reject);
		child.on("close", resolve);
	});
	const requests = readFileSync(requestsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Message[]);
	return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString(), requests };
}

/** The `--mode json` event stream: every stdout line must be one JSON event. */
const jsonEvents = (run: PiRun) => run.stdout.toString().replace(/\n$/, "").split("\n").map((line) => JSON.parse(line) as {
	type: string;
	entry?: { type: string; customType?: string; data?: unknown };
});
const finalAnswers = (run: PiRun) => jsonEvents(run)
	.filter((event) => event.type === "entry_appended" && event.entry?.customType === "ipython_final_answer")
	.map((event) => event.entry!.data);

describe.concurrent("REPL mode from the pi CLI", { timeout: 120_000 }, () => {
	test("pi -p prints exactly the Final answer, with -ne loading REPL mode alone and MCP callable", async () => {
		const run = await runPi([[
			"say('Progress message, not stdout')",
			"print('Cell output, not stdout')",
			"echo = await pi.tool('mcp__docs__echo', {'text': 'hi ✓'})",
			"finish(echo['content'][0]['text'])",
			"print('after finish')",
		].join("\n")]);

		expect(run.stderr).not.toMatch(/cannot be loaded together|Extension error|Failed to load/);
		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toBe("docs: hi ✓\n");
		expect(run.requests).toHaveLength(1);
		const [request] = run.requests;
		expect(getCurrentTools(request!)).toEqual([]);
		const prompt = getSystemMessageText(request!.find((message) => (message.role as string) === "system") as never);
		expect(prompt).toContain("You have no tools.");
	});

	test.for(["print", "json"] as const)("%s mode rejects a resumed session with non-ipython calls", async (mode) => {
		const tool = fauxToolCall("mcp__docs__echo", { text: "hello" });
		const timestamp = Date.now();
		const run = await runPi(["finish('must not run')"], { mode, history: [
			{ role: "user", content: "Say hello", timestamp },
			fauxAssistantMessage(tool, { stopReason: "toolUse" }),
			{ role: "toolResult", toolName: tool.name, toolCallId: tool.id, content: [{ type: "text", text: "docs: hello" }], isError: false, timestamp },
			fauxAssistantMessage("Done"),
		] });
		expect(run.exitCode).toBe(1);
		expect(run.stderr).toMatch(/this session calls tools other than ipython \(mcp__docs__echo\).*Resume it in Tool mode/);
		if (mode === "print") expect(run.stdout.toString()).toBe("");
		else expect(finalAnswers(run)).toEqual([]);
	});

	test("pi -p writes a Final answer larger than the pipe buffer in full", async () => {
		const run = await runPi(["finish('x' * 1_000_000)"]);

		expect(run.stderr).not.toContain("Extension error");
		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toBe(`${"x".repeat(1_000_000)}\n`);
	});

	test("pi -p with several prompts prints only the last one's Final answer", async () => {
		const run = await runPi(["finish('answer a')", "finish('answer b')"], { prompts: ["a", "b"], config: { repl: { maxCellsPerRun: 1 } } });

		expect(run.exitCode).toBe(0);
		expect(run.requests).toHaveLength(2);
		expect(run.stdout.toString()).toBe("answer b\n");
	});

	test.for<[string, (Reply | string)[], Parameters<typeof runPi>[1]?]>([
		["the run ends on a thinking-only response", ["print('Cell output')", { thinking: "Nothing to add." }]],
		["the run ends on an empty text block", [""]],
		["the run ends on whitespace-only text", [" "]],
		["the run ends on a length-stopped response", [{ text: "print('unfinished", stopReason: "length" }]],
		["the response is length-stopped with auto-compaction off", [{ text: "print('unfinished", stopReason: "length" }], { autoCompact: false }],
		["only an earlier prompt got one", ["finish('answer a')", "print('no answer for b')", {}], { prompts: ["a", "b"] }],
	])("pi -p exits 1 with empty stdout when the last user message has no Final answer: %s", async ([, replies, options]) => {
		const run = await runPi(replies, options);
		expect(run.exitCode).toBe(1);
		expect(run.stdout.toString()).toBe("");
	});

	test.for([true, false])("pi -p continues after a length-stopped response with its text and a notice, without running it (auto-compaction %s)", async (autoCompact) => {
		const truncated = "print('unfinished";
		const run = await runPi([{ text: truncated, stopReason: "length" }, "finish('answer')"], { autoCompact });

		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toBe("answer\n");
		expect(run.requests).toHaveLength(2);
		const conversation = run.requests[1]!.filter((message) => (message.role as string) !== "system");
		expect(conversation.slice(1)).toEqual([
			expect.objectContaining({ role: "assistant", content: [{ type: "text", text: truncated }] }),
			expect.objectContaining({ role: "user", content: [{ type: "text", text: expect.stringContaining("cut off by the output-token limit") }] }),
		]);
	});

	test.for<[string, "print" | "json"]>([["print", "print"], ["JSON", "json"]])("%s mode: the third response in a row that cannot run ends the run and exits 1", async ([, mode]) => {
		const run = await runPi([{ thinking: "hmm" }, { text: "x = (", stopReason: "length" }, { text: "print('unfin", stopReason: "length" }, "finish('too late')"], { mode });

		expect(run.exitCode).toBe(1);
		expect(run.requests).toHaveLength(3);
		expect(run.stderr).toContain("3 responses in a row could not run");
		if (mode === "print") expect(run.stdout.toString()).toBe("");
		else expect(finalAnswers(run)).toEqual([]);
	});

	test("pi -p runs up to repl.maxCellsPerRun Cells, so finish() in the last one succeeds", async () => {
		const run = await runPi(["x = 1", "x += 1", "finish(str(x))"], { config: { repl: { maxCellsPerRun: 3 } } });

		expect(run.exitCode).toBe(0);
		expect(run.stdout.toString()).toBe("2\n");
	});

	test.for<[string, "print" | "json"]>([["print", "print"], ["JSON", "json"]])("%s mode: the Cell after repl.maxCellsPerRun does not run, and the run exits 1", async ([, mode]) => {
		const run = await runPi(["x = 1", "x += 1", "finish(str(x))", "finish('never')"], { mode, config: { repl: { maxCellsPerRun: 2 } } });

		expect(run.exitCode).toBe(1);
		expect(run.requests).toHaveLength(3);
		expect(run.stderr).toContain("limit of 2 Cells");
		if (mode === "print") expect(run.stdout.toString()).toBe("");
		else expect(finalAnswers(run)).toEqual([]);
	});

	test("a provider retry does not grant a fresh Cell budget", async () => {
		const run = await runPi(["x = 1", { stopReason: "error", errorMessage: "429 rate limit" }, "finish('too late')"], { config: { repl: { maxCellsPerRun: 1 } } });

		expect(run.requests).toHaveLength(3);
		expect(run.stderr).toContain("limit of 1 Cells");
		expect(run.exitCode).toBe(1);
		expect(run.stdout.toString()).toBe("");
	});

	test("--mode json emits the Final answer entry, and nothing else on stdout", async () => {
		const run = await runPi(["say('working')\nfinish('json answer')"], { mode: "json" });

		expect(run.exitCode).toBe(0);
		expect(finalAnswers(run)).toEqual([{ text: "json answer" }]);
		expect(jsonEvents(run).every((event) => typeof event.type === "string")).toBe(true);
	});

	test("--mode json exits 1 when the last user message has no Final answer", async () => {
		const run = await runPi(["finish('answer a')", "print('no answer for b')", {}], { mode: "json", prompts: ["a", "b"] });

		expect(run.exitCode).toBe(1);
		expect(finalAnswers(run)).toEqual([{ text: "answer a" }]);
	});
});
