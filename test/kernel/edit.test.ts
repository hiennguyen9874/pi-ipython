import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall, getCurrentTools, getSystemMessageText } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const EDIT_RULE = "- Edit files with `edit(path, old, new)`; it fails unless `old` occurs exactly once; to see the diff, leave the call last in the Cell or `print()` its result.";
const REPLACE_ONCE_RULE = "- Edit by replacing text that occurs exactly once; check the count first.";

const SOURCE = "def add(a, b):\n    return a - b\n\n\ndef sub(a, b):\n    return a - b\n";

/** The system prompt and `ipython` description of one request. */
async function request(harness: Harness): Promise<{ prompt: string; description: string }> {
	let seen = { prompt: "", description: "" };
	harness.setResponses([
		(context: Context) => {
			const system = context.messages.find((m) => m.role === "system");
			const tool = getCurrentTools(context.messages).find((t) => t.name === "ipython");
			seen = { prompt: system ? getSystemMessageText(system) : "", description: tool?.description ?? "" };
			return fauxAssistantMessage("hi");
		},
	]);
	await harness.session.prompt("hi");
	return seen;
}

test("edit() replaces a unique match and returns the diff; a Cell shows it only as the trailing expression", async () => {
	h = await createHarness({ setup: (dirs) => writeFileSync(join(dirs.cwd, "utils.py"), SOURCE) });
	const file = join(h.cwd, "utils.py");
	const [shown, assigned, looped, middle] = await h.runCells(
		"edit('utils.py', 'add(a, b):\\n    return a - b', 'add(a, b):\\n    return a + b')",
		"_ = edit('utils.py', 'def sub', 'def subtract')",
		"for old, new in [('a + b', 'b + a'), ('subtract', 'minus')]:\n    edit(Path('utils.py'), old, new)",
		"r = edit('utils.py', 'minus', 'sub')\n(r.path, r.line)",
	);
	expect(shown!.isError).toBe(false);
	expect(resultText(shown!)).toBe([
		"Edited utils.py:2",
		"  1 def add(a, b):",
		"- 2     return a - b",
		"+ 2     return a + b",
		"  3",
	].join("\n"));
	expect(resultText(assigned!)).toBe("(no output)");
	expect(resultText(looped!)).toBe("(no output)");
	expect(resultText(middle!)).toBe("('utils.py', 5)");
	expect(readFileSync(file, "utf8")).toBe("def add(a, b):\n    return b + a\n\n\ndef sub(a, b):\n    return a - b\n");
});

test("0 and N matches raise naming the count, and N's line numbers, and leave the file unchanged", async () => {
	h = await createHarness({ setup: (dirs) => writeFileSync(join(dirs.cwd, "utils.py"), SOURCE) });
	const [none, many] = await h.runCells(
		"edit('utils.py', 'return a * b', 'x')",
		"edit('utils.py', 'return a - b', 'return a + b')",
	);
	expect(none!.isError).toBe(true);
	expect(resultText(none!)).toContain("EditError: edit(): found 0 matches of old in utils.py; nothing written.");
	expect(many!.isError).toBe(true);
	expect(resultText(many!)).toContain(
		"EditError: edit(): found 2 matches of old in utils.py, at lines 2, 6; nothing written. Include more surrounding text so old occurs once.",
	);
	expect(readFileSync(join(h.cwd, "utils.py"), "utf8")).toBe(SOURCE);
});

test("a large change returns a diff capped at 3,000 characters with a note that it was cut, without slow matching", async () => {
	// Every seventh line changes: matching these lines up with difflib took seconds at 20,000 lines.
	const lines = (n: number, changed: boolean) =>
		Array.from({ length: n }, (_, i) => (changed && i % 7 === 0 ? `X ${i}\n` : `line ${i}\n`)).join("");
	const before = lines(20_000, false);
	h = await createHarness({ setup: (dirs) => writeFileSync(join(dirs.cwd, "big.txt"), before) });
	writeFileSync(join(h.cwd, "after.txt"), lines(20_000, true));
	const [r] = await h.runCells([
		"t = time.time()",
		"d = edit('big.txt', Path('big.txt').read_text(), Path('after.txt').read_text())",
		"print(time.time() - t < 2, len(repr(d)))",
		"d",
	].join("\n"));
	const [timing, ...diff] = resultText(r!).split("\n");
	const [fast, length] = timing!.split(" ");
	expect(fast).toBe("True");
	expect(Number(length)).toBeLessThanOrEqual(3000);
	expect(diff[0]).toBe("Edited big.txt:1");
	expect(diff.at(-1)).toMatch(/^… diff cut at 3000 characters; \d+ more lines\. Read the file for the rest\.$/);
	expect(readFileSync(join(h.cwd, "big.txt"), "utf8")).toBe(lines(20_000, true));
});

test("edit() keeps CRLF newlines, and a 0-match error in a mixed file points at the \\r", async () => {
	h = await createHarness({
		setup: (dirs) => {
			writeFileSync(join(dirs.cwd, "run.sh"), "#!/bin/sh\r\necho one\r\necho two\r\n");
			writeFileSync(join(dirs.cwd, "mixed.txt"), "a\r\nb\nc\n");
		},
	});
	const [r, mixed] = await h.runCells(
		"edit('run.sh', 'echo one\\necho two\\n', 'echo one\\necho 2\\necho three\\n')",
		"edit('mixed.txt', 'a\\nb', 'x')",
	);
	expect(r!.isError).toBe(false);
	expect(resultText(r!)).toBe(["Edited run.sh:3", "  2 echo one", "- 3 echo two", "+ 3 echo 2", "+ 4 echo three"].join("\n"));
	expect(readFileSync(join(h.cwd, "run.sh"), "utf8")).toBe("#!/bin/sh\r\necho one\r\necho 2\r\necho three\r\n");
	expect(resultText(mixed!)).toContain("found 0 matches of old in mixed.txt; nothing written. Read the current text and copy old from it exactly. The file has some CRLF line endings: include the \\r in old where it has one.");
	expect(readFileSync(join(h.cwd, "mixed.txt"), "utf8")).toBe("a\r\nb\nc\n");
});

test.skipIf(process.platform === "win32")("edit() keeps the file mode", async () => {
	h = await createHarness({
		setup: (dirs) => {
			writeFileSync(join(dirs.cwd, "run.sh"), "#!/bin/sh\necho one\n");
			chmodSync(join(dirs.cwd, "run.sh"), 0o755);
		},
	});
	const [r] = await h.runCells("edit('run.sh', 'one', 'two')");
	expect(r!.isError).toBe(false);
	expect(readFileSync(join(h.cwd, "run.sh"), "utf8")).toBe("#!/bin/sh\necho two\n");
	expect(statSync(join(h.cwd, "run.sh")).mode & 0o777).toBe(0o755);
});

test("the edit() rule replaces the replace-once rule, in the system prompt only", async () => {
	h = await createHarness();
	const { prompt, description } = await request(h);
	expect(prompt.split(EDIT_RULE)).toHaveLength(2);
	expect(prompt).not.toContain(REPLACE_ONCE_RULE);
	expect(description).not.toContain("edit(");
});

test("with editHelper off, edit is unbound and the prompt keeps the replace-once rule", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { editHelper: false }) });
	const [r] = await h.runCells("'edit' in globals()");
	expect(resultText(r!)).toBe("False");
	const { prompt, description } = await request(h);
	expect(prompt).toContain(REPLACE_ONCE_RULE);
	expect(prompt).not.toContain("edit(");
	expect(description).not.toContain("edit(");
});
