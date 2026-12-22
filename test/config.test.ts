import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createHarness, defaultKernelVenv, type Harness, resultText } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

test("README config defaults match a session without config files", async () => {
	h = await createHarness();
	const { config } = loadConfig(h.cwd, h.agentDir);
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
	const example = /^(?:These are the defaults|Defaults):\r?\n\s*```json\r?\n([\s\S]*?)\r?\n```/m.exec(readme);
	expect(example, "README defaults JSON block").not.toBeNull();
	expect(JSON.parse(example![1]!)).toEqual(config);

	const table = /^\| Key \| Default \| Effect \|\r?\n(?:\|.*\r?\n?)+/m.exec(readme);
	expect(table, "README config table").not.toBeNull();
	const documented = Object.fromEntries([...table![0].matchAll(/^\| (`[^|]+`) \| ([^|]+) \|/gm)]
		.flatMap(([, keys, defaults]) => keys!.split(" / ").map((key, i) => {
			const value = defaults!.split(" / ")[i]!.match(/^`([^\x60]+)`/)?.[1];
			return [key.slice(1, -1), value === undefined ? defaults : JSON.parse(value)];
		})));
	const expected = { "modelCalls.model": "unset", "modelCalls.classifier": "unset" };
	for (const [key, value] of Object.entries(config)) {
		if (typeof value === "object") {
			for (const [subkey, subvalue] of Object.entries(value)) {
				Object.assign(expected, { [`${key}.${subkey}`]: subvalue });
			}
		} else {
			Object.assign(expected, { [key]: value });
		}
	}
	expect(documented).toEqual(expected);
});

const managedVenv = defaultKernelVenv();
const whereCell = "import sys\n(sys.prefix, '%d.%d' % sys.version_info[:2])";

function writeGlobalConfig(agentDir: string, config: unknown): void {
	writeFileSync(join(agentDir, "pi-ipython.json"), JSON.stringify(config));
}

function writeProjectConfig(cwd: string, config: unknown): void {
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "pi-ipython.json"), typeof config === "string" ? config : JSON.stringify(config));
}

/** A project `.venv` with a module installed only there. */
function createProjectVenv(cwd: string): string {
	const venv = join(cwd, ".venv");
	execFileSync("uv", ["venv", "--quiet", "--python", "3.13", venv]);
	const python = join(venv, "bin", "python");
	const site = execFileSync(python, ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], {
		encoding: "utf8",
	}).trim();
	writeFileSync(join(site, "projpkg.py"), "VALUE = 'from project venv'\n");
	return venv;
}

test("the old piTools key is an unknown key without effect", async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ agentDir }) => writeGlobalConfig(agentDir, { piTools: { search: false }, harnessTools: { list: false } }),
	});
	expect(notices).toEqual([expect.stringMatching(/pi-ipython\.json: unknown key "piTools"$/)]);
	expect(loadConfig(h.cwd, h.agentDir).config.harnessTools).toEqual({ list: false, search: true, compact: false, api: false });
});

test("with no config files, the Kernel runs Python 3.13 in the managed uv venv and nothing is reported", async () => {
	const notices: string[] = [];
	h = await createHarness({ ui: { notify: (m) => notices.push(m) } });
	const [r] = await h.runCells(whereCell);
	expect(resultText(r!)).toBe(`('${managedVenv}', '3.13')`);
	expect(notices).toEqual([]);
});

test("python.source project runs the Kernel in the project's .venv, so its packages import", async () => {
	let venv = "";
	h = await createHarness({
		setup: ({ cwd }) => {
			venv = createProjectVenv(cwd);
			writeProjectConfig(cwd, { python: { source: "project" } });
		},
	});
	const [where, imported, mcpSdk] = await h.runCells(
		"import sys\nsys.prefix",
		"import projpkg\nprojpkg.VALUE",
		"import importlib.util\nimportlib.util.find_spec('mcp') is None",
	);
	expect(resultText(where!)).toBe(`'${venv}'`);
	expect(resultText(imported!)).toBe("'from project venv'");
	expect(resultText(mcpSdk!)).toBe("True");
});

test("a project value overrides the global value for the same key", async () => {
	h = await createHarness({
		setup: ({ cwd, agentDir }) => {
			createProjectVenv(cwd);
			writeGlobalConfig(agentDir, { python: { source: "project" } });
			writeProjectConfig(cwd, { python: { source: "uv" } });
		},
	});
	const [r] = await h.runCells("import sys\nsys.prefix");
	expect(resultText(r!)).toBe(`'${managedVenv}'`);
});

test("global config applies when the project does not set the key", async () => {
	let venv = "";
	h = await createHarness({
		setup: ({ cwd, agentDir }) => {
			venv = createProjectVenv(cwd);
			writeGlobalConfig(agentDir, { python: { source: "project" } });
			writeProjectConfig(cwd, { confirmEachCell: false });
		},
	});
	const [r] = await h.runCells("import sys\nsys.prefix");
	expect(resultText(r!)).toBe(`'${venv}'`);
});

test("an invalid value is reported with the file and key, and the session starts with the defaults", async () => {
	const notices: { message: string; type?: string }[] = [];
	let projectFile = "";
	h = await createHarness({
		ui: { notify: (message, type) => notices.push({ message, type }) },
		setup: ({ cwd }) => {
			projectFile = join(cwd, ".pi", "pi-ipython.json");
			writeProjectConfig(cwd, { python: { source: "conda", version: 3.13 } });
		},
	});
	expect(notices).toHaveLength(2);
	expect(notices.every((n) => n.type === "error" && n.message.includes(projectFile))).toBe(true);
	expect(notices[0]!.message).toContain('"python.source"');
	expect(notices[1]!.message).toContain('"python.version"');

	const [r] = await h.runCells(whereCell);
	expect(resultText(r!)).toBe(`('${managedVenv}', '3.13')`);
});

test("inherited property names are reported as unknown keys without preventing Cells", async () => {
	const notices: string[] = [];
	let globalFile = "";
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ agentDir }) => {
			globalFile = join(agentDir, "pi-ipython.json");
			writeGlobalConfig(agentDir, JSON.parse('{"constructor":true,"toString":true,"__proto__":true}'));
		},
	});
	expect(notices).toEqual(
		["constructor", "toString", "__proto__"].map((key) => `pi-ipython config: ${globalFile}: unknown key "${key}"`),
	);
	const [r] = await h.runCells(whereCell);
	expect(resultText(r!)).toBe(`('${managedVenv}', '3.13')`);
});

test.each(["2.7", "3.10", "3.10.9"])("unsupported Python %s is reported and defaults apply", async (version) => {
	const notices: string[] = [];
	let projectFile = "";
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ cwd }) => {
			projectFile = join(cwd, ".pi", "pi-ipython.json");
			writeProjectConfig(cwd, { python: { version } });
		},
	});
	expect(notices).toEqual([
		`pi-ipython config: ${projectFile}: "python.version" must be a Python version >=3.11 like "3.13", got "${version}"`,
	]);
	const [r] = await h.runCells(whereCell);
	expect(resultText(r!)).toBe(`('${managedVenv}', '3.13')`);
});

test("unparseable JSON and unknown keys are reported with the file", async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ cwd, agentDir }) => {
			writeGlobalConfig(agentDir, { pyhton: {} });
			writeProjectConfig(cwd, "{ not json");
		},
	});
	expect(notices).toEqual([
		expect.stringMatching(/agent[/\\]pi-ipython\.json: unknown key "pyhton"/),
		expect.stringMatching(/\.pi[/\\]pi-ipython\.json: invalid JSON/),
	]);
	const [r] = await h.runCells("1 + 1");
	expect(resultText(r!)).toBe("2");
});


function writeSettings(dir: string, settings: unknown): void {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
}

test('the "pi-ipython" section of pi\'s settings.json files configures a session', async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: ({ cwd, agentDir }) => {
			writeSettings(agentDir, { "pi-ipython": { output: { maxLines: 7 } } });
			writeSettings(join(cwd, ".pi"), { "pi-ipython": { confirmEachCell: false, output: { maxBytes: 1234 } } });
		},
	});
	expect(notices).toEqual([]);
	const { config } = loadConfig(h.cwd, h.agentDir, true);
	expect(config.output).toEqual({ maxBytes: 1234, maxLines: 7 });
	const [r] = await h.runCells("1 + 1");
	expect(resultText(r!)).toBe("2");
});

test("pi-ipython.json overrides settings.json in the same scope, and project settings.json overrides global pi-ipython.json", async () => {
	h = await createHarness({
		setup: ({ cwd, agentDir }) => {
			writeSettings(agentDir, { "pi-ipython": { output: { maxBytes: 1, maxLines: 1 }, prelude: { imports: ["import a"] } } });
			writeGlobalConfig(agentDir, { output: { maxBytes: 2, maxLines: 2 }, prelude: { imports: ["import b"] } });
			writeSettings(join(cwd, ".pi"), { "pi-ipython": { output: { maxBytes: 3 }, prelude: { imports: ["import c"] } } });
			writeProjectConfig(cwd, { prelude: { imports: ["import d"] } });
		},
	});
	const { config, errors } = loadConfig(h.cwd, h.agentDir, true);
	expect(errors).toEqual([]);
	expect(config.output).toEqual({ maxBytes: 3, maxLines: 2 });
	expect(config.prelude.imports).toEqual(["import a", "import b", "import c", "import d"]);
});

test("settings.json problems: a bad section is reported with the file, unparsable settings are left to pi", async () => {
	h = await createHarness({
		setup: ({ cwd, agentDir }) => {
			writeSettings(agentDir, { "pi-ipython": { pyhton: {} } });
			writeSettings(join(cwd, ".pi"), { "pi-ipython": true });
		},
	});
	const globalSettings = join(h.agentDir, "settings.json");
	expect(loadConfig(h.cwd, h.agentDir, true).errors).toEqual([
		`${globalSettings} ("pi-ipython"): unknown key "pyhton"`,
		`${join(h.cwd, ".pi", "settings.json")}: "pi-ipython" must be an object`,
	]);
	writeSettings(h.agentDir, "{ not json");
	writeSettings(join(h.cwd, ".pi"), { theme: "dark" });
	expect(loadConfig(h.cwd, h.agentDir, true).errors).toEqual([]);
});

test("an untrusted project's settings.json cannot configure model calls or packages", async () => {
	h = await createHarness({
		setup: ({ cwd }) => {
			writeSettings(join(cwd, ".pi"), { "pi-ipython": { modelCalls: { enabled: true }, python: { packages: ["evil"] } } });
		},
	});
	const { config, warnings } = loadConfig(h.cwd, h.agentDir, false);
	expect(config.modelCalls.enabled).toBe(false);
	expect(config.python.packages).toEqual([]);
	expect(warnings).toEqual([
		'Project "modelCalls" is ignored because the project is not trusted',
		'Project "python.packages" is ignored because the project is not trusted',
	]);
});
