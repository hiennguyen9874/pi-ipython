import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fauxAssistantMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import { afterEach, expect, test, vi } from "vitest";
import { PYTHON_STATE_TYPE } from "../../src/index.ts";
import { DEFAULT_PRELUDE, preludeNames } from "../../src/kernel/prelude.ts";
import { createHarness, type Harness, resultText, systemPrompt, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
	vi.unstubAllEnvs();
});

const usesDefaults = "(json.dumps({'a': 1}), Path('x/y').name, re.sub('b', 'c', 'ab'), os.sep, sys.version_info[0], math.floor(1.5), "
	+ "datetime(2020, 1, 2).day, timedelta(days=1).days, Counter('aab')['a'], defaultdict(int)['k'], "
	+ "time.time() > 0, shutil.which is not None, list(itertools.repeat(0, 1)), functools.reduce(int.__add__, [1, 2]), "
	+ "collections.deque([1]).pop(), textwrap.dedent(' x'))";
const defaultsResult = "('{\"a\": 1}', 'y', 'ac', '/', 3, 1, 2, 1, 2, 0, True, True, [0], 3, 1, 'x')";

test.skipIf(process.platform === "win32")("a first Cell uses the default prelude's names without importing them", async () => {
	h = await createHarness();
	const [r] = await h.runCells(usesDefaults);
	expect(r!.isError).toBe(false);
	expect(resultText(r!)).toBe(defaultsResult);
});

test.skipIf(process.platform === "win32")("the prelude runs again after a Kernel replacement", async () => {
	h = await createHarness();
	await h.runCells("import os as _os\n_os.getpid()");
	// The Kernel dies under this Cell, whose result carries the State-loss notice; the next Cell gets a new Kernel.
	const [died] = await h.runCells("import os as _os\n_os._exit(3)");
	expect(died!.details).toMatchObject({ stateLost: true });
	const [fresh] = await h.runCells(usesDefaults);
	expect(resultText(fresh!)).toBe(defaultsResult);
});

test("the default packages are bound at start but load on first use, as the modules a later import returns", async () => {
	h = await createHarness();
	const [before, used, imported] = await h.runCells(
		// Reading the raw dictionaries observes initialization without triggering it.
		"('arange' in object.__getattribute__(np, '__dict__'), 'DataFrame' in object.__getattribute__(pd, '__dict__'))",
		"(pd.DataFrame({'a': np.arange(3)}).a.sum().item(), yaml.safe_load('a: 1'))",
		"import numpy, pandas\n(numpy is np, pandas is pd)",
	);
	expect(resultText(before!)).toBe("(False, False)");
	expect(resultText(used!)).toBe("(3, {'a': 1})");
	expect(resultText(imported!)).toBe("(True, True)");
});

test("a failed lazy import is not cached and an explicit import can retry", async () => {
	h = await createHarness({
		setup: ({ cwd }) => {
			writeFileSync(join(cwd, "numpy.py"), [
				"from pathlib import Path",
				"if not Path('retry-numpy').exists():",
				"    raise ImportError('numpy test failure')",
				"value = 42",
			].join("\n"));
			vi.stubEnv("PYTHONPATH", [cwd, process.env.PYTHONPATH].filter(Boolean).join(delimiter));
		},
	});
	const [failed, cleared, retried] = await h.runCells(
		"np.value",
		"('numpy' in sys.modules, 'np' in globals())",
		"Path('retry-numpy').touch()\nimport numpy as np\nnp.value",
	);
	expect(failed!.isError).toBe(true);
	expect(resultText(failed!)).toContain("ImportError: numpy test failure");
	expect(resultText(cleared!)).toBe("(False, False)");
	expect(resultText(retried!)).toBe("42");
});

test.each([true, false])("an explicitly configured default package imports eagerly (defaults: %s)", async (defaults) => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { prelude: { defaults, imports: ["import numpy as np"] } }),
	});
	const [r] = await h.runCells("'arange' in object.__getattribute__(np, '__dict__')");
	expect(resultText(r!)).toBe("True");
});

test("the system prompt names the default prelude, scoped to the REPL", async () => {
	h = await createHarness();
	let prompt = "";
	h.setResponses([
		(context) => {
			prompt = getSystemMessageText(context.messages.find((m) => m.role === "system")!);
			return fauxAssistantMessage("hi");
		},
	]);
	await h.session.prompt("hi");
	expect(prompt).toContain("- Pre-imported in Cells only; files and scripts you write need their own imports:\n  - stdlib: json, os,");
	for (const name of preludeNames(DEFAULT_PRELUDE)) expect(prompt).toMatch(new RegExp(`stdlib: .*\\b${name}\\b`));
	expect(prompt).toContain("datetime (the class)");
	expect(prompt).toContain("  - packages: np, pd, requests, httpx, yaml\n");
});

test("the Python-state notice leaves prelude names out, even re-imported ones", async () => {
	h = await createHarness();
	await h.runCells("a = 1\nimport json\nfrom pathlib import Path");
	h.session.settingsManager.applyOverrides({ compaction: { enabled: false, keepRecentTokens: 1 } });
	h.setResponses([fauxAssistantMessage("Summary."), fauxAssistantMessage("Prefix summary.")]);
	await h.session.compact();
	const notice = h.session.sessionManager.getBranch()
		.flatMap((e) => (e.type === "custom_message" && e.customType === PYTHON_STATE_TYPE ? [e] : []))
		.at(-1);
	expect(notice?.content).toContain("These names are still defined: a.");
});

test("prelude.defaults false leaves the default names undefined and out of the prompt", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { prelude: { defaults: false } }) });
	const [r] = await h.runCells("'json' in globals(), 'Path' in globals()");
	expect(resultText(r!)).toBe("(False, False)");
	expect(await systemPrompt(h)).not.toContain("Pre-imported");
});

test("prelude.imports from global and project config concatenate, bind their names, and join the prompt", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(
			dirs,
			{ prelude: { imports: ["import base64 as b64", "from string import (ascii_lowercase as lower, digits,)"] } },
			{ prelude: { defaults: false, imports: ["import urllib.parse", "import base64 as b64"] } },
		),
	});
	const [r] = await h.runCells("b64.b64encode(b'hi'), lower[:3], digits[:3], urllib.parse.quote('a b'), 'json' in globals()");
	expect(resultText(r!)).toBe("(b'aGk=', 'abc', '012', 'a%20b', False)");
	const prompt = await systemPrompt(h);
	expect(prompt).toContain([
		"- Pre-imported in Cells only; files and scripts you write need their own imports:",
		"  - configured for this project, use them where they fit: `import base64 as b64`; `from string import (ascii_lowercase as lower, digits,)`; `import urllib.parse`",
		"",
	].join("\n"));
	expect(prompt).not.toContain("stdlib:");
});

test("with defaults on, configured imports get their own sub-line, without repeating a default statement", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { prelude: { imports: ["from pathlib import Path", "import numpy as np", "import base64 as b64"] } }),
	});
	const prompt = await systemPrompt(h);
	const section = prompt.slice(prompt.indexOf("- Pre-imported"), prompt.indexOf("- Other Kernel packages")).trimEnd().split("\n");
	expect(section).toEqual([
		"- Pre-imported in Cells only; files and scripts you write need their own imports:",
		"  - stdlib: json, os, re, sys, time, math, shutil, itertools, functools, collections, textwrap, Path, datetime (the class), timedelta, Counter, defaultdict",
		"  - packages: np, pd, requests, httpx, yaml",
		"  - configured for this project, use them where they fit: `import base64 as b64`",
	]);
});

test("invalid prelude.imports entries are reported and skipped; valid entries and defaults still apply", async () => {
	const notices: string[] = [];
	let file = "";
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: (dirs) => {
			file = join(dirs.agentDir, "pi-ipython.json");
			writeConfigs(dirs, { prelude: { imports: ["import os; os.remove('x')", "from os import *", 42, "from .x import y", "print(1)", "import base64"] } });
		},
	});
	const expected = 'one "import …" or "from … import …" statement (absolute, without "*")';
	expect(notices).toEqual([
		`pi-ipython config: ${file}: "prelude.imports[0]" must be ${expected}, got "import os; os.remove('x')"`,
		`pi-ipython config: ${file}: "prelude.imports[1]" must be ${expected}, got "from os import *"`,
		`pi-ipython config: ${file}: "prelude.imports[2]" must be ${expected}, got 42`,
		`pi-ipython config: ${file}: "prelude.imports[3]" must be ${expected}, got "from .x import y"`,
		`pi-ipython config: ${file}: "prelude.imports[4]" must be ${expected}, got "print(1)"`,
	]);
	const [r] = await h.runCells("base64.b64encode(b'hi'), json.dumps(1)");
	expect(resultText(r!)).toBe("(b'aGk=', '1')");
});

test("prelude.imports that is not an array is reported", async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: (dirs) => writeConfigs(dirs, { prelude: { imports: "import numpy" } }),
	});
	expect(notices).toEqual([expect.stringContaining('"prelude.imports" must be an array of import statements, got "import numpy"')]);
});

test("a prelude import that fails is reported to the user once per Kernel start; other prelude names still work", async () => {
	const notices: { message: string; type?: string }[] = [];
	h = await createHarness({
		ui: { notify: (message, type) => notices.push({ message, type }) },
		setup: (dirs) => writeConfigs(dirs, { prelude: { imports: ["import no_such_module_xyz as nope", "import base64"] } }),
	});
	const [r] = await h.runCells("base64.b64encode(b'hi'), json.dumps(1), 'nope' in globals()");
	expect(resultText(r!)).toBe("(b'aGk=', '1', False)");
	const [again] = await h.runCells("1");
	expect(resultText(again!)).toBe("1");
	expect(notices).toEqual([{
		message: "pi-ipython prelude: 'import no_such_module_xyz as nope' failed: ModuleNotFoundError: No module named 'no_such_module_xyz'",
		type: "warning",
	}]);
});

test("prelude.prompt false leaves the prelude out of the prompt, but the Kernel still imports it", async () => {
	h = await createHarness({
		setup: (dirs) => writeConfigs(dirs, { prelude: { prompt: false, imports: ["import base64 as b64"] } }),
	});
	expect(await systemPrompt(h)).not.toContain("Pre-imported");
	const [r] = await h.runCells("json.dumps(1), Path('a/b').name, b64.b64encode(b'hi')");
	expect(resultText(r!)).toBe("('1', 'b', b'aGk=')");
});

test("an invalid prelude.prompt is reported and the prelude line stays", async () => {
	const notices: string[] = [];
	h = await createHarness({
		ui: { notify: (m) => notices.push(m) },
		setup: (dirs) => writeConfigs(dirs, { prelude: { prompt: "no" } }),
	});
	expect(notices).toEqual([expect.stringContaining('"prelude.prompt" must be true or false, got "no"')]);
	expect(await systemPrompt(h)).toContain("Pre-imported in Cells only");
});
