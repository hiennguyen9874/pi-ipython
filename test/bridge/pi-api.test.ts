import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { API_CALL_LINE, API_CUT_LINE, API_NAMESPACE_BUDGET, API_RESULT_CHARS } from "../../src/bridge/pi-api.ts";
import { createHarness, extensions, type Harness, resultText, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const STATS = [
	'async def harness.tools.stats() -> {"count": float, "names": list[str]}:',
	'    """Count items.',
	"",
	"    Guidelines:",
	"    - Call stats before listing items.",
	'    """',
].join("\n");
const DOCS_HEADER = "# mcp__docs: Docs server.\n# Pass slugs, not titles.";
const LOOKUP = [
	"async def harness.tools.docs.lookup(slug: str) -> str:",
	'    """Look up a doc page.',
	"    Pass the page slug; returns markdown.",
	"",
	"    slug: Page slug",
	'    """',
].join("\n");

test("harness.api() answers tool names, namespaces, searches, and loose spellings in one call, in argument order", async () => {
	h = await createHarness({ extensions });
	const [answer, index, shown] = await h.runCells(
		"print(await harness.api('stats', ['docs', {'query': 'screenshot'}], 'docs.lookup', 'nothing_matches_zzz'))",
		"x = await harness.api()\nprint(type(x).__name__, isinstance(x, str))\nprint(x)",
		"await harness.api('echo')",
	);
	expect(resultText(answer!)).toBe([
		API_CALL_LINE,
		STATS,
		`${DOCS_HEADER}\n${LOOKUP}`,
		'# best matches for "screenshot"\nasync def harness.tools.snapshot() -> str:\n    """Take screenshots."""',
		// The namespace header is shown once per answer.
		LOOKUP,
		'# no namespace or tool named "nothing_matches_zzz", and nothing matches it',
	].join("\n\n"));
	expect(resultText(index!)).toBe([
		"ApiText True",
		'# Every callable Harness tool. harness.api("<tool>") shows its Call contract; harness.api("<namespace>") a namespace\'s tools.',
		"Tools: echo, stats, snapshot, explode, guarded",
		"# mcp__docs (1 tool): Docs server.",
		"mcp__docs__lookup",
	].join("\n"));
	// A Cell's last expression shows the text itself, not its repr.
	expect(resultText(shown!)).toBe(`${API_CALL_LINE}\n\nasync def harness.tools.echo(text: str) -> str:\n    """Echo text back."""`);
});

/** A tool whose schemas use most JSON-schema constructs, and one with keys that are not Python identifiers. */
const schemas: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: "find-pages",
		label: "find-pages",
		description: "Find pages. Matches titles first.\nSecond line.",
		exposure: "codemode",
		promptGuidelines: ["Narrow with range."],
		parameters: {
			type: "object",
			$defs: {
				Range: { type: "object", properties: { from: { type: "integer" }, to: { type: "integer" } }, required: ["from"] },
				Node: { type: "object", properties: { child: { $ref: "#/$defs/Node" } } },
			},
			properties: {
				limit: { type: "integer", default: 10, description: "Most results." },
				query: { type: "string", description: "Words to find." },
				mode: { enum: ["fast", "exact", null] },
				tags: { type: "array", items: { type: "string" } },
				range: { $ref: "#/$defs/Range", description: "Page range." },
				node: { $ref: "#/$defs/Node" },
				either: { anyOf: [{ type: "string" }, { type: "number" }] },
				meta: { type: "object", additionalProperties: { type: "boolean" } },
				odd: { not: { type: "string" } },
				both: { allOf: [{ type: "object", properties: { a: { type: "string" } }, required: ["a"] }, { properties: { b: { type: "boolean", default: false } } }] },
				flag: { const: true },
				pair: { type: "array", prefixItems: [{ type: "string" }, { type: "integer" }] },
			},
			required: ["query"],
		} as never,
		outputSchema: {
			type: "object",
			properties: {
				pages: {
					type: "array",
					items: {
						type: "object",
						properties: {
							slug: { type: "string", description: "Page slug." },
							deep: { type: "object", properties: { deeper: { type: "object", properties: { x: { type: "string" } } } } },
						},
					},
				},
			},
			required: ["pages"],
		} as never,
		execute: async () => ({ content: [{ type: "text", text: "ok" }], structuredContent: { pages: [] }, details: {} }),
	});
	pi.registerTool({
		name: "weird",
		label: "weird",
		description: "Weird keys.",
		exposure: "codemode",
		parameters: { type: "object", properties: { "my-key": { type: "string" }, class: { type: "integer" } }, required: ["my-key"] } as never,
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
};

test("harness.api() derives Python stubs from JSON schemas: required first, defaults, unions, nested objects, and Any for what it cannot show", async () => {
	h = await createHarness({ extensions: [schemas] });
	const [full, hit] = await h.runCells("print(await harness.api('find-pages', 'weird'))", "print(await harness.api({'query': 'pages titles', 'limit': 1}))");
	const signature = (returns: string) => [
		'async def harness.tools.find_pages(query: str, limit: int = 10, mode: Literal["fast", "exact"] | None = ..., tags: list[str] = ...,',
		' range: {"from": int, "to": int = ...} = ..., node: {"child": Any = ...} = ..., either: str | float = ...,',
		' meta: dict[str, bool] = ..., odd: Any = ..., both: {"a": str, "b": bool = False} = ..., flag: Literal[True] = ...,',
		` pair: list = ...) -> ${returns}:`,
	].join("");
	expect(resultText(full!)).toBe([
		API_CALL_LINE,
		[
			signature('{"pages": list[{"slug": str = ..., "deep": {"deeper": {"x": str = ...} = ...} = ...}]}'),
			'    """Find pages. Matches titles first.',
			"    Second line.",
			"",
			"    query: Words to find",
			"    limit: Most results",
			"    range: Page range",
			"",
			"    Returns:",
			"      pages[].slug: Page slug",
			"",
			"    Guidelines:",
			"    - Narrow with range.",
			'    """',
		].join("\n"),
		'async def harness.tools.weird(args: {"my-key": str, "class": int = ...}, /) -> str:\n    """Weird keys."""',
	].join("\n\n"));
	// A search hit outlines the return type two levels deep and leaves guidelines to the whole Call contract.
	expect(resultText(hit!)).toBe([
		API_CALL_LINE,
		[
			'# best matches for "pages titles"',
			signature('{"pages": list[{"slug": str = ..., "deep": {…} = ...}]}'),
			'    """Find pages. Matches titles first.',
			"    Second line.",
			"",
			"    query: Words to find",
			"    limit: Most results",
			"    range: Page range",
			'    """',
		].join("\n"),
	].join("\n\n"));
});

/** Arguments composed with `allOf` and `anyOf`, or required without a property: a stub never hides a required argument. */
const composed: ExtensionFactory = (pi) => {
	const add = (name: string, parameters: unknown) => pi.registerTool({
		name,
		label: name,
		description: "Composed arguments.",
		exposure: "codemode",
		parameters: parameters as never,
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
	add("folders", {
		type: "object",
		$defs: { Depth: { properties: { depth: { type: "integer", default: 1 } } } },
		allOf: [{ properties: { folder: { type: "string", description: "Folder path." } }, required: ["folder"] }, { $ref: "#/$defs/Depth" }],
	});
	add("either_id", { type: "object", properties: { id: { type: "string" }, slug: { type: "string" } }, anyOf: [{ required: ["id"] }, { required: ["slug"] }] });
	add("bare", { type: "object", required: ["token"], additionalProperties: { type: "string" } });
	add("guessless", { type: "object", allOf: [{ properties: { a: { type: "string" } } }, { not: { required: ["a"] } }] });
};

test("harness.api() stubs keep required arguments from allOf, anyOf, and required names without a property", async () => {
	h = await createHarness({ extensions: [composed] });
	const [full, hits] = await h.runCells(
		"print(await harness.api('folders', 'either_id', 'bare', 'guessless'))",
		"print('\\n'.join(l for l in (await harness.api({'query': 'composed arguments', 'limit': 4})).splitlines() if not l.startswith(('async def', ' ', '#'))))",
	);
	expect(resultText(full!)).toBe([
		API_CALL_LINE,
		'async def harness.tools.folders(folder: str, depth: int = 1) -> str:\n    """Composed arguments.\n\n    folder: Folder path\n    """',
		'async def harness.tools.either_id(args: {"id": str, "slug": str = ...} | {"slug": str, "id": str = ...}, /) -> str:\n    """Composed arguments."""',
		'async def harness.tools.bare(token: str, **kwargs: str) -> str:\n    """Composed arguments."""',
		'async def harness.tools.guessless(args: Any, /) -> str:\n    """Composed arguments."""',
	].join("\n\n"));
	// Past the first two hits, one line each with the same arguments.
	const briefs = resultText(hits!).split("\n").filter(Boolean);
	expect(briefs).toHaveLength(2);
	for (const line of briefs) {
		expect(["folders(folder, depth=...)", "either_id(args, /)", "bare(token)", "guessless(args, /)"].map((call) => `${call}  # Composed arguments.`)).toContain(line);
	}
});

/** `medium`: 30 tools too long to show whole but short enough as first sentences; `big`: 120 tools, too many for either. */
const namespaces: ExtensionFactory = (pi) => {
	const add = (ns: string, i: number, instructions?: string) => pi.registerTool({
		name: `${ns}__t${String(i).padStart(3, "0")}`,
		label: ns,
		description: `Tool ${i} of ${ns} handles invoices. ${"More detail follows here. ".repeat(12)}`,
		exposure: "deferred",
		namespace: { name: ns, description: `${ns} server.`, ...(instructions ? { instructions } : {}) },
		parameters: { type: "object", properties: { id: { type: "string", description: "x".repeat(200) } }, required: ["id"] } as never,
		execute: async () => ({ content: [{ type: "text", text: `${ns} ${i} ran` }], details: {} }),
	});
	for (let i = 0; i < 30; i++) add("medium", i, "Use ids.\nNever names.");
	for (let i = 0; i < 120; i++) add("big", i);
};

test("harness.api() collapses a namespace to first sentences, then to names past the budget, and cuts a long answer", async () => {
	h = await createHarness({ extensions: [namespaces] });
	const [medium, big, search, cut] = await h.runCells(
		"print(await harness.api('medium'))",
		"print(await harness.api('big'))",
		"print(await harness.api({'query': 'invoices', 'namespace': 'big', 'limit': 3}))",
		`r = await harness.api(*[f'{ns}__t{i:03}' for ns in ['medium', 'big'] for i in range(30)])\nprint(len(r), r.startswith(${JSON.stringify(`${API_CUT_LINE}\n${API_CALL_LINE}\n`)}), repr(r[-1]))`,
	);
	const mediumText = resultText(medium!);
	expect(mediumText.startsWith([
		API_CALL_LINE,
		"",
		"# medium: medium server.",
		"# Use ids.",
		"# Never names.",
		"async def harness.tools.medium.t000(id: str) -> str:",
		'    """Tool 0 of medium handles invoices. …"""',
		"",
		"async def harness.tools.medium.t001(id: str) -> str:",
	].join("\n"))).toBe(true);
	expect(mediumText.match(/^async def harness\.tools\.medium\.t\d+/gm)).toHaveLength(30);
	expect(mediumText.length).toBeLessThanOrEqual(API_CALL_LINE.length + 2 + API_NAMESPACE_BUDGET);

	const names = Array.from({ length: 120 }, (_, i) => `big__t${String(i).padStart(3, "0")}`);
	expect(resultText(big!)).toBe([
		"# big: big server.",
		'# 120 tools; Call contracts of several at once: harness.api("big__t000", "big__t001"); search: harness.api({"query": "what you want to do", "namespace": "big"})',
		names.join(", "),
	].join("\n"));

	const lines = resultText(search!).split("\n");
	expect(lines[2]).toBe('# best matches for "invoices" in big');
	expect(lines[3]).toBe("# big: big server.");
	expect(lines.filter((line) => line.startsWith("async def harness.tools.big.t"))).toHaveLength(2);
	expect(lines.at(-2)).toMatch(/^big__t\d{3}\(id\)  # Tool \d+ of big handles invoices\.$/);
	expect(lines.at(-1)).toBe('# whole Call contracts: harness.api("<name>", ...)');

	// The cut line leads; the whole answer, "…" last, is at most API_RESULT_CHARS (trailing whitespace is trimmed before "…").
	const [length, leads, last] = resultText(cut!).split(" ");
	expect(Number(length)).toBeLessThanOrEqual(API_RESULT_CHARS);
	expect(Number(length)).toBeGreaterThan(API_RESULT_CHARS - 10);
	expect([leads, last]).toEqual(["True", "'…'"]);
});

/** 30 namespaces of 40 tools: their names together are too long for one answer. */
const crowded: ExtensionFactory = (pi) => {
	for (let n = 0; n < 30; n++) {
		const ns = `ns${String(n).padStart(2, "0")}`;
		for (let i = 0; i < 40; i++) {
			pi.registerTool({
				name: `${ns}__a_fairly_long_tool_name_number_${String(i).padStart(3, "0")}`,
				label: ns,
				description: "Crowded tool.",
				exposure: "deferred",
				namespace: { name: ns, description: `${ns} server.` },
				parameters: { type: "object", properties: {} } as never,
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			});
		}
	}
	pi.registerTool({
		name: "plain",
		label: "plain",
		description: "Plain tool.",
		parameters: { type: "object", properties: {} } as never,
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	});
};

test("harness.api() with no items lists every namespace, without its tools' names when they do not fit one answer", async () => {
	h = await createHarness({ extensions: [crowded] });
	const [r] = await h.runCells([
		"index = await harness.api()",
		"print(len(index) <= 20000, 'Cut at' in index, '__a_fairly' in index)",
		"print('\\n'.join(index.splitlines()[:4]))",
		"print(index.splitlines()[-1])",
		"ns = await harness.api('ns29')",
		"print(all(f'ns29.a_fairly_long_tool_name_number_{i:03}' in ns for i in range(40)), 'Cut at' in ns)",
	].join("\n"));
	expect(resultText(r!)).toBe([
		"True False False",
		'# Every callable Harness tool; namespaces with their tool count, too many to name here. harness.api("<namespace>") names a namespace\'s tools; harness.api("<tool>") shows a Call contract.',
		"Tools: plain",
		"# ns00 (40 tools): ns00 server.",
		"# ns01 (40 tools): ns01 server.",
		"# ns29 (40 tools): ns29 server.",
		"True False",
	].join("\n"));
});

test("harness.api() searches a namespace small enough to show whole by showing it, saying so, unless the search has a limit", async () => {
	h = await createHarness({ extensions });
	const [whole, none, ranked] = await h.runCells(
		"print(await harness.api({'query': 'zzz', 'namespace': 'docs'}))",
		"print(await harness.api({'query': 'zzz', 'namespace': 'docs', 'limit': 1}))",
		"print(await harness.api({'query': 'page', 'namespace': 'docs', 'limit': 1}))",
	);
	expect(resultText(whole!)).toBe([
		API_CALL_LINE,
		'# docs is small, so all of its tools rather than matches for "zzz"; with "limit", only the best matches',
		`${DOCS_HEADER}\n${LOOKUP}`,
	].join("\n\n"));
	expect(resultText(none!)).toBe('# nothing matches "zzz" in docs');
	expect(resultText(ranked!)).toBe(`${API_CALL_LINE}\n\n# best matches for "page" in docs\n${DOCS_HEADER}\n${LOOKUP}`);
});

test("with harnessTools.search false, harness.api() still answers names, namespaces, and the index, and never searches", async () => {
	h = await createHarness({ extensions, setup: (dirs) => writeConfigs(dirs, { harnessTools: { search: false } }) });
	const [r] = await h.runCells([
		"print(await harness.api({'query': 'screenshot'}, 'zzz_unknown', {'query': 'page', 'namespace': 'docs'}, 'stats'))",
		"print(len(await harness.tools()), (await harness.api()).splitlines()[1])",
		"try:\n    await harness.search('x')\nexcept harness.ToolError as e:\n    print(e)",
	].join("\n"));
	expect(resultText(r!)).toBe([
		API_CALL_LINE,
		"# search is turned off (harnessTools.search: false); harness.api() lists every callable tool",
		'# no namespace or tool named "zzz_unknown"; harness.api() lists every callable tool',
		'# search is turned off (harnessTools.search: false); showing namespace "docs"',
		`${DOCS_HEADER}\n${LOOKUP}`,
		`${STATS}\n6 Tools: echo, stats, snapshot, explode, guarded\nharness.search is turned off (harnessTools.search: false)`,
	].join("\n\n"));
});

test("harness.api() accepts the loose spellings a call accepts, without needing search", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { harnessTools: { search: false } }), extensions });
	const [r] = await h.runCells("for n in ['Docs_Lookup', 'DocsLookup', 'MCP__Docs__Lookup']:\n    print(await harness.api(n))");
	expect(resultText(r!)).toBe(Array(3).fill(`${API_CALL_LINE}\n\n${DOCS_HEADER}\n${LOOKUP}`).join("\n"));
});

test("harness.api() rejects items it cannot read before asking the host", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells([
		"for items in [('',), (3,), ({},), ({'query': 'x', 'other': 1},), ({'query': 3},), ({'namespace': 'docs', 'limit': 0},), ({'query': 'x', 'limit': True},)]:",
		"    try:",
		"        await harness.api(*items)",
		"        print(items, 'no error')",
		"    except TypeError as e:",
		"        print(e)",
	].join("\n"));
	expect(resultText(r!).split("\n")).toEqual([
		"api() items must be non-empty str",
		"api() items must be str or dict, got int",
		"api() dict items need a non-empty query or namespace",
		"api() dict items take query, namespace and limit, got ['other']",
		"query must be a str or None, got int",
		"limit must be a positive int, got 0",
		"limit must be a positive int, got True",
	]);
});
