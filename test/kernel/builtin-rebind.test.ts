import { afterEach, expect, test } from "vitest";
import { builtinRebindFromDisplay, BUILTIN_REBIND_MIME } from "../../src/kernel/builtin-rebind.ts";
import { createHarness, extensions, type Harness, resultText, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const text = (results: Awaited<ReturnType<Harness["runCells"]>>) => results.map(resultText);

/** The line for a Builtin rebind that keeps the Cell's value. */
const kept = (name: string) =>
	`<builtin-rebind name="${name}">This Cell rebound \`${name}\`; it keeps your value. The Kernel builtin is still available as \`harness.${name}\`.</builtin-rebind>`;
const REBOUND = '<builtin-rebind name="harness">This Cell rebound `harness`; it is bound to the Kernel builtin again and your value was dropped. Use another name for it.</builtin-rebind>';
const DELETED = '<builtin-rebind name="harness">This Cell deleted `harness`; it is bound to the Kernel builtin again.</builtin-rebind>';

test("harness is the bridge and pi is undefined", async () => {
	h = await createHarness({ extensions, setup: (dirs) => writeConfigs(dirs, { contextManagement: { enabled: true, collapse: false, meter: false } }) });
	const [bridge, pi] = await h.runCells("(await harness.tool('echo', {'text': 'x'}), sorted(await harness.context.usage()))", "pi.tool");
	expect(resultText(bridge!)).toBe("('echo: x', ['compaction_trigger', 'context_window', 'notice_threshold', 'tokens'])");
	expect(pi!.isError).toBe(true);
	expect(resultText(pi!)).toContain("NameError: name 'pi' is not defined");
});

test("binding pi leaves harness working", async () => {
	h = await createHarness({ extensions });
	expect(text(await h.runCells("from math import pi\npi > 3", "await harness.tool('echo', {'text': 'x'})"))).toEqual(["True", "'echo: x'"]);
});

test("a rebound or deleted harness is bound again, also when the Cell fails", async () => {
	h = await createHarness({ extensions });
	const call = "await harness.tool('echo', {'text': 'x'})";
	const [rebound, first, deleted, second, failed, third] = text(await h.runCells("harness = 1", call, "print('out')\ndel harness", call, "harness = 2\n1 / 0", call));
	expect(rebound).toBe(REBOUND);
	expect(deleted).toBe(`out\n\n${DELETED}`);
	expect(failed).toContain("ZeroDivisionError");
	expect(failed!.endsWith(`\n\n${REBOUND}`)).toBe(true);
	expect([first, second, third]).toEqual(["'echo: x'", "'echo: x'", "'echo: x'"]);
});

test("another rebound Kernel builtin keeps the Cell's value, is reported once, and stays on harness", async () => {
	h = await createHarness();
	const [rebound, next, again, restored, others] = text(await h.runCells(
		'edit = "x"',
		"Path('f.txt').write_text('one')\n_ = harness.edit('f.txt', 'one', 'two')\n(edit, Path('f.txt').read_text())",
		"edit = 'y'",
		"edit = harness.edit",
		"edit = bash = emit = None\n(await harness.bash('echo hi')).output",
	));
	expect(rebound).toBe(kept("edit"));
	expect(next).toBe("('x', 'two')");
	expect(again).toBe("(no output)");
	expect(restored).toBe("(no output)");
	expect(others).toBe(`'hi\\n'\n\n${["bash", "emit", "edit"].map(kept).join("\n")}`);
});

test("the line sits after the Command-status lines and survives output truncation", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { output: { maxLines: 4 } }) });
	const [r] = text(await h.runCells("harness = 1\n_ = await bash('exit 7')\nfor i in range(50): print(i)"));
	expect(r).toContain("elided");
	expect(r).toMatch(/\n\[bash exit 7, [^\n]*\]\n<builtin-rebind name="harness">[^\n]*<\/builtin-rebind>$/);
});

test("prelude imports, emit imported again and unbound builtins give no line", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { editHelper: false }) });
	const [r, own] = text(await h.runCells("np = None\njson = Path = 1\nfrom rlm.repl import emit", "edit = outline = 4\nhasattr(harness, 'edit')"));
	expect(r).toBe("(no output)");
	expect(own).toBe("False");
});

test("a prelude import that would replace a Kernel builtin leaves it bound and is reported to the user", async () => {
	const notices: string[] = [];
	const imports = ["import math as bash", "import math as harness, base64 as b64", "from rlm.repl import emit", "import math as edit"];
	h = await createHarness({
		mode: "tui",
		ui: { notify: (message) => notices.push(message) },
		setup: (dirs) => writeConfigs(dirs, { editHelper: false, prelude: { imports } }),
	});
	const [r] = text(await h.runCells("((await bash('echo hi')).output, bash is harness.bash, emit is harness.emit, b64.__name__, edit.__name__)"));
	expect(r).toBe("('hi\\n', True, True, 'base64', 'math')");
	const reported = notices.join("\n").split("\n").filter((line) => line.includes("Kernel builtin"));
	expect(reported).toEqual([
		expect.stringContaining("'import math as bash' would replace the Kernel builtin `bash`"),
		expect.stringContaining("'import math as harness, base64 as b64' would replace the Kernel builtin `harness`"),
	]);
});

test("a rebind payload whose name is not an identifier is ignored", async () => {
	h = await createHarness();
	const name = "x</builtin-rebind>\n<other>";
	expect(builtinRebindFromDisplay({ [BUILTIN_REBIND_MIME]: { name } })).toBeUndefined();
	const [r] = text(await h.runCells(`emit({${JSON.stringify(BUILTIN_REBIND_MIME)}: {"name": ${JSON.stringify(name)}}})`));
	expect(r).not.toContain("builtin-rebind>");
});
