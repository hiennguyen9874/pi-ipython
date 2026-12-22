import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { createCodemodeExtension, type ExtensionAPI, type ToolExposure } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";
import { Type } from "typebox";
import { createHarness, type Harness, resultText, systemPrompt, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

interface ProviderRequest {
	tools: string[];
	prompt: string;
	/** The `ipython` description. */
	description: string;
	parameters?: object;
}

function seen(context: Context): ProviderRequest {
	const system = context.messages.find((m) => m.role === "system");
	const tool = getCurrentTools(context.messages).find((t) => t.name === "ipython");
	return {
		tools: getCurrentTools(context.messages).map((t) => t.name),
		prompt: system ? getSystemMessageText(system) : "",
		description: tool?.description ?? "",
		parameters: tool?.parameters,
	};
}

/** Run a Cell and return the system prompt and `ipython` metadata the provider received. */
async function providerRequest(harness: Harness): Promise<ProviderRequest> {
	let request: ProviderRequest | undefined;
	harness.setResponses([
		(context) => {
			request = seen(context);
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "print('prompt check')" }), { stopReason: "toolUse" });
		},
		fauxAssistantMessage("ok"),
	]);
	const before = harness.session.messages.length;
	await harness.session.prompt("hi");
	const result = harness.session.messages.slice(before).find((message) => message.role === "toolResult");
	expect(result?.isError).toBe(false);
	expect(resultText(result!)).toBe("prompt check");
	return request!;
}

/** The `harness` section of the `ipython` description, or undefined without one. */
function piSection(description: string): string | undefined {
	const start = description.indexOf("- `harness`:");
	if (start < 0) return undefined;
	const end = description.indexOf("\n\n", start);
	return description.slice(start, end < 0 ? undefined : end);
}

/** The content of a `<name>` section of the prompt. */
function section(prompt: string, name: string): string {
	const open = `<${name}>\n`;
	const start = prompt.indexOf(open);
	expect(start).toBeGreaterThanOrEqual(0);
	return prompt.slice(start + open.length, prompt.indexOf(`\n</${name}>`, start));
}

test("pi's prompt gets an ipython section before docs and the skills list before cwd", async () => {
	let skillPath = "";
	h = await createHarness({
		setup: ({ cwd, agentDir }) => {
			writeFileSync(join(cwd, "AGENTS.md"), "Always answer in haiku.\n");
			const skillDir = join(agentDir, "skills", "csv-tricks");
			mkdirSync(skillDir, { recursive: true });
			skillPath = join(skillDir, "SKILL.md");
			writeFileSync(skillPath, "---\nname: csv-tricks\ndescription: Parse CSV files fast.\n---\nUse pandas.\n");
		},
	});
	const { prompt } = await providerRequest(h);

	expect(prompt.startsWith("You are a coding assistant running inside pi")).toBe(true);
	const order = ["<tools>", "<rules>", "<ipython>\nYou have one tool, `ipython`", "<docs>", "<project_context>", "<skills>", "<cwd>"]
		.map((marker) => prompt.indexOf(marker));
	expect(order.every((index) => index >= 0)).toBe(true);
	expect([...order].sort((a, b) => a - b)).toEqual(order);
	expect(prompt).toContain("Always answer in haiku.");
	expect(prompt).toContain(join(h.cwd, "AGENTS.md"));
	const skills = prompt.slice(prompt.indexOf("<skills>"), prompt.indexOf("</skills>"));
	expect(skills).toContain("csv-tricks");
	expect(skills).toContain(skillPath);
	expect(skills).toContain("open(location).read()");
	expect(prompt).toContain(`<cwd>\n${h.cwd.replace(/\\/g, "/")}\n</cwd>`);
	expect(prompt).not.toContain("Current date");
});

test("the prompt names no tool other than ipython and warns against magics and !cmd", async () => {
	h = await createHarness();
	const { prompt } = await providerRequest(h);

	for (const tool of ["read", "write", "edit", "grep", "find", "ls", "codemode"]) {
		expect(prompt).not.toMatch(new RegExp(`\\b${tool} tool\\b|\`${tool}\``));
	}
	expect(prompt).toContain("%magic");
	expect(prompt).toContain("!cmd");
	expect(prompt).not.toContain("`harness`");
	expect(prompt).not.toContain("await harness.");
	// pi's own tool list and rules know only ipython; the rules for read/bash/edit/write are gone.
	expect(section(prompt, "tools")).toBe("- ipython: ipython - persistent Python Kernel for code, data, and state\n\nAdditional tools may be available.");
	expect(section(prompt, "rules")).not.toContain("Use bash");
	// Pin the default ipython section without optional Background-command guidance.
	const baseline = readFileSync(new URL("../fixtures/no-pi-tools-prompt.txt", import.meta.url), "utf8");
	expect(`${section(prompt, "ipython")}\n`).toBe(baseline);
});

test.each(["before", "after"] as const)("codemode loaded %s ipython does not leak its inventory into the request", async (order) => {
	const codemode = createCodemodeExtension();
	const other: (pi: ExtensionAPI) => void = (pi) => {
		pi.registerTool({ name: "inventory_direct", label: "Direct", description: "Unique direct capability.", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }) });
		pi.registerTool({ name: "inventory_script", label: "Script", description: "Unique script capability.", exposure: "codemode", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }) });
	};
	h = await createHarness({
		tools: ["ipython", "codemode", "inventory_direct", "inventory_script"],
		...(order === "before" ? { extensionsBefore: [codemode, other] } : { extensions: [codemode, other] }),
	});
	// Startup already took codemode out of the loadout. Re-enable it before either run hook.
	h.session.setActiveToolsByName(["ipython", "codemode", "inventory_direct"]);
	expect(h.session.getActiveToolNames()).toContain("codemode");

	const { prompt, description, tools } = await providerRequest(h);
	expect(tools).toEqual(["ipython"]);
	expect(prompt).not.toContain("<codemode>");
	for (const text of ["inventory_direct", "inventory_script", "Unique direct capability.", "Unique script capability."]) {
		expect(prompt).not.toContain(text);
		expect(description).toContain(text);
	}
});

const PARALLEL_RULES = [
	"\n- Fan out commands that touch separate files, state, and ports, then collect them: `hs = [bash(c) for c in cmds]; rs = [await h for h in hs]`.\n",
	"\n- While independent work remains, keep `h`, do that work, and `await h` in a later Cell.\n",
];
const WAIT_RULE = "\n- When the task needs a command's result, `r = await h` and check `r.ok` before relying on it.";
const NOTICE_BRANCH = " If nothing else can proceed until a long command finishes, end the turn rather than await it: keep its handle and say what is pending. A `<bash-done …>` notice starts a later turn for it, possibly batched with other commands, delayed, or held until the user's next message.\n";

describe.each([true, false])("with parallelWorkPrompt %s", (parallel) => {
	test.each([false, true])("and backgroundNotices %s, the waiting decision is in the shell rules once, after any parallel-work rules", async (notices) => {
		h = await createHarness({
			mode: "rpc",
			setup: (dirs) => writeConfigs(dirs, { parallelWorkPrompt: parallel, backgroundNotices: notices }),
		});
		const { prompt, description } = await providerRequest(h);
		const ipython = section(prompt, "ipython");
		const shell = ipython.slice(ipython.indexOf("## Shell commands"), ipython.indexOf("## Python environments"));
		const exitCodeRule = shell.indexOf("check it before reporting success");

		// The waiting decision does not depend on parallelWorkPrompt.
		expect(ipython.split(WAIT_RULE)).toHaveLength(2);
		// ADR 0007: the waiting decision lives in the system prompt only.
		expect(description).not.toContain("await h");
		expect(shell.indexOf(WAIT_RULE)).toBeGreaterThan(exitCodeRule);
		if (notices) expect(shell).toContain(`${WAIT_RULE}${NOTICE_BRANCH}`);
		else expect(ipython).not.toContain("bash-done");

		if (parallel) {
			const positions = PARALLEL_RULES.map((rule) => shell.indexOf(rule));
			expect(positions.every((index) => index > exitCodeRule)).toBe(true);
			expect([...positions].sort((a, b) => a - b)).toEqual(positions);
			expect(shell.indexOf(WAIT_RULE)).toBeGreaterThan(positions.at(-1)!);
		} else {
			for (const rule of PARALLEL_RULES) expect(ipython).not.toContain(rule.trim());
		}
	});
});

test.each([true, false])("in print mode, which cannot resume, the waiting rule stands alone with parallelWorkPrompt %s", async (parallel) => {
	h = await createHarness({
		mode: "print",
		setup: (dirs) => writeConfigs(dirs, { parallelWorkPrompt: parallel, backgroundNotices: true }),
	});
	const ipython = section((await providerRequest(h)).prompt, "ipython");
	expect(ipython).toContain(`${WAIT_RULE}\n`);
	expect(ipython).not.toContain("bash-done");
});

const SUCCESS_RULE = "\n- A build, test, or install passed only if `r.ok` is true: check it before reporting success.\n";
const NO_TIMEOUT = "(`None`: no timeout; the command stops at Kernel shutdown).";
const INSTALL_CHECK = "package-name\")`, then check `r.ok`.";
const DIFF_HINT = "to see the diff, leave the call last in the Cell or `print()` its result.";

describe.each(["print", "json", "rpc", "tui"] as const)("in %s mode", (mode) => {
	test.each([true, false])("with editHelper %s, success is checked with r.ok, once, in the system prompt only", async (editHelper) => {
		h = await createHarness({
			mode,
			...(mode === "tui" ? { ui: {} } : {}),
			setup: (dirs) => writeConfigs(dirs, { editHelper, backgroundNotices: true }),
		});
		const { prompt, description } = await providerRequest(h);
		const ipython = section(prompt, "ipython");
		for (const rule of [SUCCESS_RULE, NO_TIMEOUT, INSTALL_CHECK, WAIT_RULE]) {
			expect(prompt.split(rule)).toHaveLength(2);
			expect(ipython).toContain(rule);
			expect(description).not.toContain(rule.trim());
		}
		// `.exit_code` stays in the BashResult field list for diagnosis, never as the success check.
		expect(ipython.match(/exit_code/g)).toHaveLength(1);
		expect(ipython).not.toContain("no limit");
		expect(ipython.includes(DIFF_HINT)).toBe(editHelper);
		// With editHelper off, the count-first fallback is unchanged.
		expect(ipython.includes("\n- Edit by replacing text that occurs exactly once; check the count first.\n")).toBe(!editHelper);
		expect(ipython).not.toContain("returns the diff");
	});
});

test("the ipython description promises a Spill file only when one is saved", async () => {
	h = await createHarness();
	const { description, prompt } = await providerRequest(h);
	expect(description).toContain("the result names the Spill file holding the full text when one is saved");
	expect(description).not.toContain("with the full text saved to a Spill file");
	expect(prompt).not.toContain("Spill file");
});

test("the provider sees Cell-writing guidance only in the ipython tool description", async () => {
	h = await createHarness();
	const { description, parameters, prompt } = await providerRequest(h);

	for (const example of [String.raw`re.search(r'\.', text)`, String.raw`await bash(r"rg 'LetterBox\(' .")`]) {
		expect(description).toContain(example);
		expect(parameters).not.toHaveProperty("properties.code.description", expect.stringContaining(example));
		expect(prompt).not.toContain(example);
	}
});

test("exclusive tool selection is reflected in the prompt even when another extension activates bash", async () => {
	h = await createHarness({
		extensions: [(pi) => {
			pi.on("session_start", () => { pi.setActiveTools(["bash"]); });
		}],
	});
	expect(h.session.getActiveToolNames()).toEqual(["bash"]);
	const { prompt } = await providerRequest(h);
	expect(section(prompt, "tools")).toContain("- ipython:");
	expect(section(prompt, "tools")).not.toContain("- bash:");
	expect(section(prompt, "rules")).not.toContain("Use bash");
});

const GUIDELINES = "<guidelines>\nBe kind.\n</guidelines>";

test.each(["before", "after"] as const)("an extension editing systemPrompt %s pi-ipython keeps its edit next to the ipython section", async (order) => {
	const guidelines = (pi: ExtensionAPI) => {
		pi.on("before_agent_start", (event) => ({
			systemPrompt: event.systemPrompt.replace("<docs>\n", `${GUIDELINES}\n\n<docs>\n`),
		}));
	};
	h = await createHarness(order === "before" ? { extensionsBefore: [guidelines] } : { extensions: [guidelines] });
	const { prompt } = await providerRequest(h);

	expect(prompt).toContain("<guidelines>\nBe kind.\n</guidelines>");
	expect(prompt.split("<ipython>\n")).toHaveLength(2);
	expect(prompt.indexOf("<ipython>")).toBeGreaterThan(prompt.indexOf("<rules>"));
	expect(prompt.indexOf("<ipython>")).toBeLessThan(prompt.indexOf("<docs>"));
});

test.each(["before", "after"] as const)("systemPrompt.ipythonAfter stays ahead of a before-docs insert from an extension loaded %s pi-ipython", async (order) => {
	// Like a guidelines extension inserting before <docs>, followed by one that removes <docs>.
	const guidelines = (pi: ExtensionAPI) => {
		pi.on("before_agent_start", (event) => ({
			systemPrompt: event.systemPrompt
				.replace("<docs>\n", `${GUIDELINES}\n\n<docs>\n`)
				.replace(/<docs>\n[\s\S]*?\n<\/docs>\n*/, ""),
		}));
	};
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { systemPrompt: { ipythonAfter: ["rules"] } }),
		...(order === "before" ? { extensionsBefore: [guidelines] } : { extensions: [guidelines] }),
	});
	const { prompt } = await providerRequest(h);

	expect(prompt.split("<ipython>\n")).toHaveLength(2);
	expect(prompt).toContain("</rules>\n\n<ipython>\n");
	expect(prompt).toContain("</ipython>\n\n<guidelines>\nBe kind.\n</guidelines>");
	expect(prompt).not.toContain("<docs>");
});

test("systemPrompt.ipythonAfter preserves blank lines after the anchor", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { systemPrompt: { ipythonAfter: ["rules"] } }),
		extensionsBefore: [(pi) => {
			pi.on("before_agent_start", (event) => ({
				systemPrompt: event.systemPrompt.replace("</rules>", `</rules>\n\n\n\n${GUIDELINES}`),
			}));
		}],
	});
	const { prompt } = await providerRequest(h);

	expect(prompt.split("<ipython>\n")).toHaveLength(2);
	expect(prompt).toContain("</rules>\n\n<ipython>\n");
	expect(prompt).toContain(`</ipython>\n\n\n\n${GUIDELINES}\n\n<docs>`);
});

test.each(["ipythonAfter", "ipythonBefore"] as const)("systemPrompt.%s can anchor to generated skills", async (key) => {
	h = await createHarness({
		setup: (dirs) => {
			writeConfigs(dirs, { systemPrompt: { [key]: ["skills"] } });
			const skillDir = join(dirs.agentDir, "skills", "csv-tricks");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(join(skillDir, "SKILL.md"), "---\nname: csv-tricks\ndescription: Parse CSV files fast.\n---\nUse pandas.\n");
		},
	});
	const prompt = await systemPrompt(h);

	expect(prompt).toContain(key === "ipythonAfter" ? "</skills>\n\n<ipython>" : "</ipython>\n\n<skills>");
	expect(prompt.indexOf("<ipython>")).toBeLessThan(prompt.indexOf("<cwd>"));
});

test("systemPrompt.ipythonAfter falls back to ipythonBefore when none of its sections is present", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { systemPrompt: { ipythonAfter: ["nonexistent"], ipythonBefore: ["cwd"] } }),
	});
	const { prompt } = await providerRequest(h);

	expect(prompt).toContain("</ipython>\n\n<cwd>");
	expect(prompt.indexOf("<ipython>")).toBeGreaterThan(prompt.indexOf("<docs>"));
});

test("an invalid systemPrompt.ipythonAfter is reported and the default placement stays", async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: (dirs) => writeConfigs(dirs, { systemPrompt: { ipythonAfter: "rules" } }),
	});
	expect(notices).toEqual([expect.stringContaining('"systemPrompt.ipythonAfter" must be an array of section tag names')]);
	const { prompt } = await providerRequest(h);
	expect(prompt).toContain("</ipython>\n\n<docs>");
});

test.each(["ipythonAfter", "ipythonBefore"] as const)("an invalid project %s reports the file and resets placement", async (key) => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: (dirs) => writeConfigs(
			dirs,
			{ systemPrompt: { ipythonAfter: ["tools"], ipythonBefore: ["cwd"] } },
			{ systemPrompt: { [key]: ["<bad>"] } },
		),
	});
	expect(notices).toEqual([expect.stringContaining(
		`${join(h.cwd, ".pi", "pi-ipython.json")}: "systemPrompt.${key}" must be an array of section tag names`,
	)]);
	expect(await systemPrompt(h)).toContain("</ipython>\n\n<docs>");
});

test("SYSTEM.md replaces pi's opening, tools, rules, and docs; the ipython section and APPEND_SYSTEM.md stay", async () => {
	h = await createHarness({
		setup: ({ agentDir }) => {
			writeFileSync(join(agentDir, "SYSTEM.md"), "You are a careful data analyst.");
			writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "Always cite your sources.");
		},
	});
	const { prompt } = await providerRequest(h);

	expect(prompt.startsWith("You are a careful data analyst.")).toBe(true);
	for (const name of ["tools", "rules", "docs"]) expect(prompt).not.toContain(`<${name}>`);
	expect(section(prompt, "addendum")).toBe("Always cite your sources.");
	// Before the first section pi renders after its docs.
	expect(prompt.indexOf("<ipython>\nYou have one tool")).toBeGreaterThan(0);
	expect(prompt.indexOf("<ipython>")).toBeLessThan(prompt.indexOf("<addendum>"));
	expect(prompt.indexOf("</ipython>")).toBeLessThan(prompt.indexOf("<cwd>"));
});

test("section examples in custom prompts stay intact and do not affect insertion", async () => {
	const custom = "~~~xml\r\n<ipython>\r\nExample only.\r\n</ipython>\r\n~~~";
	const append = "```xml\n<docs>\nExample docs.\n</docs>\n```";
	h = await createHarness({
		setup: ({ agentDir }) => {
			writeFileSync(join(agentDir, "SYSTEM.md"), custom);
			writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), append);
		},
	});
	const { prompt } = await providerRequest(h);
	const ipython = prompt.indexOf("<ipython>\nYou have one tool");
	expect(ipython).toBeGreaterThan(0);
	expect(ipython).toBeLessThan(prompt.indexOf("<addendum>"));
	expect(prompt.startsWith(custom)).toBe(true);
	expect(section(prompt, "addendum")).toBe(append);
});

test("complete sections in an earlier forced prompt are recognized without duplication", async () => {
	const ipython = "<ipython>Custom REPL instructions.</ipython>";
	const cwd = "<cwd>\r\n/custom\r\n</cwd>";
	h = await createHarness({
		setup: ({ agentDir }) => {
			const skillDir = join(agentDir, "skills", "csv-tricks");
			mkdirSync(skillDir, { recursive: true });
			writeFileSync(join(skillDir, "SKILL.md"), "---\nname: csv-tricks\ndescription: Parse CSV files fast.\n---\nUse pandas.\n");
		},
		extensionsBefore: [(pi) => {
			pi.on("before_agent_start", () => ({ systemPrompt: `${ipython}\r\n\r\n${cwd}` }));
		}],
	});
	const { prompt } = await providerRequest(h);
	expect(prompt.match(/<ipython>/g)).toEqual(["<ipython>"]);
	expect(prompt).toContain(ipython);
	expect(prompt.indexOf("<skills>")).toBeGreaterThan(0);
	expect(prompt.indexOf("</skills>")).toBeLessThan(prompt.indexOf(cwd));
});

test.each(["direct", "codemode", "deferred"] as const)("the ipython description explains harness discovery for %s tools; the prompt never mentions harness", async (exposure) => {
	h = await createHarness({
		extensions: [
			(pi) => pi.registerTool({
				name: "frobnicate",
				label: "frobnicate",
				description: "Frobnicate a widget.",
				exposure,
				parameters: Type.Object({}),
				execute: async () => ({ content: [], details: {} }),
			}),
		],
	});
	const { prompt, description } = await providerRequest(h);

	expect(prompt).not.toMatch(/await harness\.|`harness/);
	expect(prompt).not.toContain("frobnicate");
	const section = piSection(description)!;
	expect(section).toContain("await harness.tools.");
	expect(section).toContain("await harness.tools()");
	expect(section.endsWith("Before first using a tool, call `await harness.describe(name)` to read its schema, guidelines, and returns; for several tools, `import asyncio; ds = await asyncio.gather(*(harness.describe(n) for n in names))`.")).toBe(true);
	expect(section).toContain("await harness.describe_namespace(name)");
	expect(description.split("describe_namespace")).toHaveLength(2);
	expect(section).toContain("await harness.search(query: str, limit: int = 8, namespace: str | None = None)");
	expect(description.split("harness.search")).toHaveLength(2);
});

test("harnessTools.search false leaves harness.search out of the description and keeps the rest of the harness section", async () => {
	const frobnicate = (pi: ExtensionAPI) => pi.registerTool({
		name: "frobnicate",
		label: "frobnicate",
		description: "Frobnicate a widget.",
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: {} }),
	});
	h = await createHarness({ extensions: [frobnicate] });
	const on = (await providerRequest(h)).description;
	await h.dispose();
	h = await createHarness({
		setup: ({ cwd }) => {
			mkdirSync(join(cwd, ".pi"), { recursive: true });
			writeFileSync(join(cwd, ".pi", "pi-ipython.json"), JSON.stringify({ harnessTools: { search: false } }));
		},
		extensions: [frobnicate],
	});
	const off = (await providerRequest(h)).description;
	expect(off).not.toContain("harness.search(");
	expect(off).toContain("await harness.tools()");
	const searchLine = on.split("\n").find((line) => line.includes("harness.search"))!;
	expect(on.replace(`${searchLine}\n`, "")).toBe(off);
});

test("excluded tools do not enable the harness section", async () => {
	h = await createHarness({
		extensions: [(pi) => {
			for (const exposure of ["hidden", "model-only"] as const) {
				pi.registerTool({
					name: exposure,
					label: exposure,
					description: "Unavailable to Cells.",
					exposure,
					parameters: Type.Object({}),
					execute: async () => ({ content: [], details: {} }),
				});
			}
			pi.registerTool({
				name: "dispatcher",
				label: "dispatcher",
				description: "Reaches other tools.",
				reachesTools: () => "all",
				parameters: Type.Object({}),
				execute: async () => ({ content: [], details: {} }),
			});
		}],
	});
	expect(h.session.getAllTools().some((tool) => tool.sourceInfo.source === "builtin")).toBe(true);
	const { prompt, description } = await providerRequest(h);
	expect(prompt).not.toContain("await harness.");
	expect(description).not.toContain("await harness.");
});

test("the harness section follows tools added and hidden between runs", async () => {
	let api!: ExtensionAPI;
	h = await createHarness({ extensions: [(pi) => { api = pi; }] });
	const register = (exposure: ToolExposure) => api.registerTool({
		name: "late",
		label: "late",
		description: "Registered after session startup.",
		exposure,
		parameters: Type.Object({}),
		execute: async () => ({ content: [], details: {} }),
	});
	expect(piSection((await providerRequest(h)).description)).toBeUndefined();
	register("codemode");
	expect(piSection((await providerRequest(h)).description)).toContain("await harness.tools()");
	register("hidden");
	expect(piSection((await providerRequest(h)).description)).toBeUndefined();
});

test("tools registered by a later before_agent_start handler appear in the first request", async () => {
	h = await createHarness({
		extensions: [(pi) => {
			pi.on("before_agent_start", async () => {
				await Promise.resolve();
				pi.registerTool({
					name: "late_startup",
					label: "late",
					description: "Registered by a later startup handler.",
					exposure: "codemode",
					parameters: Type.Object({}),
					execute: async () => ({ content: [], details: {} }),
				});
			});
		}],
	});
	expect(piSection((await providerRequest(h)).description)).toContain("await harness.tools()");
});

test("the harness section follows the live callable set within one run", async () => {
	let api!: ExtensionAPI;
	const register = (exposure: ToolExposure) => api.registerTool({
		name: "toggle",
		label: "toggle",
		description: "Hide this Harness tool.",
		exposure,
		parameters: Type.Object({}),
		execute: async () => {
			register("hidden");
			return { content: [], details: {} };
		},
	});
	h = await createHarness({
		extensions: [(pi) => {
			api = pi;
			register("codemode");
		}],
	});
	const requests: ProviderRequest[] = [];
	h.setResponses([
		(context) => {
			requests.push(seen(context));
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "await harness.tools.toggle()" }), { stopReason: "toolUse" });
		},
		(context) => {
			requests.push(seen(context));
			return fauxAssistantMessage("done");
		},
	]);
	await h.session.prompt("hide the tool");
	expect(requests).toHaveLength(2);
	expect(piSection(requests[0]!.description)).toContain("await harness.tools()");
	expect(piSection(requests[1]!.description)).toBeUndefined();
	// The prompt is fixed for the run.
	expect(requests[1]!.prompt).toBe(requests[0]!.prompt);
});

test("an invalid parallelWorkPrompt is reported and the valid global value is retained", async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: (dirs) => writeConfigs(dirs, { parallelWorkPrompt: false }, { parallelWorkPrompt: "false" }),
	});
	expect(await systemPrompt(h)).not.toContain("Fan out commands");
	expect(notices).toEqual([expect.stringContaining('"parallelWorkPrompt" must be true or false')]);
});
