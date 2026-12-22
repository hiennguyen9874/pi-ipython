import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { BRANCH_NOTICE } from "../../src/index.ts";
import { KERNEL_SUMMARY_NOTE } from "../../src/session/kernel-summary-note.ts";
import { STATE_LOST_NOTICE } from "../../src/tool/ipython-tool.ts";
import { contextPressureNotice } from "../../src/session/context-pressure.ts";
import { bulky, createHarness, extensions, FAUX_CLASSIFIER, type Harness, resultText, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

/** The call form 0.8.0 removed (ADR 0012); `harness.tools` is not one. */
const REMOVED_CALL = /harness\.tool\b/;

/** "pi" as a name (ADR 0011), with its line; not inside a path or a file name such as `pi-ipython.json`. */
const named = (text: string) => text.split("\n").filter((line) => /(?<![\w/@-])pi(?![\w-])(?!\/)/i.test(line));

const contextManagement = { enabled: true, list: true, meter: true };
const modelCalls = { enabled: true, classifier: FAUX_CLASSIFIER };

test.each([
	{ api: false, compact: false, search: true },
	{ api: true, compact: false, search: true },
	{ api: false, compact: true, search: true },
	{ api: true, compact: true, search: false },
])("the prompt and the ipython description never name pi (%o)", async (harnessTools) => {
	h = await createHarness({
		mode: "tui",
		ui: {},
		extensions,
		fauxModels: [{ id: "faux-1", input: ["text", "image"] }],
		fauxClassifier: { input: ["text", "image"] },
		setup: (dirs) => writeConfigs(dirs, { harnessTools, contextManagement, modelCalls }),
	});
	let system = "";
	let description = "";
	h.setResponses([(context: Context) => {
		system = getSystemMessageText(context.messages.find((m) => m.role === "system")!);
		description = getCurrentTools(context.messages).find((t) => t.name === "ipython")!.description;
		return fauxAssistantMessage("hi");
	}]);
	await h.session.prompt("hi");
	// The rest of the prompt is the host's own.
	const section = /^<ipython>\n[\s\S]*?^<\/ipython>$/m.exec(system)?.[0];
	expect(section).toContain("<bash-done");
	expect(named(section!)).toEqual([]);
	for (const part of ["harness.ask", "harness.classify", "harness.tools.<name>(", "harness.context.collapse"]) expect(description).toContain(part);
	expect(named(description)).toEqual([]);
	expect(system + description).not.toMatch(REMOVED_CALL);
});

const HELP = `import pydoc
text = "\\n".join(pydoc.render_doc(x, renderer=pydoc.plaintext) for x in (
    harness, harness.context, harness.tools.echo, *(getattr(harness, n) for n in harness.__all__), *(getattr(type(harness.context), n) for n in ("usage", "collapse", "original", "list")),
    bash, edit, emit))
print(text)`;

const API = `for items in ([], ["echo"], ["docs"], ["nope"], [{"query": "echo"}], [{"query": "page", "namespace": "docs", "limit": 1}], ["mcp__docs", "stats"]):
    print(await harness.api(*items))
print(await harness.tools(), await harness.describe("echo"), await harness.describe_namespace("docs"))`;

/** Every call fails; prints each error with its type. */
const ERRORS = `calls = [
    lambda: harness.tools.nope(), lambda: harness.tools.ech(), lambda: harness.tools.echo({}), lambda: harness.tools.echo(1), lambda: harness.tools[""], lambda: harness.tools.echo(text=...), lambda: harness.tools("echo"), lambda: harness.tools[1],
    lambda: harness.tools.__len__, lambda: harness.tools.github.__len__, lambda: harness.tools.DocsLookupp(),
    lambda: harness.tools.explode(), lambda: harness.describe("nope"), lambda: harness.describe_namespace("nope"), lambda: harness.search("x", namespace="nope"), lambda: harness.search("x"),
    lambda: harness.api(1), lambda: harness.api({"nope": 1}), lambda: harness.ask("x"), lambda: harness.ask(""), lambda: harness.classify({}, {}), lambda: harness.classify({}, {"q": {}}),
    lambda: harness.context.usage(), lambda: harness.context.list(), lambda: harness.context.original("c99"), lambda: harness.context.original("x"),
    lambda: harness.context.collapse("c1", "c99", "s"), lambda: harness.context.collapse("c2", "c1", "s"), lambda: harness.context.collapse("c2", "c3", "s"),
    lambda: harness._request({"type": "harness.nope"}),
]
for call in calls:
    try:
        await call()
    except Exception as e:
        print(type(e).__module__, type(e).__name__, e)
import asyncio
async def late():
    await asyncio.sleep(0.05)
    for call in (harness.tools(), harness.context.usage(), harness.ask("x")):
        try:
            await call
        except Exception as e:
            print(e)
_task = asyncio.create_task(late())`;

test.each([true, false])("help(), api() output and errors never name pi (features on: %s)", async (on) => {
	h = await createHarness({
		extensions,
		setup: (dirs) => writeConfigs(dirs, {
			output: { maxLines: 20_000, maxBytes: 5_000_000 },
			...(on ? { contextManagement: { ...contextManagement, meter: false }, modelCalls: { enabled: true, model: "nope/none" } } : { harnessTools: { search: false } }),
		}),
	});
	const results = await h.runCells(HELP, API.replace(on ? "\0" : "await harness.tools()", on ? "\0" : "0"), ERRORS, "await asyncio.sleep(0.2)", "raise harness.ToolError('x')");
	const [help, api, errors, late, raised] = results.map(resultText);
	expect(help).toContain("NAME\n    harness");
	expect(help).not.toContain("Everything here is async");
	expect(api).toContain("async def harness.tools.");
	expect(errors).toContain("harness ToolError");
	expect(errors!.split("\n").length).toBeGreaterThan(15);
	expect(late).toContain("only allowed while their originating Cell runs");
	expect(raised).toContain("harness.ToolError: x");
	for (const text of [help, api, errors, late, raised]) {
		expect(named(text!)).toEqual([]);
		expect(text).not.toMatch(REMOVED_CALL);
	}
});

test("notices never name pi", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { contextManagement: { ...contextManagement, noticeThreshold: 6_000 } }),
	});
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	const seen: string[] = [];
	const codes = ["a = 1", bulky(6_000), "harness = 1"];
	const step = (context: Context) => {
		if (!getCurrentTools(context.messages).some((t) => t.name === "ipython")) return fauxAssistantMessage("Summary.");
		seen.push(...context.messages.filter((m) => m.role !== "system").map((m) => JSON.stringify(m.content).replaceAll("\\n", "\n")));
		const code = codes.shift();
		return code === undefined ? fauxAssistantMessage("done") : fauxAssistantMessage(fauxToolCall("ipython", { code }), { stopReason: "toolUse" });
	};
	h.setResponses(Array.from({ length: 20 }, () => step));
	await h.session.prompt("go");
	await h.session.compact();
	await h.session.prompt("go on");
	const all = seen.join("\n");
	for (const notice of ["<context-pressure>", "<python-state>", "<compacted-cells>", "<builtin-rebind", "[context ~"]) expect(all.includes(notice), notice).toBe(true);
	const snapshot = { tokens: 1, context_window: 3, compaction_trigger: 2, notice_threshold: 1 };
	expect(named([all, BRANCH_NOTICE, KERNEL_SUMMARY_NOTE, STATE_LOST_NOTICE, contextPressureNotice(snapshot, true)].join("\n"))).toEqual([]);
});
