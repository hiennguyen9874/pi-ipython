import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { createMcpExtension, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText, writeConfigs } from "../harness.ts";

const server = fileURLToPath(new URL("../fixtures/mcp-server.mjs", import.meta.url));
let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const LIST_INTRO = "Pi tools you can call from Python";
/** Where the `pi` API section starts, right after the registered description. */
const PI_SECTION = "\n\n- `pi`: the session's other tools";
const GATHER_LINE = "\n  - Fan out calls that touch separate files and state: `import asyncio; await asyncio.gather(pi.tool(a, x), pi.tool(b, y))`.\n  - Before first using a tool";

function tool(name: string, description: string, extra: Record<string, unknown> = {}) {
	return {
		name,
		label: name,
		description,
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text" as const, text: `${name} ran` }], details: {} }),
		...extra,
	};
}

/** A direct, a codemode, and a deferred Pi tool. */
const exposures: ExtensionFactory = (pi) => {
	pi.registerTool(tool("echo", "Echo text back.\nSecond line stays out of the list."));
	pi.registerTool(tool("stats", "Count items.", {
		exposure: "codemode",
		namespace: { name: "data", description: "Data helpers." },
	}));
	pi.registerTool(tool("archive", "Search the archive.", { exposure: "deferred" }));
};

/** pi's MCP extension with the test server; default (deferred) exposure unless given. */
function writeMcpConfig(agentDir: string, gate?: string, exposure?: string): void {
	writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({
		autoEnableCodemode: false,
		mcpServers: { docs: { command: process.execPath, args: [server, ...(gate ? [gate] : [])], ...(exposure ? { exposure } : {}) } },
	}));
}

/** MCP whose server lists its tools only once the first Cell is called. */
function gatedMcp(gate: () => string): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", (event) => {
			if (event.toolName === "ipython") writeFileSync(gate(), "ready");
		});
		createMcpExtension({ startupWaitMs: 0 })(pi);
	};
}

/** The `ipython` description in each provider request of one prompt that runs `code` in a Cell. */
async function descriptionsSeen(harness: Harness, code = "1"): Promise<string[]> {
	const seen: string[] = [];
	const describe = (context: Context) => {
		seen.push(getCurrentTools(context.messages).find((t) => t.name === "ipython")!.description);
	};
	harness.setResponses([
		(context: Context) => {
			describe(context);
			return fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
		},
		(context: Context) => {
			describe(context);
			return fauxAssistantMessage("done");
		},
	]);
	await harness.session.prompt("go");
	return seen;
}

/** The description the tool registers, i.e. the description without a tool list. */
function baseDescription(harness: Harness): string {
	return harness.session.getAllTools().find((t) => t.name === "ipython")!.description;
}

test("direct and codemode tools are listed by namespace after the pi section; deferred and default MCP tools are not, and MCP registration leaves it unchanged", async () => {
	let gate = "";
	h = await createHarness({
		setup: ({ agentDir }) => {
			gate = join(agentDir, "mcp-ready");
			writeMcpConfig(agentDir, gate);
		},
		extensions: [exposures, { name: "mcp", builtin: true, factory: gatedMcp(() => gate) }],
	});
	const [before, after] = await descriptionsSeen(h, "print(sorted(t['name'] for t in await pi.tools()))");
	expect(before.startsWith(`${baseDescription(h)}${PI_SECTION}`)).toBe(true);
	expect(before.endsWith([
		"Pi tools you can call from Python with `await pi.tool(name, args)`; `await pi.describe(name)` shows a tool's parameters. This list may be incomplete: `await pi.tools()` lists every callable tool.",
		"- `echo`: Echo text back.",
		"## data\nData helpers.\n- `stats`: Count items.",
	].join("\n\n"))).toBe(true);
	expect(after).toBe(before);
	// The MCP tools registered during the Cell and are callable, just not listed.
	const result = h.session.messages.find((m) => m.role === "toolResult");
	expect(resultText(result!)).toBe("['archive', 'echo', 'mcp__docs__echo', 'mcp__docs__guarded', 'mcp__docs__hidden', 'stats']");
});

test.each(["codemode", "deferred"])("MCP tools with %s exposure (deferred Pi tools) get the pi section but are not listed", async (exposure) => {
	h = await createHarness({
		setup: ({ agentDir }) => writeMcpConfig(agentDir, undefined, exposure),
		extensions: [{ name: "mcp", builtin: true, factory: createMcpExtension() }],
	});
	const seen = await descriptionsSeen(h, "print(len(await pi.tools()))");
	expect(seen[1]!.startsWith(`${baseDescription(h)}${PI_SECTION}`)).toBe(true);
	for (const description of seen) {
		expect(description).not.toContain(LIST_INTRO);
		expect(description).not.toContain("mcp__docs");
	}
	expect(resultText(h.session.messages.find((m) => m.role === "toolResult")!)).toBe("3");
});

test("MCP tools with direct exposure are listed under their server's namespace", async () => {
	h = await createHarness({
		setup: ({ agentDir }) => writeMcpConfig(agentDir, undefined, "direct"),
		extensions: [{ name: "mcp", builtin: true, factory: createMcpExtension() }],
	});
	const [description] = await descriptionsSeen(h);
	expect(description).toContain("## mcp__docs\nDocs server.\n- `mcp__docs__echo`: Docs echo.\n- `mcp__docs__hidden`: Docs hidden.\n- `mcp__docs__guarded`: Docs guarded.");
});

test("tools over the 3000-token budget are dropped round-robin and their namespace is marked", async () => {
	// 30 tools of ~250 tokens per namespace: each namespace gets about the same share of the budget.
	const filler = "x".repeat(1000);
	const many: ExtensionFactory = (pi) => {
		pi.registerTool(tool("plain", "No namespace."));
		for (const ns of ["alpha", "beta"]) {
			for (let i = 0; i < 30; i++) {
				pi.registerTool(tool(`${ns}_${String(i).padStart(2, "0")}`, `${ns} ${filler}`, {
					exposure: "codemode",
					namespace: { name: ns },
				}));
			}
		}
		// A single tool larger than the whole budget.
		pi.registerTool(tool("huge", "y".repeat(13_000), { exposure: "codemode", namespace: { name: "gamma", description: "Big." } }));
	};
	h = await createHarness({ extensions: [many] });
	const [description] = await descriptionsSeen(h);
	const listed = (ns: string) => description!.match(new RegExp(`- \`${ns}_\\d+\``, "g"))?.length ?? 0;
	expect(description).toContain("- `plain`: No namespace.");
	expect(description).toContain("## alpha (some tools not listed)\n- `alpha_");
	expect(description).toContain("## beta (some tools not listed)\n- `beta_");
	expect(description).toContain("## gamma (tools not listed)\nBig.");
	expect(description).not.toContain("- `huge`");
	expect(listed("alpha")).toBeGreaterThan(0);
	expect(Math.abs(listed("alpha") - listed("beta"))).toBeLessThanOrEqual(1);
	expect(listed("alpha") + listed("beta")).toBeLessThan(60);
	// The listed lines stay within the budget of 3000 estimated tokens (4 chars per token).
	const list = description!.slice(description!.indexOf(LIST_INTRO));
	const lines = list.split("\n").filter((line) => line.startsWith("- `"));
	expect(lines.reduce((sum, line) => sum + Math.ceil(line.length / 4), 0)).toBeLessThanOrEqual(3000);
});

test("piTools.list false leaves the list out and keeps the pi section", async () => {
	h = await createHarness({
		setup: ({ cwd }) => {
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "pi-ipython.json"), JSON.stringify({ piTools: { list: false } }));
		},
		extensions: [exposures],
	});
	const [description] = await descriptionsSeen(h);
	expect(description!.startsWith(`${baseDescription(h)}${PI_SECTION}`)).toBe(true);
	expect(description).toContain(GATHER_LINE);
	expect(description).not.toContain(LIST_INTRO);
});

test("an invalid piTools.list is reported and the list stays on", async () => {
	const notices: string[] = [];
	let file = "";
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ agentDir }) => {
			file = join(agentDir, "pi-ipython.json");
			writeFileSync(file, JSON.stringify({ piTools: { list: "no", other: 1 } }));
		},
		extensions: [exposures],
	});
	expect(notices).toEqual([
		`pi-ipython config: ${file}: "piTools.list" must be true or false, got "no"`,
		`pi-ipython config: ${file}: unknown key "piTools.other"`,
	]);
	const [description] = await descriptionsSeen(h);
	expect(description).toContain("- `echo`: Echo text back.");
});

test.each([false, true])("parallelWorkPrompt %s controls the concurrency hint in the pi description", async (enabled) => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { parallelWorkPrompt: !enabled }, { parallelWorkPrompt: enabled }),
		extensions: [exposures],
	});
	const [description] = await descriptionsSeen(h);
	expect(description).toContain(PI_SECTION);
	expect(description!.includes(GATHER_LINE)).toBe(enabled);
	expect(description).toContain("Before first using a tool");
});

test("with no callable Pi tools the description has no list", async () => {
	h = await createHarness();
	const seen = await descriptionsSeen(h);
	expect(seen).toEqual([baseDescription(h), baseDescription(h)]);
	expect(seen[0]).not.toContain(LIST_INTRO);
	expect(seen[0]).not.toContain("asyncio");
});

test("with only deferred MCP tools the description gains the pi section once they register, and no list", async () => {
	let gate = "";
	h = await createHarness({
		setup: ({ agentDir }) => {
			gate = join(agentDir, "mcp-ready");
			writeMcpConfig(agentDir, gate);
		},
		extensions: [{ name: "mcp", builtin: true, factory: gatedMcp(() => gate) }],
	});
	const seen = await descriptionsSeen(h, "print(len(await pi.tools()))");
	expect(seen[0]).toBe(baseDescription(h));
	expect(seen[1]!.startsWith(`${baseDescription(h)}${PI_SECTION}`)).toBe(true);
	expect(seen[1]).not.toContain(LIST_INTRO);
	expect(resultText(h.session.messages.find((m) => m.role === "toolResult")!)).toBe("3");
});


// Compact listing (piTools.compact, #144).

const COMPACT_INTRO = "Pi tools you can call from Python with `await pi.tool(name, args)`, listed compactly: tools without a namespace by name, then one line per namespace with its tool count. This list may be incomplete: `await pi.tools()` lists every callable tool.";
const NAMESPACE_HINT = "List a namespace's tools with `[t for t in await pi.tools() if t[\"namespace\"] == name]`";
const SEARCH_HINT = `${NAMESPACE_HINT}; find matching ones with \`await pi.search(query, namespace=name)\`.`;
const TOOLS_HINT = `${NAMESPACE_HINT}.`;
/** Only in the full (per-tool) listing. */
const FULL_LIST_HINT = "`await pi.describe(name)` shows a tool's parameters";
const DOCS_LINE = "- `mcp__docs` (3 tools): Docs server.";

/** Describes and calls a direct, a codemode, a deferred, and a deferred MCP tool. */
const CONTRACT_CELL = [
	"import json",
	"for n in ['echo', 'stats', 'archive', 'mcp__docs__echo']:",
	"    print(json.dumps(await pi.describe(n), sort_keys=True))",
	"print(await pi.tool('echo'), await pi.tool('stats'), await pi.tool('archive'))",
	"print(json.dumps(await pi.tool('mcp__docs__echo', {'text': 'hi'}), sort_keys=True))",
].join("\n");

test("compact listing: mixed tools get names and namespace lines, deferred MCP namespaces included, with the same calls and Call contracts", async () => {
	const run = async (compact: boolean) => {
		// Gated so the MCP server registers only once the Cell starts, never before the first request.
		let gate = "";
		const harness = await createHarness({
			setup: (dirs) => {
				gate = join(dirs.agentDir, "mcp-ready");
				writeMcpConfig(dirs.agentDir, gate);
				writeConfigs(dirs, { piTools: { compact } });
			},
			extensions: [exposures, { name: "mcp", builtin: true, factory: gatedMcp(() => gate) }],
		});
		h = harness;
		const seen = await descriptionsSeen(harness, CONTRACT_CELL);
		const result = resultText(harness.session.messages.find((m) => m.role === "toolResult")!);
		await harness.dispose();
		h = undefined;
		return { seen, result };
	};
	const full = await run(false);
	const compact = await run(true);
	expect(compact.result).toBe(full.result);
	expect(compact.result).toContain('"name": "mcp__docs__echo"');
	expect(compact.result).toContain("echo ran stats ran archive ran");
	expect(compact.result).toContain("docs: hi");

	const [before, after] = compact.seen;
	expect(before).toContain(PI_SECTION);
	expect(before).toContain("Before first using a tool, call `await pi.describe(name)`");
	expect(before!.endsWith([
		`${COMPACT_INTRO} ${SEARCH_HINT}`,
		"- Tools: `echo`\n- `data` (1 tool): Data helpers.",
	].join("\n\n"))).toBe(true);
	expect(after!.endsWith("- `data` (1 tool): Data helpers.\n" + DOCS_LINE)).toBe(true);
	for (const description of compact.seen) {
		expect(description).not.toContain(FULL_LIST_HINT);
		expect(description).not.toContain("Echo text back");
		expect(description).not.toContain("`stats`");
		expect(description).not.toContain("archive");
		expect(description).not.toContain("mcp__docs__");
	}
});

test("compact listing: only deferred MCP tools get their namespace line once they register", async () => {
	let gate = "";
	h = await createHarness({
		setup: (dirs) => {
			gate = join(dirs.agentDir, "mcp-ready");
			writeMcpConfig(dirs.agentDir, gate);
			writeConfigs(dirs, { piTools: { compact: true } });
		},
		extensions: [{ name: "mcp", builtin: true, factory: gatedMcp(() => gate) }],
	});
	const seen = await descriptionsSeen(h, "print(await pi.tool('mcp__docs__echo', {'text': 'hi'}))");
	expect(seen[0]).toBe(baseDescription(h));
	expect(seen[1]!.startsWith(`${baseDescription(h)}${PI_SECTION}`)).toBe(true);
	expect(seen[1]!.endsWith(`${COMPACT_INTRO} ${SEARCH_HINT}\n\n${DOCS_LINE}`)).toBe(true);
	expect(seen[1]).not.toContain("- Tools:");
	expect(resultText(h.session.messages.find((m) => m.role === "toolResult")!)).toContain("docs: hi");
});

test.each([true, false])("compact listing: entries over the budget are counted, never dropped silently (search %s)", async (search) => {
	const many: ExtensionFactory = (pi) => {
		for (let i = 0; i < 60; i++) {
			const name = `server_${String(i).padStart(2, "0")}`;
			for (const t of ["a", "b"]) {
				pi.registerTool(tool(`${name}_${t}`, "Deferred tool.", {
					exposure: "deferred", namespace: { name, description: `${"x".repeat(200)}\nnot the first line` },
				}));
			}
		}
		for (let i = 0; i < 300; i++) pi.registerTool(tool(`plain_${String(i).padStart(3, "0")}`, "Plain."));
		pi.registerTool(tool("hidden_tool", "Hidden.", { exposure: "hidden", namespace: { name: "secret" } }));
	};
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { piTools: { compact: true, search } }),
		extensions: [many],
	});
	// Discover an omitted namespace's tools through the advertised lookups, get their Call contracts, then call them.
	const cell = [
		"ns = sorted(t['name'] for t in await pi.tools() if t['namespace'] == 'server_59')",
		search ? "found = sorted(t['name'] for t in await pi.search('deferred tool', namespace='server_59'))" : "found = ns",
		"d, p = await pi.describe(found[-1]), await pi.describe('plain_299')",
		"print(len(await pi.tools()), ns, found, d['name'], await pi.tool(d['name']), p['name'], await pi.tool(p['name']))",
	].join("\n");
	const [description] = await descriptionsSeen(h, cell);
	const section = description!.slice(description!.indexOf(COMPACT_INTRO));
	expect(section.length).toBeLessThanOrEqual(4000);
	expect(section.split("\n")[0]).toBe(`${COMPACT_INTRO} ${search ? SEARCH_HINT : TOOLS_HINT}`);
	const namespaces = section.match(/^- `server_\d+` \(2 tools\): x+…$/gm)?.length ?? 0;
	const names = section.match(/`plain_\d+`/g)?.length ?? 0;
	const omitted = section.match(/^(?:(\d+) namespaces? )?(?:and )?(?:(\d+) tools? )?not listed\.$/m);
	expect(omitted).not.toBeNull();
	expect(namespaces).toBeGreaterThan(0);
	expect(namespaces + Number(omitted![1] ?? 0)).toBe(60);
	expect(names + Number(omitted![2] ?? 0)).toBe(300);
	expect(section).not.toContain("not the first line");
	expect(section).not.toContain("secret");
	expect(section).not.toContain("server_59");
	expect(section).not.toContain("plain_299");
	if (!search) expect(description).not.toContain("pi.search");
	expect(resultText(h.session.messages.find((m) => m.role === "toolResult")!)).toBe(
		"420 ['server_59_a', 'server_59_b'] ['server_59_a', 'server_59_b'] server_59_b server_59_b ran plain_299 plain_299 ran",
	);
});

test("compact listing: piTools.list false still leaves the list out", async () => {
	h = await createHarness({
		setup: (dirs) => {
			writeMcpConfig(dirs.agentDir);
			writeConfigs(dirs, { piTools: { compact: true } }, { piTools: { list: false } });
		},
		extensions: [exposures, { name: "mcp", builtin: true, factory: createMcpExtension() }],
	});
	const seen = await descriptionsSeen(h, "print(await pi.tool('echo'), await pi.tool('mcp__docs__echo', {'text': 'hi'}))");
	for (const description of seen) {
		expect(description).toContain(PI_SECTION);
		expect(description).not.toContain(LIST_INTRO);
		expect(description).not.toContain("mcp__docs");
	}
	expect(resultText(h.session.messages.find((m) => m.role === "toolResult")!)).toContain("echo ran");
});

test("an invalid piTools.compact is reported and the full list stays on", async () => {
	const notices: string[] = [];
	let file = "";
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ agentDir }) => {
			file = join(agentDir, "pi-ipython.json");
			writeFileSync(file, JSON.stringify({ piTools: { compact: "yes" } }));
		},
		extensions: [exposures],
	});
	expect(notices).toEqual([`pi-ipython config: ${file}: "piTools.compact" must be true or false, got "yes"`]);
	const [description] = await descriptionsSeen(h);
	expect(description).toContain("- `echo`: Echo text back.");
	expect(description).not.toContain(COMPACT_INTRO);
});


// pi.api in the prompt (piTools.api, #136), alone and with the compact listing (#144).

const API_SECTION = (search: boolean) => [
	"- `pi`: the session's other tools (extension tools such as subagents or MCP servers), callable from Python",
	`  - \`print(await pi.api(*items))\`: Call contracts as Python stubs. An item is a tool name (its whole contract), a namespace such as an MCP server (its tools' signatures, or only their names when it is large)${search ? ", or \`{\"query\": \"what you want to do\", \"namespace\": name}\` to search (\`namespace\` optional)" : ""}; no items lists every callable tool. Ask for everything you need in one call; "…" marks text cut short.`,
	"  - `await pi.tool(name, args: dict | None = None)`: call a tool with its parameters as `args`; returns a dict for tools with an output schema, otherwise text, and raises `pi.ToolError` on failure",
	"  - Fan out calls that touch separate files and state: `import asyncio; await asyncio.gather(pi.tool(a, x), pi.tool(b, y))`.",
	"  - Before first using a tool, read its Call contract with `print(await pi.api(name))`; batch every name you need in that call.",
].join("\n");
const API_LIST_INTRO = "Pi tools you can call from Python with `await pi.tool(name, args)`; `await pi.api(name)` shows a tool's Call contract. This list may be incomplete: `await pi.api()` lists every callable tool.";
const API_COMPACT_INTRO = "Pi tools you can call from Python with `await pi.tool(name, args)`, listed compactly: tools without a namespace by name, then one line per namespace with its tool count. This list may be incomplete: `await pi.api()` lists every callable tool.";
const API_NAMESPACE_HINT = (search: boolean) => "`await pi.api(name)` with a namespace's name shows its tools"
	+ (search ? "; `await pi.api({\"query\": query, \"namespace\": name})` finds matching ones." : ".");
/** The discovery calls piTools.api replaces in the prompt; they stay callable. */
const LEGACY_CALLS = ["pi.tools(", "pi.search(", "pi.describe(", "pi.describe_namespace("];

test.each([true, false])("piTools.api teaches pi.api in place of the separate discovery calls, with the full listing (search %s)", async (search) => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { piTools: { api: true, search } }), extensions: [exposures] });
	const [description] = await descriptionsSeen(h);
	expect(description).toBe([
		baseDescription(h),
		API_SECTION(search),
		API_LIST_INTRO,
		"- `echo`: Echo text back.",
		"## data\nData helpers.\n- `stats`: Count items.",
	].join("\n\n"));
	for (const call of LEGACY_CALLS) expect(description).not.toContain(call);
});

/** Gets Call contracts and makes calls through pi.api and the legacy calls alike, for every listing configuration. */
const API_CELL = [
	"import json",
	"print(await pi.api('echo', 'stats', 'archive', 'mcp__docs'))",
	"for n in ['echo', 'stats', 'archive', 'mcp__docs__echo']:",
	"    print(json.dumps(await pi.describe(n), sort_keys=True))",
	"print(await pi.tool('echo'), await pi.tool('stats'), await pi.tool('archive'))",
	"print(json.dumps(await pi.tool('mcp__docs__echo', {'text': 'hi'}), sort_keys=True))",
].join("\n");

test("piTools.api with piTools.compact: the compact listing points at pi.api; contracts and calls match every other configuration", async () => {
	const run = async (piTools: { compact: boolean; api: boolean }) => {
		let gate = "";
		const harness = await createHarness({
			setup: (dirs) => {
				gate = join(dirs.agentDir, "mcp-ready");
				writeMcpConfig(dirs.agentDir, gate);
				writeConfigs(dirs, { piTools });
			},
			extensions: [exposures, { name: "mcp", builtin: true, factory: gatedMcp(() => gate) }],
		});
		h = harness;
		const seen = await descriptionsSeen(harness, API_CELL);
		const result = resultText(harness.session.messages.find((m) => m.role === "toolResult")!);
		const base = baseDescription(harness);
		await harness.dispose();
		h = undefined;
		return { seen, result, base };
	};
	const baseline = await run({ compact: false, api: false });
	const runs = [await run({ compact: true, api: false }), await run({ compact: false, api: true }), await run({ compact: true, api: true })];
	for (const { result } of runs) expect(result).toBe(baseline.result);
	expect(baseline.result).toContain("async def mcp__docs__echo(text: str) -> {\"content\": list[McpContent]");
	expect(baseline.result.match(/^McpContent = \{/gm)).toHaveLength(1);
	expect(baseline.result).toContain("async def archive() -> str:");
	expect(baseline.result).toContain("echo ran stats ran archive ran");

	const { seen: [before, after], base } = runs[2]!;
	expect(before).toBe([
		base,
		API_SECTION(true),
		`${API_COMPACT_INTRO} ${API_NAMESPACE_HINT(true)}`,
		"- Tools: `echo`\n- `data` (1 tool): Data helpers.",
	].join("\n\n"));
	expect(after).toBe(`${before}\n${DOCS_LINE}`);
	for (const description of runs[2]!.seen) {
		for (const call of LEGACY_CALLS) expect(description).not.toContain(call);
		expect(description).not.toContain("mcp__docs__");
	}
});

test.each([true, false])("piTools.api with piTools.compact: an omitted namespace is found and described through pi.api (search %s)", async (search) => {
	const many: ExtensionFactory = (pi) => {
		for (let i = 0; i < 60; i++) {
			const name = `server_${String(i).padStart(2, "0")}`;
			for (const t of ["a", "b"]) {
				pi.registerTool(tool(`${name}_${t}`, "Deferred tool.", {
					exposure: "deferred", namespace: { name, description: `${"x".repeat(200)}\nnot the first line` },
				}));
			}
		}
		for (let i = 0; i < 300; i++) pi.registerTool(tool(`plain_${String(i).padStart(3, "0")}`, "Plain."));
	};
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { piTools: { compact: true, api: true, search } }), extensions: [many] });
	const cell = [
		"index = await pi.api()",
		"print('server_59_b' in index, 'plain_299' in index, 'Cut at' in index)",
		search
			? "found = await pi.api({'query': 'deferred tool', 'namespace': 'server_59'})"
			: "found = await pi.api('server_59')",
		"print('async def server_59_a() -> str:' in found, 'async def server_59_b() -> str:' in found)",
		"print(await pi.tool('server_59_b'), await pi.tool('plain_299'))",
	].join("\n");
	const [description] = await descriptionsSeen(h, cell);
	const section = description!.slice(description!.indexOf(API_COMPACT_INTRO));
	expect(section.split("\n")[0]).toBe(`${API_COMPACT_INTRO} ${API_NAMESPACE_HINT(search)}`);
	expect(section).toMatch(/^\d+ namespaces? and \d+ tools? not listed\.$/m);
	expect(section).not.toContain("server_59");
	expect(section).not.toContain("plain_299");
	for (const call of LEGACY_CALLS) expect(description).not.toContain(call);
	if (!search) expect(description).not.toContain("query");
	expect(resultText(h.session.messages.find((m) => m.role === "toolResult")!)).toBe("True True False\nTrue True\nserver_59_b ran plain_299 ran");
});
