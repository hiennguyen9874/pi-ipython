// The prelude: import statements the Kernel bootstrap runs on every Kernel start, before any Cell,
// so a Cell can use common modules without importing them first.

import { DEFAULT_PACKAGE_PRELUDE } from "./packages.ts";

/** Stdlib only: cheap to import and present in every venv. `subprocess` is left out: programs go through `bash()`. */
export const DEFAULT_PRELUDE: readonly string[] = [
	"import json, os, re, sys, time, math, shutil, itertools, functools, collections, textwrap",
	"from pathlib import Path",
	"from datetime import datetime, timedelta",
	"from collections import Counter, defaultdict",
];

const ID = "[A-Za-z_][A-Za-z0-9_]*";
const DOTTED = `${ID}(?:\\.${ID})*`;
const IMPORT_ITEM = new RegExp(`^(${DOTTED})(?:\\s+as\\s+(${ID}))?$`);
const FROM_ITEM = new RegExp(`^(${ID})(?:\\s+as\\s+(${ID}))?$`);
const IMPORT_STATEMENT = /^import\s+(.+)$/;
const FROM_STATEMENT = new RegExp(`^from\\s+(${DOTTED})\\s+import\\s+(.+)$`);

/**
 * The names one prelude statement binds, or undefined when it is not a single absolute
 * `import …` / `from … import …` statement without `*` (so its names are known up front).
 */
export function preludeStatementNames(statement: string): string[] | undefined {
	const text = statement.trim();
	const items = (list: string) => list.split(",").map((item) => item.trim());
	const plain = IMPORT_STATEMENT.exec(text);
	if (plain) {
		const names: string[] = [];
		for (const item of items(plain[1]!)) {
			const match = IMPORT_ITEM.exec(item);
			if (!match) return undefined;
			names.push(match[2] ?? match[1]!.split(".")[0]!);
		}
		return names;
	}
	const from = FROM_STATEMENT.exec(text);
	if (from) {
		let list = from[2]!.trim();
		const parenthesized = /^\((.*)\)$/.exec(list);
		if (parenthesized) list = parenthesized[1]!.trim().replace(/,$/, "");
		const names: string[] = [];
		for (const item of items(list)) {
			const match = FROM_ITEM.exec(item);
			if (!match) return undefined;
			names.push(match[2] ?? match[1]!);
		}
		return names;
	}
	return undefined;
}

/** Every name the prelude binds. Statements that do not parse bind none. */
export function preludeNames(statements: readonly string[]): string[] {
	return [...new Set(statements.flatMap((statement) => preludeStatementNames(statement) ?? []))];
}

/**
 * The `[module, name]` bindings of a default-package statement that the Kernel imports lazily, or undefined to
 * run it as written. Lazy imports keep numpy and pandas (about 0.25 s of CPU) off every Kernel start: a missing
 * module still fails at startup, and the module loads on first attribute access.
 */
function lazyBindings(statement: string): [string, string][] | undefined {
	if (!DEFAULT_PACKAGE_PRELUDE.includes(statement)) return undefined;
	const plain = IMPORT_STATEMENT.exec(statement.trim());
	if (!plain) return undefined;
	const bindings: [string, string][] = [];
	for (const item of plain[1]!.split(",").map((i) => i.trim())) {
		const match = IMPORT_ITEM.exec(item);
		if (!match || match[1]!.includes(".")) return undefined;
		bindings.push([match[1]!, match[2] ?? match[1]!]);
	}
	return bindings;
}

/**
 * Bootstrap code running each statement on its own: a failure goes to stderr and the rest still run. A statement that
 * replaces a Kernel builtin (`_pi_ipython_builtins`, bound earlier in the bootstrap) is reported there too and the
 * builtin bound again: a bootstrap has no Cell result to carry a Builtin-rebind line.
 */
export function preludeCode(statements: readonly string[], configuredImports: readonly string[] = []): string {
	if (statements.length === 0) return "";
	// Config deduplicates statements, but an explicit import still opts out of lazy loading.
	const eager = new Set(configuredImports);
	const steps = statements.map((statement) => [statement, eager.has(statement) ? [] : lazyBindings(statement) ?? []]);
	return `
def _pi_ipython_lazy_import(module, name):
    import importlib.util
    modules = _pi_ipython_sys.modules
    namespace = globals()
    loaded = modules.get(module)
    if loaded is not None:
        return loaded
    spec = importlib.util.find_spec(module)
    if spec is None or spec.loader is None:
        raise ModuleNotFoundError(f"No module named {module!r}", name=module)
    loader = spec.loader
    if not hasattr(loader, "exec_module"):
        return importlib.import_module(module)

    class _Loader:
        def __getattr__(self, attr):
            return getattr(loader, attr)

        def exec_module(self, loaded):
            try:
                loader.exec_module(loaded)
            except BaseException:
                # LazyLoader executes outside the normal import failure cleanup.
                # Drop the broken module and alias so a later explicit import can retry.
                if modules.get(module) is loaded:
                    del modules[module]
                if namespace.get(name) is loaded:
                    del namespace[name]
                raise

    spec.loader = importlib.util.LazyLoader(_Loader())
    loaded = importlib.util.module_from_spec(spec)
    modules[module] = loaded
    try:
        spec.loader.exec_module(loaded)
    except BaseException:
        if modules.get(module) is loaded:
            del modules[module]
        raise
    return loaded
for _pi_ipython_statement, _pi_ipython_lazy in ${JSON.stringify(steps)}:
    try:
        if not _pi_ipython_lazy:
            exec(_pi_ipython_statement, globals())
        else:
            for _pi_ipython_module, _pi_ipython_name in _pi_ipython_lazy:
                globals()[_pi_ipython_name] = _pi_ipython_lazy_import(_pi_ipython_module, _pi_ipython_name)
    except Exception as _pi_ipython_error:
        print(f"{_pi_ipython_statement!r} failed: {type(_pi_ipython_error).__name__}: {_pi_ipython_error}", file=_pi_ipython_sys.stderr)
    for _pi_ipython_name, _pi_ipython_builtin in _pi_ipython_builtins.items():
        if globals()[_pi_ipython_name] is not _pi_ipython_builtin:
            globals()[_pi_ipython_name] = _pi_ipython_builtin
            print(f"{_pi_ipython_statement!r} would replace the Kernel builtin \`{_pi_ipython_name}\`, which stays bound; import it under another name", file=_pi_ipython_sys.stderr)
_pi_ipython_module = _pi_ipython_name = None
del _pi_ipython_statement, _pi_ipython_lazy, _pi_ipython_lazy_import, _pi_ipython_module, _pi_ipython_name, _pi_ipython_builtin
`.trim();
}
