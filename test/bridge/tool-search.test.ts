import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, expect, test } from "vitest";
import { createHarness, extensions, type Harness, piTools, resultText } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

test("pi.search() ranks callable tools by description words and name, capped by limit; bad queries raise", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells([
		"import json",
		"print(json.dumps(await pi.search('screenshots')))",
		"print([t['name'] for t in await pi.search('page slug markdown')])",
		"print([t['name'] for t in await pi.search('lookup')])",
		"print(len(await pi.search('echo count screenshots fails blocked', limit=2)))",
		"print(await pi.search('zzz unmatched'))",
		"print([t['name'] for t in await pi.search('read file')])",
		"for args in [('',), ('   ',), (None,), (3,), ('echo', 0), ('echo', True)]:",
		"    try:",
		"        await pi.search(*args)",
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

test("pi.search() ranks a full tool name above a higher-scoring namespace suffix, even with limit=1", async () => {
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
		"print([t['name'] for t in await pi.search('echo')])",
		"print([t['name'] for t in await pi.search('echo', limit=1)])",
		"print([t['name'] for t in await pi.search('mcp__docs__echo', limit=1)])",
	].join("\n"));
	expect(r?.isError).toBe(false);
	expect(resultText(r!)).toBe("['echo', 'mcp__docs__echo']\n['echo']\n['mcp__docs__echo']");
});

test("pi.search(namespace=) ranks only that namespace's tools, by name or alias, then applies limit", async () => {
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
		"print(names(await pi.search('fetch document')))",
		"print(names(await pi.search('fetch document', namespace='mcp__docs')))",
		"print(names(await pi.search('fetch document', namespace='web')))",
		"print(len(await pi.search('fetch document', limit=1, namespace='mcp__web')), (await pi.search('fetch', limit=1, namespace='web'))[0]['namespace'])",
		"print(await pi.search('zzz', namespace='docs'))",
		"for ns in ['nope', 'mcp__docs__fetch', '']:",
		"    try:",
		"        await pi.search('fetch', namespace=ns)",
		"        print(repr(ns), 'no error')",
		"    except pi.ToolError as e:",
		"        print('ToolError', e)",
		"    except (TypeError, ValueError) as e:",
		"        print(type(e).__name__, e)",
		"try:",
		"    await pi.search('fetch', namespace=3)",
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

test("pi.search(namespace=) leaves namespace metadata out of ranking while global search keeps it", async () => {
	const docsTools: ExtensionFactory = (pi) => {
		for (const [name, description, parameters] of [
			["fetch", "Retrieve a document.", Type.Object({ slug: Type.String({ description: "Article identifier." }) })],
			["list", "List available pages.", Type.Object({ section: Type.String({ description: "Chapter title." }) })],
		] as const) {
			pi.registerTool({
				name: `mcp__docs__${name}`,
				label: name,
				description,
				exposure: "deferred",
				namespace: { name: "mcp__docs", aliases: ["docs"], description: "Internal documents.", instructions: "Use the catalogue." },
				parameters,
				execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
			});
		}
	};
	h = await createHarness({ extensions: [docsTools] });
	const [r] = await h.runCells([
		"names = lambda ts: sorted(t['name'] for t in ts)",
		"print(names(await pi.search('internal')))",
		"print(names(await pi.search('catalogue')))",
		"print(names(await pi.search('internal', namespace='docs')))",
		"print(names(await pi.search('catalogue', namespace='mcp__docs')))",
		"print(names(await pi.search('fetch', namespace='docs')))",
		"print(names(await pi.search('available', namespace='mcp__docs')))",
		"print(names(await pi.search('slug', namespace='docs')))",
		"print(names(await pi.search('chapter', namespace='mcp__docs')))",
		"print(names(await pi.search('internal article', namespace='docs')))",
	].join("\n"));
	expect(r?.isError).toBe(false);
	expect(resultText(r!).split("\n")).toEqual([
		"['mcp__docs__fetch', 'mcp__docs__list']",
		"['mcp__docs__fetch', 'mcp__docs__list']",
		"[]",
		"[]",
		"['mcp__docs__fetch']",
		"['mcp__docs__list']",
		"['mcp__docs__fetch']",
		"['mcp__docs__list']",
		"['mcp__docs__fetch']",
	]);
});

test("pi.search() raises pi.ToolError when piTools.search is false", async () => {
	h = await createHarness({
		setup: ({ cwd }) => {
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "pi-ipython.json"), JSON.stringify({ piTools: { search: false } }));
		},
		extensions,
	});
	const [r] = await h.runCells([
		"try:",
		"    await pi.search('echo')",
		"except pi.ToolError as e:",
		"    print('ToolError:', e)",
		"print(len(await pi.tools()) > 0)",
	].join("\n"));
	expect(resultText(r!)).toBe("ToolError: pi.search is turned off (piTools.search: false)\nTrue");
});
