import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText, systemPrompt, writeConfigs } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const OUTLINE_RULE = "- Before reading a large source file, call `print(outline(path))` for its signatures and 1-based line ranges, then read only the lines you need (`sed -n 'a,bp'`, or `splitlines()[a-1:b]`).";

const SOURCE = `"""Module doc."""
import os
from typing import (
    Any,
)


class Repo:
    def connect(self, url: str) -> None:
        pass

    def fetch(
        self, id: int
    ) -> dict[str, Any]:
        return {}


def process(data: list) -> dict:
    def inner():
        pass
    return {}
`;

test("with tree-sitter-language-pack installed, outline() lists a file's structure and the prompt says to use it", async () => {
	h = await createHarness({
		setup: (dirs) => {
			writeConfigs(dirs, { python: { defaultPackages: false, packages: ["tree-sitter-language-pack"] } });
			mkdirSync(join(dirs.cwd, "pkg"));
			writeFileSync(join(dirs.cwd, "pkg", "repo.py"), SOURCE);
			writeFileSync(join(dirs.cwd, "pkg", "broken.py"), "def ok(a):\n    return a\n\ndef broken(:\n    pass\n");
			writeFileSync(join(dirs.cwd, "pkg", "notes.unknownext"), "hello\n");
		},
	});
	const [outlined, broken, errors] = await h.runCells(
		"print(outline('pkg/repo.py'))",
		"print(outline(Path('pkg/broken.py')))",
		[
			"for p in ['pkg', 'pkg/notes.unknownext']:",
			"    try:",
			"        outline(p)",
			"    except Exception as e:",
			"        print(type(e).__name__, e)",
		].join("\n"),
	);
	expect(resultText(outlined!)).toBe([
		"21 lines",
		"",
		"imports: [2-5]",
		"  import os",
		"  from typing import (Any)",
		"",
		"classes:",
		"  class Repo [8-15]",
		"    def connect(self, url: str) -> None [9-10]",
		"    def fetch(self, id: int) -> dict[str, Any] [12-15]",
		"",
		"fns:",
		"  def process(data: list) -> dict [18-21]",
	].join("\n"));
	const brokenText = resultText(broken!);
	expect(brokenText).toContain("5 lines\nnote: the file has syntax errors (first at line 4); entries may be missing or wrong.\n");
	expect(brokenText).toContain("  def ok(a) [1-2]\n");
	expect(resultText(errors!)).toBe([
		"IsADirectoryError outline() takes a file, not a directory: pkg",
		"ValueError outline() does not support pkg/notes.unknownext: unknown language. Read the file instead.",
	].join("\n"));

	const prompt = await systemPrompt(h);
	expect(prompt).toContain(`- Batch steps whose intermediate results you do not need to see. Print just enough: slices, counts, a handle's \`.tail()\`.\n${OUTLINE_RULE}\n- Edit by replacing a unique match`);
	// The model calls outline() instead of importing the package; with nothing else installed, only the install hint remains.
	expect(prompt).not.toContain("tree-sitter-language-pack");
	expect(prompt).not.toContain("Kernel packages:");
	expect(prompt).toContain("- Add a Kernel package with ");
}, 180_000);

test("without tree-sitter-language-pack, outline is unbound and the prompt does not mention it", async () => {
	h = await createHarness({ setup: (dirs) => writeConfigs(dirs, { python: { defaultPackages: false } }) });
	const [r] = await h.runCells("'outline' in globals()");
	expect(resultText(r!)).toBe("False");
	expect(await systemPrompt(h)).not.toContain("outline");
});
