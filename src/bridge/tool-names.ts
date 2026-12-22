// How a name or path means a Harness tool, shared by Bridged calls (`harness.tools.<name>`, `harness.describe`) and
// `harness.api`, so every lookup accepts the same spellings (#135, ADR 0012), and the call path a stub shows.

interface NamedTool {
	name: string;
	namespace?: { name: string; aliases?: readonly string[] };
}

/**
 * A name compared loosely, as pi 1.9 codemode compares tool members: lowercase, every character outside `[a-z0-9]`
 * removed. A leading `mcp__` (or `mcp.`, `mcp/`) is dropped too, so `github.get_me` finds `mcp__github__get_me`.
 */
export function looseToolKey(name: string): string {
	return name.trim().replace(/^mcp(?:__|[^a-z0-9_])/i, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Tools whose loose key equals `name`'s; none for a name with no letters or digits. */
export function looselyNamed<T extends { name: string }>(tools: readonly T[], name: string): T[] {
	const wanted = looseToolKey(name);
	return wanted === "" ? [] : tools.filter((tool) => looseToolKey(tool.name) === wanted);
}

/**
 * The tools `name` means: the exact name, else for a dotted path the tool in that namespace, else the loose spelling.
 * Several are an ambiguous name.
 */
export function matchTools<T extends NamedTool>(tools: readonly T[], name: string): T[] {
	const exact = tools.find((tool) => tool.name === name);
	if (exact) return [exact];
	const inNamespace = toolsInNamespace(tools, name);
	return inNamespace.length > 0 ? inNamespace : looselyNamed(tools, name);
}

/**
 * The tools a dotted `path` names inside a namespace, by its name or an alias; every dot may end the namespace. An
 * exact spelling beats a loose one, first of the namespace, then of the tool.
 */
export function toolsInNamespace<T extends NamedTool>(tools: readonly T[], path: string): T[] {
	const splits = [...path.matchAll(/\./g)].map(({ index }) => [path.slice(0, index), path.slice(index + 1)] as const);
	let best = 1;
	let found: T[] = [];
	for (const tool of splits.length > 0 ? tools : []) {
		const rank = Math.max(...splits.map(([namespace, local]) => {
			const inNamespace = spelled(namespaceLabels(tool), namespace);
			const named = inNamespace && spelled(localNames(tool), local);
			return named ? 2 * inNamespace + named : 0;
		}));
		if (rank > best) [best, found] = [rank, []];
		if (rank === best) found.push(tool);
	}
	return found;
}

/** 2 when `wanted` is one of `names`, 1 when it is a loose spelling of one, else 0. */
function spelled(names: readonly string[], wanted: string): 0 | 1 | 2 {
	if (names.includes(wanted)) return 2;
	const key = looseToolKey(wanted);
	return key !== "" && names.some((name) => looseToolKey(name) === key) ? 1 : 0;
}

/** What a path may call the tool's namespace, shortest MCP form first: `github`, `mcp__github`, then its aliases. */
function namespaceLabels({ namespace }: NamedTool): string[] {
	if (!namespace) return [];
	return [...new Set([namespace.name.replace(/^mcp__(?=.)/, ""), namespace.name, ...(namespace.aliases ?? [])])];
}

/** What a path may call the tool inside its namespace: its name without the namespace in front, then its whole name. */
function localNames(tool: NamedTool): string[] {
	const stripped = namespaceLabels(tool).flatMap((label) =>
		tool.name.toLowerCase().startsWith(label.toLowerCase())
			? /^(?:__|[^A-Za-z0-9])(.+)$/s.exec(tool.name.slice(label.length))?.[1] ?? []
			: []
	);
	return [...new Set([...stripped, tool.name])];
}

const PY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_KEYWORDS = new Set([
	"False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
	"else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or",
	"pass", "raise", "return", "try", "while", "with", "yield",
]);

/** Whether Python takes `name` as a variable or keyword-argument name. */
export function isPyName(name: string): boolean {
	return PY_IDENTIFIER.test(name) && !PY_KEYWORDS.has(name);
}

/** `name` with the characters an attribute cannot have as `_`, which the loose spelling ignores. */
function pyAttribute(name: string): string {
	const id = name.replace(/[^A-Za-z0-9_]/g, "_");
	return isPyName(id) ? id : `_${id}`;
}

/**
 * The path a Cell calls `tool` by, `harness.tools.github.create_issue`: the first attribute path that means only this
 * tool among `tools`, through its namespace when it has one, else its exact name as a subscript.
 */
export function callPath<T extends NamedTool>(tools: readonly T[], tool: T): string {
	const paths = [
		...namespaceLabels(tool).flatMap((label) => localNames(tool).map((local) => [label, local])),
		[tool.name],
	].map((path) => path.map(pyAttribute));
	for (const path of paths) {
		// Leading `__`: dunder attributes are not tools, and a class body mangles the others.
		if (path.some((part) => part.startsWith("__"))) continue;
		const matches = matchTools(tools, path.join("."));
		if (matches.length === 1 && matches[0] === tool) return `harness.tools.${path.join(".")}`;
	}
	return `harness.tools[${JSON.stringify(tool.name)}]`;
}
