import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type ClassifierContext,
	type ClassifierOptions,
	type ClassifierResult,
	type FauxModelDefinition,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	getSystemMessageText,
	type Context,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	type ExtensionContext,
	type ExtensionFactory,
	type ExtensionUIContext,
	type FileEntry,
	type InlineExtension,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { configPaths } from "../src/config.ts";
import piIpython from "../src/index.ts";
import { DEFAULT_PYTHON_VERSION, kernelVenvDir } from "../src/kernel/bootstrap.ts";
import { DEFAULT_PACKAGE_REQUIREMENTS } from "../src/kernel/packages.ts";

export interface HarnessOptions {
	/** Runs before the session starts, e.g. to write config files. */
	setup?: (dirs: { cwd: string; agentDir: string }) => void | Promise<void>;
	/** Bind a UI with these methods (the rest are no-ops); without it the session is headless. */
	ui?: Partial<ExtensionUIContext>;
	/** Defaults to TUI with a bound UI, otherwise print. */
	mode?: ExtensionContext["mode"];
	/** Whether pi trusts project config. Defaults to the SDK setting. */
	projectTrusted?: boolean;
	/** Use this agent dir (kept on dispose) instead of a fresh one. */
	agentDir?: string;
	/** Start the session from these entries (header first), e.g. a previous session's `fileEntries()`. */
	entries?: FileEntry[];
	/** Defaults to `{ type: "session_start", reason: "startup" }`. */
	sessionStartEvent?: { type: "session_start"; reason: "startup" | "reload" | "new" | "resume" | "fork" };
	/** SDK tool allowlist, equivalent to --tools. */
	tools?: string[];
	/** Other extensions loaded after pi-ipython, e.g. ones registering Harness tools. */
	extensions?: InlineExtension[];
	/** Other extensions loaded before pi-ipython. */
	extensionsBefore?: InlineExtension[];
	/** The faux provider's models; the session uses the first. Defaults to faux's single `faux/faux-1`. */
	fauxModels?: FauxModelDefinition[];
	/** The faux provider's API name, for behaviour that depends on the provider's API. */
	fauxApi?: string;
	/** Register the faux classifier `FAUX_CLASSIFIER` with this `input` (default text only). */
	fauxClassifier?: { input?: ("text" | "image")[]; apiKey?: string };
}

/** The faux classifier's `provider/id`, for `modelCalls.classifier`. */
export const FAUX_CLASSIFIER = "faux-classifier/judge";

/** What the faux classifier returns for one call; `stopReason` defaults to `"stop"` and `answers` to none. */
export type FauxClassifierReply = Partial<Pick<ClassifierResult, "answers" | "usage" | "stopReason" | "errorMessage">>;

export interface FauxClassifier {
	/** The context of every call it received, in order. */
	requests: ClassifierContext[];
	/** Answer later calls with `reply`; it may wait, e.g. for `options.signal`. */
	setReply(reply: (context: ClassifierContext, options: ClassifierOptions | undefined) => FauxClassifierReply | Promise<FauxClassifierReply>): void;
}

export interface Harness {
	session: AgentSession;
	resourceLoader: DefaultResourceLoader;
	cwd: string;
	agentDir: string;
	/** The session's header and entries, to start another session from. */
	fileEntries(): FileEntry[];
	/** The faux classifier, with `fauxClassifier` set. */
	classifier: FauxClassifier;
	/** Queue scripted model replies. */
	setResponses(responses: FauxResponseStep[]): void;
	/** Have the model run each code string as one ipython Cell in a single turn; returns the tool results. */
	runCells(...codes: string[]): Promise<ToolResultMessage[]>;
	dispose(): Promise<void>;
}

/** Text the model sees in a tool result. */
export function resultText(message: ToolResultMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** What `harness.context.original("c<n>")` returns for a Cell with this code and result text. */
export function originalText(n: number, code: string, result: string, error = false): string {
	return `<cell id="c${n}" part="code">\n${code}\n</cell>\n<cell id="c${n}" part="result"${error ? ' error="true"' : ""}>\n${result}\n</cell>`;
}

/** Zeroes assistant usage, so pi cannot estimate the context from a provider report after a compaction. */
/** Print about `tokens` tokens: the faux provider estimates one token per four characters. */
export const bulky = (tokens: number) => `print("x" * ${tokens * 4})`;

/** Auto-compaction at the window minus `reserve` tokens; keeps almost nothing so a small session compacts. */
export function autoCompact(harness: Harness, reserve: number, extra: object = {}): void {
	harness.session.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: reserve, keepRecentTokens: 1, ...extra } });
}

export const withoutUsage: ExtensionFactory = (pi) => {
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		return { message: { ...event.message, usage: { ...event.message.usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } } };
	});
};

/** What `runTurns` returns. */
export interface TurnsRun {
	/** The ipython results of the run, in order (read from stored entries, so collapsed ones are included). */
	results: ToolResultMessage[];
	/** The context of every provider request of the prompt, in order; the last follows the last turn. */
	requests: Context[];
}

/**
 * One prompt in which the model takes one turn per item: a Cell, or several Cells called at once in one reply.
 * `onRequest` sees each request as it is sent, e.g. to serialize it before later turns are added.
 */
export async function runTurns(
	harness: Harness,
	turns: readonly (string | readonly string[])[],
	onRequest?: (context: Context) => void,
): Promise<TurnsRun> {
	const requests: Context[] = [];
	const record = (context: Context) => {
		requests.push(context);
		onRequest?.(context);
	};
	harness.setResponses([
		...turns.map((turn) => (context: Context) => {
			record(context);
			return fauxAssistantMessage(
				(typeof turn === "string" ? [turn] : turn).map((code) => fauxToolCall("ipython", { code })),
				{ stopReason: "toolUse" },
			);
		}),
		(context: Context) => {
			record(context);
			return fauxAssistantMessage("done");
		},
	]);
	// The projection drops collapsed messages from `session.messages`, so count stored entries instead.
	const entries = () => harness.session.sessionManager.getEntries();
	const before = entries().length;
	await harness.session.prompt("go");
	const results = entries().slice(before).flatMap((e) =>
		e.type === "message" && e.message.role === "toolResult" ? [e.message] : []);
	return { results, requests };
}

/** Have the model run `code`, abort (Esc) once the file `started` exists, and return the Cell's result. */
export async function runAndAbort(harness: Harness, code: string, started: string): Promise<ToolResultMessage> {
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const before = harness.session.messages.length;
	const run = harness.session.prompt("run it");
	const deadline = Date.now() + 10_000;
	while (!existsSync(started)) {
		if (Date.now() > deadline) throw new Error("Cell did not start");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	await harness.session.abort();
	await run;
	return harness.session.messages.slice(before).find((m): m is ToolResultMessage => m.role === "toolResult")!;
}

export function defaultKernelVenv(): string {
	return kernelVenvDir(DEFAULT_PYTHON_VERSION, DEFAULT_PACKAGE_REQUIREMENTS);
}

export function writeConfigs(dirs: { cwd: string; agentDir: string }, global: unknown, project?: unknown): void {
	const paths = configPaths(dirs.cwd, dirs.agentDir);
	writeFileSync(paths.global, JSON.stringify(global));
	if (project !== undefined) {
		mkdirSync(join(dirs.cwd, ".pi"), { recursive: true });
		writeFileSync(paths.project, JSON.stringify(project));
	}
}

export async function systemPrompt(harness: Harness): Promise<string> {
	let prompt = "";
	harness.setResponses([
		(context) => {
			prompt = getSystemMessageText(context.messages.find((m) => m.role === "system")!);
			return fauxAssistantMessage("hi");
		},
	]);
	await harness.session.prompt("hi");
	return prompt;
}

/** Pids of Kernel processes (`python -m rlm.repl`) that are children of this test process. */
export function kernelPids(): number[] {
	if (process.platform === "win32") {
		const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
			`Get-CimInstance Win32_Process | Where-Object { $_.ParentProcessId -eq ${process.pid} -and ($_.CommandLine -match 'windows-kernel.py|-m rlm.repl') } | ForEach-Object { $_.ProcessId }`],
			{ encoding: "utf8" });
		return output.trim() ? output.trim().split(/\s+/).map(Number) : [];
	}
	const ps = execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], { encoding: "utf8" });
	return ps.split("\n").flatMap((line) => {
		const [pid, ppid, ...args] = line.trim().split(/\s+/);
		return Number(ppid) === process.pid && args.join(" ").includes("-m rlm.repl") ? [Number(pid)] : [];
	});
}

/**
 * pi-ai's faux provider has no classifier: this one is registered through pi's custom-provider API, records what it
 * receives, and answers with the reply set by the test.
 */
function fauxClassifier(): FauxClassifier & { extension(options: NonNullable<HarnessOptions["fauxClassifier"]>): InlineExtension } {
	const requests: ClassifierContext[] = [];
	let reply: Parameters<FauxClassifier["setReply"]>[0] = () => ({});
	const [provider, id] = FAUX_CLASSIFIER.split("/") as [string, string];
	return {
		requests,
		setReply: (next) => { reply = next; },
		extension: ({ input = ["text"], apiKey = "faux" }) => ({
			name: "faux-classifier",
			factory: (pi) => {
				pi.registerProvider(provider, {
					baseUrl: "http://faux-classifier.invalid",
					apiKey,
					models: [{
						type: "classifier",
						id,
						name: "Faux Judge",
						api: "faux-classify",
						input,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 32000,
					}],
					classifiers: {
						"faux-classify": {
							classify: async (model, context, options) => {
								requests.push(context);
								const result = await reply(context, options);
								return {
									api: model.api,
									provider: model.provider,
									model: model.id,
									answers: {},
									stopReason: "stop",
									timestamp: Date.now(),
									...result,
								};
							},
						},
					},
				});
				// Registration refreshes auth asynchronously. Wait before pi-ipython checks the startup snapshot.
				pi.on("session_start", async (_event, ctx) => {
					await ctx.modelRegistry.refresh({ allowNetwork: false });
				});
			},
		}),
	};
}

/**
 * A real pi SDK session with pi-ipython loaded as an inline extension factory and a
 * faux provider playing the model. cwd and agentDir are fresh temp dirs, so no user
 * or project resources leak in.
 */
export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const root = mkdtempSync(join(tmpdir(), "pi-ipython-test-"));
	const cwd = join(root, "work");
	const agentDir = options.agentDir ?? join(root, "agent");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	// The extension finds its global config through pi's agent dir.
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	await options.setup?.({ cwd, agentDir });

	const faux = fauxProvider({ api: options.fauxApi, models: options.fauxModels });
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		refreshOnCreate: false,
	});
	modelRuntime.registerNativeProvider(faux.provider);

	const classifier = fauxClassifier();
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false } });
	if (options.projectTrusted !== undefined) settingsManager.setProjectTrusted(options.projectTrusted);
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		extensionFactories: [
			...(options.fauxClassifier ? [classifier.extension(options.fauxClassifier)] : []),
			...(options.extensionsBefore ?? []),
			{ name: "pi-ipython", factory: piIpython },
			...(options.extensions ?? []),
		].map((extension, i) => typeof extension === "function"
			? { name: `test-extension-${i}`, factory: extension }
			: extension),
	});
	await resourceLoader.reload();

	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model: faux.getModel(),
		thinkingLevel: "off",
		tools: options.tools,
		modelRuntime,
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd, undefined, options.entries),
		sessionStartEvent: options.sessionStartEvent,
	});
	const ui = options.ui;
	await session.bindExtensions({
		uiContext: ui
			? new Proxy(ui, { get: (t, k) => t[k as keyof typeof t] ?? (() => undefined) }) as ExtensionUIContext
			: undefined,
		mode: options.mode ?? (ui ? "tui" : "print"),
	});

	return {
		session,
		resourceLoader,
		cwd,
		agentDir,
		classifier,
		fileEntries: () => [session.sessionManager.getHeader()!, ...session.sessionManager.getEntries()],
		setResponses: (responses) => faux.setResponses(responses),
		async runCells(...codes) {
			const before = session.messages.length;
			faux.setResponses([
				...codes.map((code) => fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" })),
				fauxAssistantMessage("done"),
			]);
			await session.prompt("run the cells");
			return session.messages
				.slice(before)
				.filter((m): m is ToolResultMessage => m.role === "toolResult");
		},
		async dispose() {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			rmSync(root, { recursive: true, force: true });
		},
	};
}

// Harness tools that Bridged-call tests call (bridge/pi-tools.test.ts, bridge/tool-search.test.ts).

export const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** Harness tools for Cells to call: direct and codemode exposure, structured, image, throwing, and hook-blocked ones. */
export const harnessTools: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "echo",
		label: "echo",
		description: "Echo text back.",
		parameters: Type.Object({ text: Type.String() }),
		execute: async (_id, { text }) => ({ content: [{ type: "text", text: `echo: ${text}` }], details: {} }),
	});
	pi.registerTool({
		name: "stats",
		label: "stats",
		description: "Count items.",
		exposure: "codemode",
		promptGuidelines: ["Call stats before listing items."],
		parameters: Type.Object({}),
		outputSchema: Type.Object({ count: Type.Number(), names: Type.Array(Type.String()) }),
		execute: async () => ({
			content: [{ type: "text", text: "2 items" }],
			structuredContent: { count: 2, names: ["a", "b"] },
			details: {},
		}),
	});
	pi.registerTool({
		name: "snapshot",
		label: "snapshot",
		description: "Take screenshots.",
		exposure: "codemode",
		parameters: Type.Object({}),
		execute: async () => ({
			content: [
				{ type: "text", text: "two frames" },
				{ type: "image", data: PNG, mimeType: "image/png" },
				{ type: "image", data: PNG, mimeType: "image/png" },
			],
			details: {},
		}),
	});
	pi.registerTool({
		name: "explode",
		label: "explode",
		description: "Always fails.",
		parameters: Type.Object({}),
		execute: async () => {
			throw new Error("kaboom");
		},
	});
	pi.registerTool({
		name: "guarded",
		label: "guarded",
		description: "Blocked by a hook.",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "guarded ran" }], details: {} }),
	});
	pi.registerTool({
		name: "mcp__docs__lookup",
		label: "lookup",
		description: "Look up a doc page.\nPass the page slug; returns markdown.",
		exposure: "codemode",
		namespace: { name: "mcp__docs", aliases: ["docs"], description: "Docs server.", instructions: "Pass slugs, not titles." },
		parameters: Type.Object({ slug: Type.String({ description: "Page slug" }) }),
		execute: async (_id, { slug }) => ({ content: [{ type: "text", text: `# ${slug}` }], details: {} }),
	});
	pi.on("tool_call", (event) => (event.toolName === "guarded" ? { block: true, reason: "guarded is blocked by policy" } : undefined));
};

export const extensions = [harnessTools, createCodemodeExtension()];

// Kernel processes and their children (index.lifecycle.test.ts, kernel/orphans.test.ts).

export const SPAWN_CHILD = "import os, subprocess, sys\np = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(300)'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n(os.getpid(), p.pid)";

/** Alive and not a zombie. */
export function isAlive(pid: number): boolean {
	try {
		if (process.platform === "win32") {
			return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
				`if (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { 'alive' }`],
				{ encoding: "utf8" }).trim() === "alive";
		}
		const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).trim();
		return stat !== "" && !stat.startsWith("Z");
	} catch {
		return false;
	}
}

export async function waitFor(condition: () => boolean, timeoutMs = 10_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) return false;
		await sleep(100);
	}
	return true;
}

export function pidsOf(text: string): [number, number] {
	const [kernel, child] = text.match(/\d+/g)!.map(Number);
	return [kernel!, child!];
}
