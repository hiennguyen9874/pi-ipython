import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, resultText, systemPrompt, writeConfigs } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

const OUTLINE_RULE = "- To read source code, start with `print(outline(path))`, not `cat` or `read_text()`: it gives a file's line count, signatures, and 1-based line ranges. Outline all the files you plan to read in one Cell (`for p in paths: print(p, outline(p))`), then print only the ranges the task needs (`sed -n 'a,bp'`, or `splitlines()[a-1:b]`). `rg -n` hits can give the ranges instead. Print a whole file only when it has under 200 lines or you need every part of it.";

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

const C_SOURCE = `struct point { int x; };

static int double_it(int x) {
    return x * 2;
}

int main(void) {
    return double_it(21);
}

static int
triple_it(
    int x
) {
    return x * 3;
}

typedef int count_t;
count_t
count(void) { return 1; }

int
forward(int x);
`;

// The errors Cell uses mkfifo.
test.skipIf(process.platform === "win32")("with tree-sitter-language-pack installed, outline() lists C and Python structure and the prompt says to use it", async () => {
	h = await createHarness({
		setup: (dirs) => {
			writeConfigs(dirs, { python: { defaultPackages: false, packages: ["tree-sitter-language-pack"] } });
			mkdirSync(join(dirs.cwd, "pkg"));
			writeFileSync(join(dirs.cwd, "pkg", "repo.py"), SOURCE);
			writeFileSync(join(dirs.cwd, "pkg", "sample.c"), C_SOURCE);
			writeFileSync(join(dirs.cwd, "pkg", "broken.py"), "def ok(a):\n    return a\n\ndef broken(:\n    pass\n");
			writeFileSync(join(dirs.cwd, "pkg", "notes.unknownext"), "hello\n");
			writeFileSync(join(dirs.cwd, "pkg", "big.py"), "x = 1\n".repeat(400_000));
			execFileSync("mkfifo", [join(dirs.cwd, "pkg", "pipe.py")]);
		},
	});
	const [outlinedC, outlined, broken, errors, timeout] = await h.runCells(
		"print(outline('pkg/sample.c'))",
		"print(outline('pkg/repo.py'))",
		"print(outline(Path('pkg/broken.py')))",
		[
			"for p in ['pkg', 'pkg/notes.unknownext', 'pkg/big.py', 'pkg/pipe.py']:",
			"    try:",
			"        outline(p)",
			"    except Exception as e:",
			"        print(type(e).__name__, e)",
		].join("\n"),
		[
			"import tree_sitter_language_pack as pack",
			"from types import SimpleNamespace",
			"from unittest.mock import Mock, patch",
			"load = Mock(side_effect=pack.AcquisitionTimeoutError('fixture'))",
			"if hasattr(pack, 'get_language_with_deadline'):",
			"    stub = patch.object(pack, 'get_language_with_deadline', load)",
			"else:",
			"    stub = patch.object(pack, 'Pack', SimpleNamespace(default=lambda: SimpleNamespace(language_with_deadline=load)))",
			"with stub:",
			"    try:",
			"        outline('pkg/sample.c')",
			"    except RuntimeError as error:",
			"        print(error)",
			"load.assert_called_once_with('c', 30.0)",
		].join("\n"),
	);
	expect(resultText(outlinedC!)).toBe([
		"23 lines",
		"",
		"types:",
		"  struct point {int x;}; [1]",
		"",
		"fns:",
		"  static int double_it(int x) [3-5]",
		"  int main(void) [7-9]",
		"  static int triple_it(int x) [11-16]",
		"  count_t count(void) [19-20]",
		"  int forward(int x); [22-23]",
		"",
		"other:",
		"  typedef int count_t; [18]",
	].join("\n"));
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
		"IsADirectoryError outline() takes a file, not a directory: pkg. Pass one of its source files.",
		"ValueError outline() does not support pkg/notes.unknownext: unknown language. Read the file instead.",
		"ValueError pkg/big.py is too large to outline (over 2097152 bytes); read the lines you need instead.",
		"ValueError outline() takes a regular file: pkg/pipe.py",
	].join("\n"));

	expect(resultText(timeout!)).toBe(
		"outline() timed out after 30s loading the c parser. Retry or download it ahead of time in the Kernel with " +
		"`from tree_sitter_language_pack import get_language; get_language('c')`. If offline, read the file instead.",
	);

	const prompt = await systemPrompt(h);
	expect(prompt).toContain(`- Batch steps whose intermediate results you do not need to see. Print just enough: slices, counts.\n${OUTLINE_RULE}\n- Edit files with \`edit(path, old, new)\``);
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

test.skipIf(process.platform === "win32")("with python.source project and the package in the project venv, outline is bound but the prompt does not mention it", async () => {
	h = await createHarness({
		setup: (dirs) => {
			const venv = join(dirs.cwd, ".venv");
			execFileSync("uv", ["venv", "--quiet", "--python", "3.13", venv]);
			const site = execFileSync(join(venv, "bin", "python"), ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"], {
				encoding: "utf8",
			}).trim();
			// Binding needs only the import to succeed.
			writeFileSync(join(site, "tree_sitter_language_pack.py"), "");
			writeConfigs(dirs, { python: { source: "project" } });
		},
	});
	const [r] = await h.runCells("callable(outline)");
	expect(resultText(r!)).toBe("True");
	expect(await systemPrompt(h)).not.toContain("outline");
});
