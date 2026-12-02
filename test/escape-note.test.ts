import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const NOTE_HEADING = "[escape note]";

test("a Cell with suspicious escapes in non-raw strings runs, and its result ends with the escape note", async () => {
	h = await createHarness();
	const [regex, backspace, failed] = await h.runCells(
		String.raw`import re
re.findall('\s+', 'a b')`,
		String.raw`len('\b')`,
		String.raw`n = int('\d')`,
	);

	expect(regex?.isError).toBe(false);
	const regexText = resultText(regex!);
	expect(regexText).toContain("[' ']");
	expect(regexText.slice(regexText.indexOf(NOTE_HEADING))).toMatch(/^\[escape note\][^\n]*r'\.\.\.'[^\n]*\n- line 2: '\\s\+' \(\\s is invalid[^\n]*\)$/);

	expect(backspace?.isError).toBe(false);
	const backspaceText = resultText(backspace!);
	expect(backspaceText.startsWith("1\n")).toBe(true);
	expect(backspaceText).toMatch(/\n\n\[escape note\][^\n]*\n- line 1: '\\b' \(\\b is a backspace\)$/);

	// A Cell that fails at run time still ran, so it gets the note after its traceback.
	expect(failed?.isError).toBe(true);
	expect(resultText(failed!)).toMatch(/ValueError[^\n]*\n\n\[escape note\][^\n]*\n- line 1: '\\d' \(\\d is invalid[^\n]*\)$/);
});

test("a Cell using only raw strings and intended escapes gets no note", async () => {
	h = await createHarness();
	const [r] = await h.runCells(String.raw`import re
# '\s' in a comment is not a string
(re.findall(r'\s+', 'a b'), rf'\d{1}', rb'\b', 'tab\tnew\n', '\x41\u00e9')`);
	expect(r?.isError).toBe(false);
	expect(resultText(r!)).not.toContain(NOTE_HEADING);
	expect(r?.details).not.toHaveProperty("escapeNote");
});

test("a Cell that fails to parse gets its syntax error, not a note", async () => {
	h = await createHarness();
	const [r] = await h.runCells(String.raw`x = re.findall('\s+', 'a b'`);
	expect(r?.isError).toBe(true);
	const text = resultText(r!);
	expect(text).toContain("SyntaxError");
	expect(text).not.toContain(NOTE_HEADING);
});
