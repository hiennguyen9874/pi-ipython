import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	type ExtensionUIContext,
	type FileEntry,
	type InlineExtension,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { configPaths } from "../src/config.ts";
import piIpython from "../src/index.ts";
import piIpythonRepl from "../src/repl/index.ts";
import { DEFAULT_PYTHON_VERSION, kernelVenvDir } from "../src/kernel/bootstrap.ts";
import { DEFAULT_PACKAGE_REQUIREMENTS } from "../src/kernel/packages.ts";

export interface HarnessOptions {
	/** Which pi-ipython entrypoint to load. Defaults to Tool mode. */
	entrypoint?: "tool" | "repl";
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
	/** Other extensions loaded after pi-ipython, e.g. ones registering Pi tools. */
	extensions?: InlineExtension[];
	/** Other extensions loaded before pi-ipython. */
	extensionsBefore?: InlineExtension[];
	/** The faux provider's models; the session uses the first. Defaults to faux's single `faux/faux-1`. */
	fauxModels?: FauxModelDefinition[];
	/** Register the faux classifier `FAUX_CLASSIFIER` with this `input` (default text only). */
	fauxClassifier?: { input?: ("text" | "image")[]; apiKey?: string };
}

/**
 * Ends a REPL mode run: every plain response is a Cell, so the run goes on until a response that is not one.
 * An error response is never retried or turned into a Cell.
 */
export const endOfScript = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "end of faux script" });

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
	/** REPL mode: have the model write each text as a plain response in a single run; returns the tool results. */
	runResponses(...texts: string[]): Promise<ToolResultMessage[]>;
	dispose(): Promise<void>;
}

/** Text the model sees in a tool result. */
export function resultText(message: ToolResultMessage): string {
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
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

	const faux = fauxProvider(options.fauxModels && { models: options.fauxModels });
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
			options.entrypoint === "repl" ? { name: "pi-ipython-repl", factory: piIpythonRepl } : { name: "pi-ipython", factory: piIpython },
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
		// REPL print mode owns process stdout and the exit code. Exercise it only in subprocess tests.
		mode: options.mode ?? (ui ? "tui" : options.entrypoint === "repl" ? "rpc" : "print"),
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
		async runResponses(...texts) {
			const before = session.messages.length;
			faux.setResponses([...texts.map((text) => fauxAssistantMessage(text)), endOfScript()]);
			await session.prompt("run the responses");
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
