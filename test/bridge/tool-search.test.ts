import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, test } from "vitest";
import { createHarness, extensions, type Harness, harnessTools, resultText } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

test("harness.search() ranks callable tools by description words and name, capped by limit; bad queries raise", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells([
		"import json",
		"print(json.dumps(await harness.search('screenshots')))",
		"print([t['name'] for t in await harness.search('page slug markdown')])",
		"print([t['name'] for t in await harness.search('lookup')])",
		"print(len(await harness.search('echo count screenshots fails blocked', limit=2)))",
		"print(await harness.search('zzz unmatched'))",
		"print([t['name'] for t in await harness.search('read file')])",
		"for args in [('',), ('   ',), (None,), (3,), ('echo', 0), ('echo', True)]:",
		"    try:",
		"        await harness.search(*args)",
		"        print(args, 'no error')",
		"    except (TypeError, ValueError) as e:",
		"        print(type(e).__name__, e)",
	].join("\n"));
	expect(r?.isError).toBe(false);
	const [first, ...lines] = resultText(r!).split("\n");
	expect(JSON.parse(first!)).toEqual([{ name: "snapshot", description: "Take screenshots.", namespace: null }]);
	expect(lines).toEqual([
		"['mcp__docs__lookup']",
		"['mcp__docs__lookup']",
		"2",
		"[]",
		// Excluded tools (pi's built-in read) are never ranked.
		"[]",
		"TypeError query must be a non-empty str",
		"TypeError query must be a non-empty str",
		"TypeError query must be a non-empty str",
		"TypeError query must be a non-empty str",
		"ValueError limit must be positive",
		"TypeError limit must be an int, got bool",
	]);
});

test("harness.search() ranks a full tool name above a higher-scoring namespace suffix, even with limit=1", async () => {
	const competingTools: ExtensionFactory = (pi) => {
		for (const name of ["echo", "mcp__docs__echo"]) {
			pi.registerTool({
				name,
				label: name,
				description: "Echo text back.",
				namespace: name === "echo" ? undefined : { name: "mcp__docs", description: "echo" },
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "echo" }], details: {} }),
			});
		}
	};
	h = await createHarness({ extensions: [competingTools] });
	const [r] = await h.runCells([
		"print([t['name'] for t in await harness.search('echo')])",
		"print([t['name'] for t in await harness.search('echo', limit=1)])",
		"print([t['name'] for t in await harness.search('mcp__docs__echo', limit=1)])",
	].join("\n"));
	expect(r?.isError).toBe(false);
	expect(resultText(r!)).toBe("['echo', 'mcp__docs__echo']\n['echo']\n['mcp__docs__echo']");
});

test("harness.search(namespace=) ranks only that namespace's tools, by name or alias, then applies limit", async () => {
	const twoServers: ExtensionFactory = (pi) => {
		for (const [server, alias, tools] of [["mcp__docs", "docs", ["fetch", "fetch_page"]], ["mcp__web", "web", ["fetch", "fetch_url"]]] as const) {
			for (const tool of tools) {
				pi.registerTool({
					name: `${server}__${tool}`,
					label: tool,
					description: "Fetch a document.",
					exposure: "deferred",
					namespace: { name: server, aliases: [alias] },
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
				});
			}
		}
		pi.registerTool({
			name: "fetch",
			label: "fetch",
			description: "Fetch a document.",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	};
	h = await createHarness({ extensions: [twoServers] });
	const [r] = await h.runCells([
		"names = lambda ts: sorted(t['name'] for t in ts)",
		"print(names(await harness.search('fetch document')))",
		"print(names(await harness.search('fetch document', namespace='mcp__docs')))",
		"print(names(await harness.search('fetch document', namespace='web')))",
		"print(len(await harness.search('fetch document', limit=1, namespace='mcp__web')), (await harness.search('fetch', limit=1, namespace='web'))[0]['namespace'])",
		"print(await harness.search('zzz', namespace='docs'))",
		"for ns in ['nope', 'mcp__docs__fetch', '']:",
		"    try:",
		"        await harness.search('fetch', namespace=ns)",
		"        print(repr(ns), 'no error')",
		"    except harness.ToolError as e:",
		"        print('ToolError', e)",
		"    except (TypeError, ValueError) as e:",
		"        print(type(e).__name__, e)",
		"try:",
		"    await harness.search('fetch', namespace=3)",
		"except TypeError as e:",
		"    print('TypeError', e)",
	].join("\n"));
	expect(r?.isError).toBe(false);
	expect(resultText(r!).split("\n")).toEqual([
		"['fetch', 'mcp__docs__fetch', 'mcp__docs__fetch_page', 'mcp__web__fetch', 'mcp__web__fetch_url']",
		"['mcp__docs__fetch', 'mcp__docs__fetch_page']",
		"['mcp__web__fetch', 'mcp__web__fetch_url']",
		"1 mcp__web",
		"[]",
		"ToolError Namespace nope not found",
		"ToolError Namespace mcp__docs__fetch not found",
		"TypeError namespace must be a non-empty str or None",
		"TypeError namespace must be a non-empty str or None, got int",
	]);
});

test("harness.search(namespace=) ignores shared namespace metadata but ranks tool fields", async () => {
	const server: ExtensionFactory = (pi) => {
		for (const [name, description, parameters] of [
			["alpha", "General operation.", Type.Object({})],
			["beta", "Find a crimson item.", Type.Object({})],
			["gamma", "Another operation.", Type.Object({ crimson: Type.String({ description: "A color" }) })],
			["crimson", "General operation.", Type.Object({})],
		] as const) {
			pi.registerTool({
				name: `mcp__docs__${name}`,
				label: name,
				description,
				namespace: { name: "mcp__docs", aliases: ["docs"], description: "Internal server", instructions: "Confidential guidance" },
				parameters,
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			});
		}
	};
	h = await createHarness({ extensions: [server] });
	const [r] = await h.runCells([
		"names = lambda ts: [t['name'] for t in ts]",
		"print(names(await harness.search('internal', namespace='docs')))",
		"print(names(await harness.search('confidential', namespace='mcp__docs')))",
		"print(names(await harness.search('internal')))",
		"print(names(await harness.search('confidential')))",
		"print(names(await harness.search('crimson', namespace='docs')))",
	].join("\n"));
	expect(r?.isError).toBe(false);
	expect(resultText(r!).split("\n")).toEqual([
		"[]",
		"[]",
		"['mcp__docs__alpha', 'mcp__docs__beta', 'mcp__docs__gamma', 'mcp__docs__crimson']",
		"['mcp__docs__alpha', 'mcp__docs__beta', 'mcp__docs__gamma', 'mcp__docs__crimson']",
		"['mcp__docs__crimson', 'mcp__docs__beta', 'mcp__docs__gamma']",
	]);
});

test("harness.search() raises harness.ToolError when harnessTools.search is false", async () => {
	h = await createHarness({
		setup: ({ cwd }) => {
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "pi-ipython.json"), JSON.stringify({ harnessTools: { search: false } }));
		},
		extensions,
	});
	const [r] = await h.runCells([
		"try:",
		"    await harness.search('echo')",
		"except harness.ToolError as e:",
		"    print('ToolError:', e)",
		"print(len(await harness.tools()) > 0)",
	].join("\n"));
	expect(resultText(r!)).toBe("ToolError: harness.search is turned off (harnessTools.search: false)\nTrue");
});
