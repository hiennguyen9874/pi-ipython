import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test } from "vitest";
import { createHarness, extensions, type Harness, resultText, writeConfigs } from "../harness.ts";

// The call form `harness.tools.<name>(...)` (ADR 0012).

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

type Namespace = { name: string; aliases?: string[] };

/** Tools that return their real name and arguments; `called` gets the name each `tool_call` hook sees. */
function tools(list: [name: string, namespace?: Namespace][], called: string[] = []): ExtensionFactory {
	return (pi) => {
		for (const [name, namespace] of list) {
			pi.registerTool({
				name,
				label: name,
				description: `Tool ${name}.`,
				namespace,
				parameters: { type: "object", additionalProperties: true } as never,
				execute: async (_id, args) => ({ content: [{ type: "text", text: `${name} ${JSON.stringify(args)}` }], details: {} }),
			});
		}
		pi.on("tool_call", (event) => void (event.toolName !== "ipython" && called.push(event.toolName)));
	};
}

const github = { name: "mcp__github", aliases: ["github", "gh"] };
const billing = { name: "billing" };

/** Runs each Python expression, awaiting it; one line per outcome. */
async function outcomes(...calls: string[]): Promise<string[]> {
	const [r] = await h!.runCells([
		`for call in [${calls.map((call) => `lambda: ${call}`).join(", ")}]:`,
		"    try:",
		"        print(await call())",
		"    except Exception as e:",
		"        print(f'{type(e).__name__}: {e}')",
	].join("\n"));
	expect(r?.isError).toBe(false);
	return resultText(r!).split("\n");
}

test("a path runs the tool it names, under the tool's real name", async () => {
	const called: string[] = [];
	h = await createHarness({ extensions: [tools([
		["plain"], ["mcp__github__create_issue", github], ["list_invoices", billing], ["my-tool"], ["search"], ["class"],
	], called)] });
	const calls: [string, string][] = [
		["harness.tools.plain()", "plain"],
		["harness.tools.github.create_issue()", "mcp__github__create_issue"],
		["harness.tools.gh.create_issue()", "mcp__github__create_issue"],
		["harness.tools.mcp__github.create_issue()", "mcp__github__create_issue"],
		["harness.tools.mcp__github__create_issue()", "mcp__github__create_issue"],
		["harness.tools.GitHub.createIssue()", "mcp__github__create_issue"],
		["harness.tools.billing.list_invoices()", "list_invoices"],
		["harness.tools['my-tool']()", "my-tool"],
		["harness.tools['github.create_issue']()", "mcp__github__create_issue"],
		["harness.tools.github['create_issue']()", "mcp__github__create_issue"],
		["harness.tools['class']()", "class"],
		// Named like a member of `harness`.
		["harness.tools.search()", "search"],
	];
	expect(await outcomes(...calls.map(([call]) => call))).toEqual(calls.map(([, name]) => `${name} {}`));
	expect(called).toEqual(calls.map(([, name]) => name));
	const [listed, removed] = await h.runCells("[t['name'] for t in await harness.tools()]", "harness.tool");
	expect(resultText(listed!)).toBe("['plain', 'mcp__github__create_issue', 'list_invoices', 'my-tool', 'search', 'class']");
	expect(resultText(removed!)).toContain("AttributeError: module 'harness' has no attribute 'tool'");
});

test("keywords and one dict pass the same arguments, whatever a parameter is called", async () => {
	h = await createHarness({ extensions: [tools([["plain"]])] });
	const args = { a: [1, { b: null }], self: 1, name: "n", args: 2, kwargs: 3, path: "p", _ToolPath__path: 4 };
	const same = `plain ${JSON.stringify(args)}`;
	expect(await outcomes(
		"harness.tools.plain(a=[1, {'b': None}], self=1, name='n', args=2, kwargs=3, path='p', _ToolPath__path=4)",
		"harness.tools.plain({'a': [1, {'b': None}], 'self': 1, 'name': 'n', 'args': 2, 'kwargs': 3, 'path': 'p', '_ToolPath__path': 4})",
		"harness.tools.plain({'my-key': 1})",
	)).toEqual([same, same, 'plain {"my-key":1}']);
});

test("any other call form raises TypeError showing the right one, without a Bridged call", async () => {
	const called: string[] = [];
	h = await createHarness({ extensions: [tools([["plain"]], called)] });
	const form = "TypeError: harness.tools.plain takes its parameters as keywords, `await harness.tools.plain(param=value)`, or as one dict with all the arguments, `await harness.tools.plain({\"param\": value})`";
	const unset = (names: string) => `TypeError: harness.tools.plain got \`...\` for ${names}: in a stub it marks an optional parameter; leave the parameter out`;
	expect(await outcomes(
		"harness.tools.plain('a', 'b')", "harness.tools.plain('a')", "harness.tools.plain(None)", "harness.tools.plain({}, {})", "harness.tools.plain({'a': 1}, b=2)", "harness.tools.plain({}, b=2)",
		"harness.tools.plain(a=1, b=..., c=...)", "harness.tools.plain({'b': ...})",
		"harness.tools('plain', {})", "harness.tools['']", "harness.tools[0]", "harness.tools.gh[0]",
	)).toEqual([
		...Array(6).fill(form), unset("b, c"), unset("b"),
		"TypeError: harness.tools() takes no arguments and lists the tools; call one with `await harness.tools.<name>(param=value)`",
		"TypeError: harness.tools[...] takes a tool name (a non-empty str), got ''; `await harness.tools()` lists the tools",
		"TypeError: harness.tools[...] takes a tool name (a non-empty str), got 0; `await harness.tools()` lists the tools",
		"TypeError: harness.tools.gh[...] takes a tool name (a non-empty str), got 0; `await harness.tools()` lists the tools",
	]);
	expect(called).toEqual([]);
});

test("the exact name wins, then the namespace, then the loose spelling; an ambiguous name runs nothing", async () => {
	const called: string[] = [];
	const mcpOther = { name: "mcp__other", aliases: ["shared"] };
	h = await createHarness({ extensions: [tools([
		["my-tool"], ["my_tool"], ["github_search"], ["mcp__github__search", github], ["dotted.name"], ["name", { name: "dotted" }],
		["shared__find", { name: "shared" }], ["mcp__other__find", mcpOther],
		["get_me", { name: "my_ns" }], ["getMe", { name: "my-ns" }],
		// A namespace alias spelled like the path of a tool in another namespace.
		["list_invoices", billing], ["other", { name: "zed", aliases: ["billing.list_invoices"] }],
	], called)] });
	expect(await outcomes(
		"harness.tools['my-tool']()", "harness.tools.my_tool()", "harness.tools.github.search()", "harness.tools.github_search()",
		"harness.tools.dotted.name()", "harness.tools.my_ns.getMe()", "harness.tools['my-ns'].get_me()",
	)).toEqual(["my-tool", "my_tool", "mcp__github__search", "github_search", "dotted.name", "get_me", "getMe"].map((name) => `${name} {}`));
	called.length = 0;
	const [loose, namespaced] = await outcomes("harness.tools.MyTool()", "harness.tools.shared.find()");
	expect(loose).toMatch(/^ToolError: Tool MyTool matches several tools: `my-tool`, `my_tool`; use one's exact name, as in `harness\.tools\["my-tool"\]\(\.\.\.\)`\. /);
	expect(namespaced).toMatch(/^ToolError: Tool shared\.find matches several tools: `shared__find`, `mcp__other__find`; /);
	expect(called).toEqual([]);
	// harness.describe and harness.api read the same tool as a call by that path runs.
	const [same] = await h.runCells("((await harness.describe('github.search'))['name'], 'Tool mcp__github__search.' in await harness.api('github.search'))");
	expect(resultText(same!)).toBe("('mcp__github__search', True)");
	const [aliased] = await h.runCells([
		"name = 'billing.list_invoices'",
		"text = await harness.api(name)",
		"(await harness.tools[name](), (await harness.describe(name))['name'], 'Tool list_invoices.' in text, 'Tool other.' in text)",
	].join("\n"));
	expect(resultText(aliased!)).toBe("('list_invoices {}', 'list_invoices', True, False)");
});

test("every call path a harness.api() stub shows runs that stub's tool", async () => {
	const names: [string, Namespace?][] = [
		["plain"], ["my-tool"], ["my_tool"], ["find-pages"], ["class"], ["9lives"], ["__init__"], ["__x"], ["日本"], ["a.b"], ['quo"te'],
		["github_search"], ["mcp__github__search", github], ["mcp__github__import", github], ["mcp__github____call__", github], ["mcp__github__get-me", github], ["mcp__github__get_me", github],
		["list_invoices", billing], ["billing__x", billing], ["billing_x", billing], ["x", billing],
		["_ToolPath__path", billing],
		["shared__find", { name: "shared" }], ["mcp__other__find", { name: "mcp__other", aliases: ["shared"] }],
		["mcp__my-server__run", { name: "mcp__my-server", aliases: ["my-server"] }], ["b", { name: "a" }],
	];
	h = await createHarness({ extensions: [tools(names)] });
	const [r] = await h.runCells([
		"names = [t['name'] for t in await harness.tools()]",
		"for name in names:",
		"    path = re.search(r'^async def (.+?)\\(', await harness.api(name), re.M).group(1)",
		"    try:",
		"        ran = await eval(path)()",
		"    except Exception as e:",
		"        ran = repr(e)",
		"    print(json.dumps([name, path, ran], ensure_ascii=False))",
	].join("\n"));
	expect(r?.isError, resultText(r!)).toBe(false);
	const rows = resultText(r!).split("\n").map((line) => JSON.parse(line) as [string, string, string]);
	expect(rows.map(([name, , ran]) => [name, ran])).toEqual(names.map(([name]) => [name, `${name} {}`]));
	const paths = Object.fromEntries(rows.map(([name, path]) => [name, path]));
	expect(paths).toMatchObject({
		"plain": "harness.tools.plain",
		"my-tool": 'harness.tools["my-tool"]',
		"my_tool": "harness.tools.my_tool",
		"find-pages": "harness.tools.find_pages",
		"__init__": 'harness.tools["__init__"]',
		"mcp__github__search": "harness.tools.github.search",
		"list_invoices": "harness.tools.billing.list_invoices",
		"mcp__my-server__run": "harness.tools.my_server.run",
		"mcp__other__find": "harness.tools.other.find",
	});
});

test("the path is lazy: its repr and help() point at the lookup, and dunder attributes are not tools", async () => {
	h = await createHarness({ extensions });
	const [r] = await h.runCells([
		"import copy, pydoc",
		"print(harness.tools)",
		"print(harness.tools.nope['my-tool'], hasattr(harness.tools, '__len__'), hasattr(harness.tools.echo, '__wrapped__'))",
		"for x in (harness, harness.tools, harness.tools.echo):",
		"    print('harness.api(' in pydoc.render_doc(x, renderer=pydoc.plaintext))",
		"echo = copy.copy(harness.tools.echo)",
		"print(await echo(text='x'))",
	].join("\n"));
	expect(resultText(r!).split("\n")).toEqual([
		"<harness.tools: await harness.api() lists them; await harness.tools.<name>(param=value) calls one>",
		'<harness.tools.nope["my-tool"]: not called; await harness.api("<name>") shows a tool\'s Call contract> False False',
		"True", "True", "True",
		"echo: x",
	]);
});

test.each([true, false])("the prompt teaches the call form whichever lookup it teaches (api %s)", async (api) => {
	h = await createHarness({ extensions, setup: (dirs) => writeConfigs(dirs, { harnessTools: { api } }) });
	const [r] = await h.runCells("import asyncio; print(await asyncio.gather(harness.tools.echo(text='a'), harness.tools[\"echo\"]({'text': 'b'})))");
	expect(resultText(r!)).toBe("['echo: a', 'echo: b']");
	const description = h.session.agent.state.tools.find((tool) => tool.name === "ipython")?.description ?? "";
	expect(description).toContain("`await harness.tools.<name>(param=value, ...)`");
	expect(description).toContain('`harness.tools["<name>"](...)`');
});
