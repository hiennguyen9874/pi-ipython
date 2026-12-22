import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionFactory, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, test } from "vitest";
import { venvPython } from "../../src/kernel/bootstrap.ts";
import { createHarness, defaultKernelVenv, extensions, type Harness, resultText, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

test("a Cell calls direct and codemode-exposure Harness tools, getting text and structured results", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells("(await harness.tool('echo', {'text': 'hi'}), await harness.tool('stats'), await harness.tool('stats', {}))");
	expect(r?.isError).toBe(false);
	expect(resultText(r!)).toBe("('echo: hi', {'count': 2, 'names': ['a', 'b']}, {'count': 2, 'names': ['a', 'b']})");
});

test("the provider request declares only ipython, while bridged direct tools stay callable", async () => {
	h = await createHarness({ extensions });
	const declared: string[][] = [];
	const seeTools = (context: Context) => declared.push(getCurrentTools(context.messages).map((t) => t.name));
	h.setResponses([
		(context: Context) => {
			seeTools(context);
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "await harness.tool('echo', {'text': 'x'})" }), { stopReason: "toolUse" });
		},
		(context: Context) => {
			seeTools(context);
			return fauxAssistantMessage("done");
		},
	]);
	await h.session.prompt("go");
	expect(declared).toEqual([["ipython"], ["ipython"]]);
	const result = h.session.messages.find((m) => m.role === "toolResult");
	expect(result && resultText(result)).toBe("'echo: x'");
});

test("blocked, unknown, invalid, excluded, and throwing calls raise harness.ToolError", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells(
		[
			"async def err(name, args=None):",
			"    try:",
			"        await harness.tool(name, args)",
			"    except harness.ToolError as e:",
			"        return f'{type(e).__module__}.{type(e).__name__} {isinstance(e, RuntimeError)}: {e}'",
			"    return 'no error'",
			"for name, args in [('guarded', {}), ('nope', {}), ('echo', {}), ('read', {'path': 'x'}), ('codemode', {'code': '1'}), ('ipython', {'code': '1'}), ('explode', {})]:",
			"    print(name, '->', await err(name, args))",
		].join("\n"),
	);
	const lines = resultText(r!).split("\n");
	expect(lines[0]).toBe("guarded -> harness.ToolError True: guarded is blocked by policy");
	expect(lines[1]).toBe("nope -> harness.ToolError True: Tool nope not found");
	expect(lines[2]).toMatch(/^echo -> harness\.ToolError True: Validation failed for tool "echo"/);
	expect(lines.slice(-4)).toEqual([
		"read -> harness.ToolError True: Tool read not found",
		"codemode -> harness.ToolError True: Tool codemode not found",
		"ipython -> harness.ToolError True: Tool ipython not found",
		"explode -> harness.ToolError True: kaboom",
	]);
});

/** Two tools whose names differ only in case and punctuation, so a loose spelling fits both, and an `mcp_`-prefixed one. */
const twins: ExtensionFactory = (pi) => {
	for (const name of ["my_tool", "MyTool", "mcp_helper"]) {
		pi.registerTool({
			name,
			label: name,
			description: `The ${name} tool.`,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: `${name} ran` }], details: {} }),
		});
	}
};

const tryLines = (calls: string) => [
	"async def attempt(call):",
	"    try:",
	"        return await call",
	"    except harness.ToolError as e:",
	"        return f'ToolError: {e}'",
	`for label, call in [${calls}]:`,
	"    print(label, '->', await attempt(call))",
].join("\n");

test("harness.tool and harness.describe match names loosely: exact first, one loose match under its real name, never excluded or ambiguous tools", async () => {
	h = await createHarness({ extensions: [...extensions, twins] });
	const [r] = await h.runCells(tryLines([
		"('Echo', harness.tool('Echo', {'text': 'hi'}))",
		"('docs.lookup', harness.tool('docs.lookup', {'slug': 'intro'}))",
		"('describe', harness.describe('MCP__Docs__Lookup'))",
		"('Guarded', harness.tool('Guarded'))",
		"('MyTool', harness.tool('MyTool'))",
		"('my_tool', harness.tool('my_tool'))",
		"('my-tool', harness.tool('my-tool'))",
		"('Read', harness.tool('Read', {'path': 'x'}))",
		"('Code_Mode', harness.tool('Code_Mode', {'code': '1'}))",
		"('IPython', harness.describe('IPython'))",
		"('nope', harness.tool('nope'))",
		"('ech', harness.tool('ech', {'text': 'x'}))",
		"('docs_lookups', harness.describe('docs_lookups'))",
		"('helper', harness.tool('helper'))",
	].join(", ")));
	expect(r?.isError).toBe(false);
	const lines = resultText(r!).split("\n");
	expect(lines[2]).toMatch(/^describe -> \{'name': 'mcp__docs__lookup', /);
	expect([...lines.slice(0, 2), ...lines.slice(3)]).toEqual([
		"Echo -> echo: hi",
		"docs.lookup -> # intro",
		// The hook sees the real name, so the policy still blocks it.
		"Guarded -> ToolError: guarded is blocked by policy",
		"MyTool -> MyTool ran",
		"my_tool -> my_tool ran",
		'my-tool -> ToolError: Tool my-tool matches several tools: `my_tool`, `MyTool`; call one by its exact name. Read their Call contracts with await harness.describe("<name>").',
		"Read -> ToolError: Tool Read not found",
		"Code_Mode -> ToolError: Tool Code_Mode not found",
		"IPython -> ToolError: Tool IPython not found",
		"nope -> ToolError: Tool nope not found",
		'ech -> ToolError: Tool ech not found; did you mean `echo`? Read its Call contract with await harness.describe("echo").',
		'docs_lookups -> ToolError: Tool docs_lookups not found; did you mean `mcp__docs__lookup`? Read its Call contract with await harness.describe("mcp__docs__lookup").',
		// Only MCP's `mcp__` is dropped, so `mcp_helper` is not `helper` spelled loosely.
		'helper -> ToolError: Tool helper not found; did you mean `mcp_helper`? Read its Call contract with await harness.describe("mcp_helper").',
	]);
});

test("with harnessTools.api, lookup hints point at harness.api", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { harnessTools: { api: true } }), extensions: [...extensions, twins] });
	const [r] = await h.runCells(tryLines("('my-tool', harness.tool('my-tool')), ('ech', harness.describe('ech'))"));
	expect(resultText(r!).split("\n")).toEqual([
		'my-tool -> ToolError: Tool my-tool matches several tools: `my_tool`, `MyTool`; call one by its exact name. Read their Call contracts with await harness.api("my_tool", "MyTool").',
		'ech -> ToolError: Tool ech not found; did you mean `echo`? Read its Call contract with await harness.api("echo").',
	]);
});

test("a failed call carries structuredContent as harness.ToolError.result only for tools with an output schema", async () => {
	const failure = { code: 404, missing: ["a"] };
	const failingTools: ExtensionFactory = (pi) => {
		for (const name of ["reject", "loose_reject"]) {
			pi.registerTool({
				name,
				label: name,
				description: "Fail with a structured result.",
				parameters: Type.Object({ text: Type.String() }),
				...(name === "reject" ? { outputSchema: Type.Object({ code: Type.Number(), missing: Type.Array(Type.String()) }) } : {}),
				execute: async () => ({
					content: [{ type: "text", text: `${name} failed` }],
					structuredContent: failure,
					isError: true,
					details: {},
				}),
			});
		}
		pi.on("tool_call", (event) => (event.toolName === "reject" && event.input.text === "block" ? { block: true, reason: "reject is blocked" } : undefined));
	};
	h = await createHarness({ extensions: [...extensions, failingTools] });
	const [r] = await h.runCells([
		"import json",
		"for name, args in [('reject', {'text': 'x'}), ('loose_reject', {'text': 'x'}), ('reject', {'text': 'block'}), ('reject', {}), ('nope', {})]:",
		"    try:",
		"        await harness.tool(name, args)",
		"        print(name, 'no error')",
		"    except harness.ToolError as e:",
		"        print(name, json.dumps(e.result), str(e).split(chr(10))[0])",
		"print(await harness.tool('stats'))",
	].join("\n"));
	expect(r?.isError).toBe(false);
	const lines = resultText(r!).split("\n");
	expect(lines.slice(0, 3)).toEqual([
		`reject ${JSON.stringify(failure).replaceAll(",", ", ").replaceAll(":", ": ")} reject failed`,
		"loose_reject null loose_reject failed",
		"reject null reject is blocked",
	]);
	expect(lines[3]).toMatch(/^reject null Validation failed for tool "reject"/);
	expect(lines.slice(4)).toEqual(["nope null Tool nope not found", "{'count': 2, 'names': ['a', 'b']}"]);
});

test("structured successes preserve JSON values and failed calls carry only dicts", async () => {
	const valueSchema = Type.Union([Type.Null(), Type.Boolean(), Type.Number(), Type.String(), Type.Array(Type.String()), Type.Record(Type.String(), Type.Number())]);
	h = await createHarness({
		extensions: [(pi) => pi.registerTool({
			name: "structured",
			label: "structured",
			description: "Return a JSON value, successfully or as a failure.",
			parameters: Type.Object({ value: valueSchema, fail: Type.Boolean() }),
			outputSchema: valueSchema,
			execute: async (_id, { value, fail }) => ({
				content: [{ type: "text", text: "fallback" }],
				structuredContent: value,
				isError: fail,
				details: {},
			}),
		})],
	});
	const [r] = await h.runCells([
		"for value in [None, False, 0, '', [], {}]:",
		"    print('ok', repr(await harness.tool('structured', {'value': value, 'fail': False})))",
		"    try:",
		"        await harness.tool('structured', {'value': value, 'fail': True})",
		"    except harness.ToolError as e:",
		"        print('error', repr(e.result), str(e))",
	].join("\n"));
	expect(r?.isError).toBe(false);
	expect(resultText(r!).split("\n")).toEqual([
		"ok None", "error None fallback",
		"ok False", "error None fallback",
		"ok 0", "error None fallback",
		"ok ''", "error None fallback",
		"ok []", "error None fallback",
		"ok {}", "error {} fallback",
	]);
});

test.each(["finished", "missing"])("a background call with a %s originating Cell cannot borrow a later Cell's context", async (origin) => {
	const called: string[] = [];
	const observeCalls: ExtensionFactory = (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName === "echo") called.push(event.toolName);
		});
	};
	h = await createHarness({ extensions: [...extensions, observeCalls] });
	const [, stale, current] = await h.runCells(
		[
			"import contextvars",
			"gate = asyncio.Event()",
			"async def late():",
			"    await gate.wait()",
			"    try:",
			"        return await harness.tool('echo', {'text': 'stale'})",
			"    except harness.ToolError as e:",
			"        return f'ToolError {e.result}: {e}'",
			`background = asyncio.create_task(late()${origin === "missing" ? ", context=contextvars.Context()" : ""})`,
		].join("\n"),
		"gate.set()\nprint(await background)",
		"print(await asyncio.gather(harness.tool('echo', {'text': 'one'}), harness.tool('echo', {'text': 'two'})))",
	);
	expect(stale?.isError).toBe(false);
	expect(resultText(stale!)).toBe("ToolError None: Bridged calls are only allowed while their originating Cell runs");
	expect(current?.isError).toBe(false);
	expect(resultText(current!)).toBe("['echo: one', 'echo: two']");
	expect(called).toEqual(["echo", "echo"]);
});

test("harness.tools() lists the callable set live, with first description lines and namespaces", async () => {
	let api: ExtensionAPI | undefined;
	h = await createHarness({ extensions: [...extensions, (pi) => void (api = pi)] });
	const listing = "print(sorted((t['name'], t['description'], t['namespace']) for t in await harness.tools()))";
	const [before] = await h.runCells(listing);
	expect(resultText(before!)).toBe(
		"[('echo', 'Echo text back.', None), ('explode', 'Always fails.', None), ('guarded', 'Blocked by a hook.', None), "
			+ "('mcp__docs__lookup', 'Look up a doc page.', 'mcp__docs'), ('snapshot', 'Take screenshots.', None), ('stats', 'Count items.', None)]",
	);
	api!.registerTool({
		name: "late",
		label: "late",
		description: "Registered after the Kernel started.",
		exposure: "codemode",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "late ran" }], details: {} }),
	});
	const [after, called] = await h.runCells("print([t['name'] for t in await harness.tools() if t['name'] == 'late'])", "await harness.tool('late')");
	expect(resultText(after!)).toBe("['late']");
	expect(resultText(called!)).toBe("'late ran'");
});

test("a direct tool registered during a Cell is discoverable and callable immediately, with its declaration hidden", async () => {
	const registerLate: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "register_late",
			label: "register late",
			description: "Register an initially inactive direct tool.",
			exposure: "codemode",
			parameters: Type.Object({}),
			execute: async () => {
				pi.registerTool({
					name: "late_direct",
					label: "late direct",
					description: "Registered during a Cell.",
					exposure: "direct",
					defaultActive: false,
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "late direct ran" }], details: {} }),
				});
				return { content: [{ type: "text", text: "registered" }], details: {} };
			},
		});
	};
	h = await createHarness({ extensions: [...extensions, registerLate] });
	const declared: string[][] = [];
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", {
			code: [
				"await harness.tool('register_late')",
				"print([t['name'] for t in await harness.tools() if t['name'] == 'late_direct'])",
				"print((await harness.describe('late_direct'))['description'])",
				"print(await harness.tool('late_direct'))",
			].join("\n"),
		}), { stopReason: "toolUse" }),
		(context: Context) => {
			declared.push(getCurrentTools(context.messages).map((t) => t.name));
			return fauxAssistantMessage("done");
		},
	]);
	await h.session.prompt("register and call a tool in one Cell");
	const result = h.session.messages.find((m) => m.role === "toolResult");
	expect(result && resultText(result)).toBe("['late_direct']\nRegistered during a Cell.\nlate direct ran");
	expect(declared).toEqual([["ipython"]]);
});

test("harness.describe() returns the full description and schema; unknown and excluded names raise harness.ToolError", async () => {
	h = await createHarness({ extensions });
	const [described, errors] = await h.runCells(
		"import json\nd = await harness.describe('mcp__docs__lookup')\nprint(json.dumps(d, sort_keys=True))",
		[
			"for name in ['nope', 'read', 'codemode', 'ipython']:",
			"    try:",
			"        await harness.describe(name)",
			"        print(name, 'no error')",
			"    except harness.ToolError as e:",
			"        print(name, '->', e)",
		].join("\n"),
	);
	expect(JSON.parse(resultText(described!))).toEqual({
		name: "mcp__docs__lookup",
		description: "Look up a doc page.\nPass the page slug; returns markdown.",
		namespace: "mcp__docs",
		parameters: {
			type: "object",
			properties: { slug: { type: "string", description: "Page slug" } },
			required: ["slug"],
		},
		guidelines: [],
		returns: "str",
	});
	expect(resultText(errors!).split("\n")).toEqual([
		"nope -> Tool nope not found",
		"read -> Tool read not found",
		"codemode -> Tool codemode not found",
		"ipython -> Tool ipython not found",
	]);
});

test("harness.describe() returns a tool's guidelines and output schema", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells("import json\nd = await harness.describe('stats')\nprint(json.dumps([d['guidelines'], d['returns']]))");
	const [guidelines, returns] = JSON.parse(resultText(r!));
	expect(guidelines).toEqual(["Call stats before listing items."]);
	expect(returns).toMatchObject({
		type: "object",
		properties: { count: { type: "number" }, names: { type: "array", items: { type: "string" } } },
		required: ["count", "names"],
	});
});

test("the description's batched harness.describe example runs as written", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells("names = ['echo', 'stats']\nimport asyncio; ds = await asyncio.gather(*(harness.describe(n) for n in names))\nprint([d['description'] for d in ds])");
	expect(resultText(r!)).toBe("['Echo text back.', 'Count items.']");
});

test("harness.describe_namespace() describes a callable tool's namespace by name or alias; unknown names raise harness.ToolError", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells([
		"import json",
		"print(json.dumps(await harness.describe_namespace('mcp__docs'), sort_keys=True))",
		"print((await harness.describe_namespace('docs'))['name'])",
		"for name in ['nope', 'mcp__docs__lookup']:",
		"    try:",
		"        await harness.describe_namespace(name)",
		"        print(name, 'no error')",
		"    except harness.ToolError as e:",
		"        print(name, '->', e)",
	].join("\n"));
	const lines = resultText(r!).split("\n");
	expect(JSON.parse(lines[0]!)).toEqual({ name: "mcp__docs", description: "Docs server.", instructions: "Pass slugs, not titles." });
	expect(lines.slice(1)).toEqual([
		"mcp__docs",
		"nope -> Namespace nope not found",
		"mcp__docs__lookup -> Namespace mcp__docs__lookup not found",
	]);
});

test("a result with images returns its text plus the omitted-images marker", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells("print(await harness.tool('snapshot'))");
	expect(resultText(r!)).toBe("two frames\n[2 image(s) omitted]");
	expect(r?.content.some((block) => block.type === "image")).toBe(false);
});

test("harness exists in a new Kernel and after a Kernel replacement", async () => {
	h = await createHarness({ extensions });
	const [first, crashed, next] = await h.runCells(
		"await harness.tool('echo', {'text': 'one'})",
		"import os\nos._exit(3)",
		"await harness.tool('echo', {'text': 'two'})",
	);
	expect(resultText(first!)).toBe("'echo: one'");
	expect(crashed?.isError).toBe(true);
	expect(resultText(next!)).toBe("'echo: two'");
});

// A shell script stands in for the project venv's Python, running the test Kernel venv's.
test.skipIf(process.platform === "win32")("harness exists with python.source: project", async () => {
	h = await createHarness({
		extensions,
		setup: ({ cwd }) => {
			mkdirSync(join(cwd, ".venv", "bin"), { recursive: true });
			const python = venvPython(defaultKernelVenv());
			writeFileSync(join(cwd, ".venv", "bin", "python"), `#!/bin/sh\nexec '${python}' "$@"\n`, { mode: 0o755 });
			mkdirSync(join(cwd, ".pi"));
			writeFileSync(join(cwd, ".pi", "pi-ipython.json"), JSON.stringify({ python: { source: "project" } }));
		},
	});
	const [r] = await h.runCells("await harness.tool('echo', {'text': 'project'})");
	expect(resultText(r!)).toBe("'echo: project'");
});

test("harness is left out of the Python-state notice", async () => {
	h = await createHarness({ extensions });
	await h.runCells("a = 1");
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("Summary."), fauxAssistantMessage("Turn prefix summary.")]);
	await h.session.compact();
	let seen = "";
	h.setResponses([
		(context: Context) => {
			seen = JSON.stringify(context.messages);
			return fauxAssistantMessage("done");
		},
	]);
	await h.session.prompt("continue");
	expect(seen).toContain("These names are still defined: a.");
});

/** A Harness tool that waits `ms` (or until aborted) and records each run: started, then how it ended. */
function slowTool() {
	const runs: { text: string; ended?: "done" | "aborted" }[] = [];
	let notifyStarted: () => void = () => undefined;
	const started = new Promise<void>((resolve) => (notifyStarted = resolve));
	const factory: ExtensionFactory = (pi) => {
		pi.registerTool({
			name: "slow",
			label: "slow",
			description: "Wait, then echo.",
			parameters: Type.Object({ text: Type.String(), ms: Type.Number() }),
			execute: async (_id, { text, ms }, signal) => {
				const run: (typeof runs)[number] = { text };
				runs.push(run);
				notifyStarted();
				try {
					await sleep(ms, undefined, { signal });
				} catch (error) {
					run.ended = "aborted";
					throw error;
				}
				run.ended = "done";
				return { content: [{ type: "text", text: `slow: ${text}` }], details: {} };
			},
		});
	};
	return { runs, started, factory };
}

test("aborting a Cell blocked on a slow Harness tool aborts the tool, and the Kernel keeps Python state", async () => {
	const slow = slowTool();
	h = await createHarness({ extensions: [...extensions, slow.factory] });
	await h.runCells("x = 41");
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("ipython", { code: "await harness.tool('slow', {'text': 'never', 'ms': 3600000})" }), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	const before = h.session.messages.length;
	const run = h.session.prompt("call the slow tool");
	await slow.started;
	await h.session.abort();
	await run;
	const aborted = h.session.messages.slice(before).find((m) => m.role === "toolResult");
	expect(slow.runs).toEqual([{ text: "never", ended: "aborted" }]);
	expect(aborted?.isError).toBe(true);
	expect(aborted && resultText(aborted)).toContain("KeyboardInterrupt");

	const [next] = await h.runCells("x + 1");
	expect(next?.isError).toBe(false);
	expect(resultText(next!)).toBe("42");
});

test("a background task calling harness.tool after its Cell returned gets harness.ToolError and the tool never runs", async () => {
	const slow = slowTool();
	h = await createHarness({ extensions: [...extensions, slow.factory] });
	const [first] = await h.runCells(
		[
			"async def late():",
			"    await asyncio.sleep(0.2)",
			"    try:",
			"        return await harness.tool('slow', {'text': 'late', 'ms': 0})",
			"    except harness.ToolError as e:",
			"        return f'ToolError: {e}'",
			"background = asyncio.create_task(late())",
		].join("\n"),
	);
	expect(first?.isError).toBe(false);
	// No Cell is in flight while the task makes its call.
	await sleep(500);
	const [later] = await h.runCells("print(background.done(), await background)");
	expect(resultText(later!)).toBe("True ToolError: Bridged calls are only allowed while their originating Cell runs");
	expect(slow.runs).toEqual([]);
});

test("concurrent Bridged calls in one Cell each return their own result, even when they finish out of order", async () => {
	const slow = slowTool();
	h = await createHarness({ extensions: [...extensions, slow.factory] });
	const [r] = await h.runCells(
		"print(await asyncio.gather(harness.tool('slow', {'text': 'first', 'ms': 300}), harness.tool('slow', {'text': 'second', 'ms': 0}), harness.tool('echo', {'text': 'third'})))",
	);
	expect(r?.isError).toBe(false);
	expect(resultText(r!)).toBe("['slow: first', 'slow: second', 'echo: third']");
	expect(slow.runs.map((run) => run.text)).toEqual(["first", "second"]);
});

test("with confirmEachCell on, a Cell making Bridged calls asks once, not per call", async () => {
	const prompts: string[] = [];
	const ui: Partial<ExtensionUIContext> = {
		confirm: async (_title, message) => {
			prompts.push(message);
			return true;
		},
	};
	h = await createHarness({
		extensions,
		ui,
		setup: ({ cwd }) => {
			mkdirSync(join(cwd, ".pi"));
			writeFileSync(join(cwd, ".pi", "pi-ipython.json"), JSON.stringify({ confirmEachCell: true }));
		},
	});
	const code = "(await harness.tool('echo', {'text': 'a'}), await harness.tool('stats'), await asyncio.gather(harness.tool('echo', {'text': 'b'}), harness.tool('echo', {'text': 'c'})))";
	const [r] = await h.runCells(code);
	expect(resultText(r!)).toBe("('echo: a', {'count': 2, 'names': ['a', 'b']}, ['echo: b', 'echo: c'])");
	expect(prompts).toEqual([code]);
});
