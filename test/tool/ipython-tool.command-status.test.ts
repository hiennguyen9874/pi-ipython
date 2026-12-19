import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

test("a failed command the Cell awaited gets a Command-status line, and the Cell still succeeds", async () => {
	h = await createHarness();
	const [result] = await h.runCells('r = await bash("echo misleading; exit 7")\nprint(r.output)');
	expect(resultText(result!)).toMatch(/^misleading\n\n\n\[bash exit 7, \d+\.\ds: echo misleading; exit 7\]$/);
	expect(result!.isError).toBe(false);
});

test("a multi-line command shows its first line", async () => {
	h = await createHarness();
	const [result] = await h.runCells('r = await bash("false\\necho second")\nr.exit_code');
	expect(resultText(result!)).toMatch(/^0$/);
	const [failed] = await h.runCells('r = await bash("echo first\\nexit 2")\nNone');
	expect(resultText(failed!)).toMatch(/^\[bash exit 2, \d+\.\ds: echo first …\]$/);
});

test("a successful command adds no line", async () => {
	h = await createHarness();
	const [result] = await h.runCells('r = await bash("echo fine")\nprint(r.output, r.ok)');
	expect(resultText(result!)).toBe("fine\n True");
});

test("a command that traps SIGTERM and exits 0 after its timeout is reported as timed out", async () => {
	h = await createHarness();
	const [result] = await h.runCells(
		"r = await bash(\"trap 'exit 0' TERM; while :; do sleep 0.05; done\", timeout=0.5)\n(r.exit_code, r.timed_out, r.ok)",
	);
	const text = resultText(result!);
	expect(text).toMatch(/^\(0, True, False\)\n\n\[bash timed out \(0\.5s limit\), exit 0, \d+\.\ds: trap 'exit 0' TERM; while :; do sleep 0\.05; done\]$/);
	expect(result!.isError).toBe(false);
});

test("a handle awaited in a later Cell gets the line in that Cell", async () => {
	h = await createHarness();
	const [started, awaited] = await h.runCells('h = bash("sleep 0.2; exit 3")\nNone', "(await h).exit_code");
	expect(resultText(started!)).not.toContain("[bash ");
	expect(resultText(awaited!)).toMatch(/^3\n\n\[bash exit 3, \d+\.\ds: sleep 0\.2; exit 3\]$/);
});

test("a 10 MiB command printed in full still names its Command log after Cell truncation", async () => {
	h = await createHarness();
	const command = "yes 0123456789abcdef | head -c 10485760";
	const [failed, succeeded] = await h.runCells(
		`r = await bash(${JSON.stringify(`${command}; exit 1`)})\nprint(r.output)`,
		`r = await bash(${JSON.stringify(command)})\nprint(r.output)\nr.log_path`,
	);
	const status = /\n\[bash exit 1, \d+\.\ds: yes 0123456789abcdef \| head -c 10485760; exit 1; (?:full|latest) output in (\S+\.log)[\]\s.]/.exec(resultText(failed!));
	expect(status).not.toBeNull();
	expect(resultText(failed!)).toContain("elided, full output in");
	// A successful command adds no line, but `r.log_path` stays in the result's end.
	const text = resultText(succeeded!);
	expect(text).not.toContain("[bash ");
	expect(text).toMatch(/'[^']+\.log'$/);
});
