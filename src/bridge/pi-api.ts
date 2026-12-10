// `pi.api(*items)` (#136): one lookup that answers with Call contracts, rendered as compact Python stubs.
//
// The lookup rules (names in any spelling, a namespace shown whole or as an index of its tool names past a budget,
// unmatched names searched for, the first search hits shown whole and the rest one line each, namespace headers once
// per answer, and schema rendering with a `$ref` expansion cap) are ported from pi's codemode discovery
// (packages/codemode/src/discovery.ts: `answerApi`, `Answer`, `findTools`, `findNamespaces`, `looseName`,
// `TypeWriter`), rendered as Python instead of TypeScript.
// Copyright (c) 2025 Mario Zechner
// MIT License, see LICENSE.

import type { ToolInfo } from "@earendil-works/pi-coding-agent";
import { rankTools, resolveSchemaRef } from "./tool-search.ts";

type Namespace = NonNullable<ToolInfo["namespace"]>;

export interface ApiOptions {
	/** `piTools.search`: whether query items (and unmatched names) are searched. */
	search: boolean;
	/** The tool's output schema, or undefined for a tool that returns its text. */
	outputSchema: (name: string) => unknown;
}

/** Results of a search unless it says `limit`. */
export const API_SEARCH_LIMIT = 6;
/** Search results after this many are one line each. */
const FULL_SEARCH_HITS = 2;
/** A namespace whose stubs are longer than this many characters is shown as an index of its tool names. */
export const API_NAMESPACE_BUDGET = 6000;
/** A whole answer is cut at this many characters. */
export const API_RESULT_CHARS = 20_000;
/** Namespace instructions in a header of a tool or a search hit; a namespace asked for by name shows them whole. */
const INSTRUCTIONS_CHARS = 400;
/** Namespace descriptions in headers and in the index. */
const SUMMARY_CHARS = 160;
/** A search hit's description up to this many characters is shown whole. */
const HIT_DESCRIPTION_CHARS = 600;
/** Characters of a parameter note in a search hit. */
const NOTE_CHARS = 120;
/** Levels of an output type a summary or search hit shows before `{…}`. */
const OUTLINE_DEPTH = 2;
/** Local `$ref` expansions per rendered schema, so shared definitions cannot blow up the answer. */
const MAX_REF_EXPANSIONS = 32;
/** Tools a bare name may mean (`get_me` for `mcp__github__get_me`) are listed up to this many. */
const MAX_NAME_MATCHES = 5;

/** Leads every answer that shows a signature: how a stub maps to a Bridged call. */
export const API_CALL_LINE = '# Call: await pi.tool("<name>", {"<param>": value, ...}); "= ..." marks an optional parameter.';

/** How much of a tool a stub shows: everything, a search hit, or the first sentence. */
type Detail = "full" | "hit" | "summary";

/**
 * Answer `pi.api(*items)`: each item is a tool name (its whole Call contract), a namespace name (its tools' stubs, or
 * an index of their names when large), `{ query, namespace?, limit? }` (a search), `{ namespace }` (the namespace),
 * or a string that names nothing (searched for). Without items, an index of every callable tool. Answers follow the
 * order of the items; text cut short ends with "…".
 */
export function answerApi(callable: readonly ToolInfo[], items: readonly unknown[], options: ApiOptions): string {
	const answer = new Answer(callable, options);
	if (items.length === 0) answer.index();
	for (const item of items) {
		if (isObject(item)) {
			const query = typeof item.query === "string" ? item.query.trim() : "";
			const namespace = typeof item.namespace === "string" && item.namespace !== "" ? item.namespace : undefined;
			const limit = Number.isInteger(item.limit) && (item.limit as number) > 0 ? item.limit as number : API_SEARCH_LIMIT;
			if (query !== "") answer.search(query, namespace, limit);
			else if (namespace !== undefined) answer.namespace(namespace);
			else answer.line('# pi.api() takes tool and namespace names, {"query": ..., "namespace": ...} and {"namespace": ...}');
			continue;
		}
		if (typeof item !== "string" || item.trim() === "") {
			answer.line('# pi.api() takes tool and namespace names, {"query": ..., "namespace": ...} and {"namespace": ...}');
			continue;
		}
		answer.name(item);
	}
	return answer.text();
}

class Answer {
	private readonly blocks: string[] = [];
	/** Namespaces whose header this answer has shown, and whether with whole instructions. */
	private readonly headers = new Map<string, "short" | "whole">();
	private readonly namespaces: Namespace[];
	private stubs = false;
	/** Titled object types this answer declares once and names where they are used. */
	private types = new TypeDeclarations();

	constructor(private readonly tools: readonly ToolInfo[], private readonly options: ApiOptions) {
		const seen = new Map<string, Namespace>();
		for (const tool of tools) if (tool.namespace && !seen.has(tool.namespace.name)) seen.set(tool.namespace.name, tool.namespace);
		this.namespaces = [...seen.values()];
	}

	line(text: string): void {
		this.blocks.push(text);
	}

	/** A string item: an exact tool name, else a namespace, else tools in a looser spelling, else a search. */
	name(name: string): void {
		const exact = this.tools.find((tool) => tool.name === name);
		if (exact) return this.toolStubs([exact]);
		const namespaces = findNamespaces(this.namespaces, name);
		if (namespaces.length > 0) {
			for (const namespace of namespaces) this.namespaceView(namespace);
			return;
		}
		const tools = findTools(this.tools, name);
		if (tools.length > 0) return this.toolStubs(tools);
		if (!this.options.search) {
			this.line(`# no namespace or tool named "${name}"; pi.api() lists every callable tool`);
			return;
		}
		this.search(name, undefined, API_SEARCH_LIMIT, `# no namespace or tool named "${name}"`);
	}

	/** Every callable tool by name: tools without a namespace, then each namespace with its count and summary. */
	index(): void {
		const lines = ['# Every callable Pi tool. pi.api("<tool>") shows its Call contract; pi.api("<namespace>") a namespace\'s tools.'];
		const plain = this.tools.filter((tool) => !tool.namespace).map((tool) => tool.name);
		if (plain.length > 0) lines.push(`Tools: ${plain.join(", ")}`);
		for (const namespace of [...this.namespaces].sort((a, b) => a.name.localeCompare(b.name))) {
			const tools = this.toolsOf(namespace);
			const summary = clip(oneLine(namespace.description), SUMMARY_CHARS);
			lines.push(
				`# ${namespace.name} (${count(tools.length, "tool")})${summary ? `: ${summary}` : ""}`,
				tools.map((tool) => tool.name).join(", "),
			);
		}
		if (this.tools.length === 0) lines.push("# none");
		this.blocks.push(lines.join("\n"));
	}

	namespace(name: string): void {
		const namespaces = findNamespaces(this.namespaces, name);
		if (namespaces.length === 0) this.line(`# no namespace named "${name}"`);
		for (const namespace of namespaces) this.namespaceView(namespace);
	}

	/** A namespace: whole Call contracts when they fit the budget, else first sentences, else an index of its tools. */
	private namespaceView(namespace: Namespace): void {
		if (this.fitting(namespace, "full") || this.fitting(namespace, "summary")) return;
		const tools = this.toolsOf(namespace);
		const examples = tools.slice(0, 2).map((tool) => JSON.stringify(tool.name)).join(", ");
		const search = this.options.search
			? `; search: pi.api({"query": "what you want to do", "namespace": ${JSON.stringify(namespace.name)}})`
			: "";
		this.blocks.push([
			this.header(namespace.name, true),
			`# ${count(tools.length, "tool")}; Call contracts of several at once: pi.api(${examples})${search}`,
			tools.map((tool) => tool.name).join(", "),
		].filter(Boolean).join("\n"));
	}

	/** Adds the namespace's tools at `detail` when they fit the budget; whether they did. */
	private fitting(namespace: Namespace, detail: Detail): boolean {
		const before = this.headers.get(namespace.name);
		const types = this.types;
		this.types = types.fork();
		const header = this.header(namespace.name, true);
		const stubs = this.toolsOf(namespace).map((tool) => this.stub(tool, detail)).join("\n\n");
		const text = header ? `${header}\n${stubs}` : stubs;
		if (text.length + this.types.size(types) > API_NAMESPACE_BUDGET) {
			if (before === undefined) this.headers.delete(namespace.name);
			else this.headers.set(namespace.name, before);
			this.types = types;
			return false;
		}
		this.stubs = true;
		this.blocks.push(text);
		return true;
	}

	/** Tools asked for by name, with their whole Call contracts, under their namespaces' headers. */
	private toolStubs(tools: readonly ToolInfo[]): void {
		this.stubs = true;
		this.blocks.push(tools
			.map((tool) => [this.header(tool.namespace?.name, false), this.stub(tool, "full")].filter(Boolean).join("\n"))
			.join("\n\n"));
	}

	/**
	 * The best matches: the first few as stubs, the rest one line each. Within namespaces small enough to show whole,
	 * those namespaces with their whole Call contracts instead. With search off, a namespace is shown instead.
	 */
	search(query: string, namespace: string | undefined, limit: number, unnamed?: string): void {
		const within = namespace === undefined ? undefined : findNamespaces(this.namespaces, namespace);
		if (within?.length === 0) {
			this.line(`# no namespace named "${namespace}"`);
			return;
		}
		if (!this.options.search) {
			if (within === undefined) {
				this.line("# search is turned off (piTools.search: false); pi.api() lists every callable tool");
				return;
			}
			this.line(`# search is turned off (piTools.search: false); showing namespace "${namespace}"`);
			for (const candidate of within) this.namespaceView(candidate);
			return;
		}
		if (within !== undefined) {
			const probe = new Answer(this.tools, this.options);
			if (within.every((candidate) => probe.fitting(candidate, "full"))) {
				for (const candidate of within) this.fitting(candidate, "full");
				return;
			}
		}
		const where = namespace === undefined ? "" : ` in ${namespace}`;
		const pool = within === undefined
			? this.tools
			: this.tools.filter((tool) => within.some((candidate) => candidate.name === tool.namespace?.name));
		const found = rankTools(pool, query, limit, within?.length === 1);
		if (found.length === 0) {
			this.line(unnamed ? `${unnamed}, and nothing matches it` : `# nothing matches "${query}"${where}`);
			return;
		}
		// Stubs apart by a blank line, as Python defs; the one-line hits after them together.
		const hits = found.slice(0, FULL_SEARCH_HITS).map((tool) => {
			this.stubs = true;
			return [this.header(tool.namespace?.name, false), this.stub(tool, "hit")].filter(Boolean).join("\n");
		});
		const rest = found.slice(FULL_SEARCH_HITS).map(brief);
		if (rest.length > 0) hits.push([...rest, '# whole Call contracts: pi.api("<name>", ...)'].join("\n"));
		const title = unnamed ? `${unnamed}; best matches for it` : `# best matches for "${query}"${where}`;
		this.blocks.push(`${title}\n${hits.join("\n\n")}`);
	}

	/**
	 * `# <namespace>: <description>` and its instructions, the first time the answer mentions the namespace; else
	 * empty. `whole` (a namespace asked for) shows long instructions whole, also after a short header.
	 */
	private header(name: string | undefined, whole: boolean): string {
		if (name === undefined) return "";
		const shown = this.headers.get(name);
		if (shown === "whole" || (shown === "short" && !whole)) return "";
		this.headers.set(name, whole ? "whole" : "short");
		const namespace = this.namespaces.find((candidate) => candidate.name === name);
		const description = oneLine(namespace?.description);
		// MCP namespaces take their description from the instructions' first line; it is not repeated.
		const instructionLines = trimBlankEdges(namespace?.instructions?.split(/\r?\n/) ?? []);
		if (description && oneLine(instructionLines[0]) === description) instructionLines.shift();
		const instructions = trimBlankEdges(instructionLines).join("\n");
		const lines = [`# ${name}${description ? `: ${clip(description, SUMMARY_CHARS)}` : ""}`];
		if (instructions && whole) lines.push(...instructions.split("\n").map((line) => `# ${line}`.trimEnd()));
		else if (instructions) {
			const text = oneLine(instructions);
			lines.push(text.length <= INSTRUCTIONS_CHARS ? `# ${text}` : `# ${clip(text, INSTRUCTIONS_CHARS)} (whole: pi.api(${JSON.stringify(name)}))`);
		}
		return lines.join("\n");
	}

	private toolsOf(namespace: Namespace): ToolInfo[] {
		return this.tools.filter((tool) => tool.namespace?.name === namespace.name);
	}

	private stub(tool: ToolInfo, detail: Detail): string {
		return stub(tool, detail, this.options.outputSchema(tool.name), this.types);
	}

	text(): string {
		const declarations = this.types.text();
		const text = [...(this.stubs ? [API_CALL_LINE] : []), ...(declarations ? [declarations] : []), ...this.blocks].join("\n\n");
		if (text.length <= API_RESULT_CHARS) return text;
		return `${clip(text, API_RESULT_CHARS)}\n# Cut at ${API_RESULT_CHARS} characters: ask for fewer items at once.`;
	}
}

/**
 * A tool as a Python stub: `async def <name>(<params>) -> <returns>:` and a docstring with its description, parameter
 * notes, guidelines, and return notes. A summary shows only the description's first sentence, marked `…` when there is
 * more, and outlines the return type; a search hit shows a short description whole and short notes.
 */
export function stub(tool: ToolInfo, detail: Detail, outputSchema: unknown, types?: TypeDeclarations): string {
	const description = tool.description?.trim() ?? "";
	const first = firstSentence(description);
	const whole = detail === "full" || (detail === "hit" && description.length <= HIT_DESCRIPTION_CHARS);
	const lines = whole ? description.split(/\r?\n/).map((line) => line.trimEnd()) : [first.length < description.length ? `${first} …` : first];
	const inputNotes: string[] = [];
	const input = parameters(tool.parameters, {
		notes: detail === "full" ? "whole" : detail === "hit" ? "short" : "none",
		depthLimit: Number.POSITIVE_INFINITY,
		out: inputNotes,
		types,
	});
	const outputNotes: string[] = [];
	const returns = outputSchema === undefined
		? "str"
		: render(outputSchema, {
			notes: detail === "full" ? "whole" : "none",
			depthLimit: detail === "full" ? Number.POSITIVE_INFINITY : OUTLINE_DEPTH,
			out: outputNotes,
			types,
		});
	const guidelines = detail === "full" ? (tool.promptGuidelines ?? []).map((g) => g.trim()).filter(Boolean) : [];
	const doc = trimBlankEdges(lines);
	if (inputNotes.length > 0) doc.push("", ...inputNotes);
	if (outputNotes.length > 0) doc.push("", "Returns:", ...outputNotes.map((note) => `  ${note}`));
	if (guidelines.length > 0) doc.push("", "Guidelines:", ...guidelines.map((g) => `- ${g}`));
	const name = PY_IDENTIFIER.test(tool.name) && !PY_KEYWORDS.has(tool.name) ? tool.name : undefined;
	const def = `async def ${name ?? pyIdentifier(tool.name)}(${input}) -> ${returns}:`;
	return [...(name ? [] : [`# pi.tool name: ${JSON.stringify(tool.name)}`]), def, docstring(doc)].join("\n");
}

/** A search hit past the first few: `name(a, b=...)  # summary`. */
function brief(tool: ToolInfo): string {
	const schema = isObject(tool.parameters) ? tool.parameters : {};
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const params = Object.keys(isObject(schema.properties) ? schema.properties : {})
		.sort((a, b) => Number(required.has(b)) - Number(required.has(a)))
		.map((name) => (required.has(name) ? name : `${name}=...`));
	const summary = firstSentence(tool.description?.trim() ?? "");
	return `${tool.name}(${params.join(", ")})${summary ? `  # ${summary}` : ""}`;
}

function docstring(lines: string[]): string {
	const escaped = lines.map((line) => line.replaceAll('"""', '\\"""'));
	if (escaped.length === 0) return "    ...";
	if (escaped.length === 1) return `    """${escaped[0]}"""`;
	return [`    """${escaped[0]}`, ...escaped.slice(1).map((line) => (line === "" ? "" : `    ${line}`)), '    """'].join("\n");
}

function trimBlankEdges(lines: string[]): string[] {
	let start = 0;
	let end = lines.length;
	while (start < end && lines[start]!.trim() === "") start++;
	while (end > start && lines[end - 1]!.trim() === "") end--;
	return lines.slice(start, end);
}

// Schemas as Python types.

interface RenderContext {
	/** Parameter or field notes: whole, cut to `NOTE_CHARS`, or none. */
	notes: "whole" | "short" | "none";
	/** Object nesting shown before `{…}`. */
	depthLimit: number;
	/** Where notes go, as `path: text` lines. */
	out: string[];
	/** Where titled object types are declared once; without it they are written out. */
	types?: TypeDeclarations;
	root?: unknown;
	resolving?: Set<string>;
	expansions?: number;
}

const PY_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PY_KEYWORDS = new Set([
	"False", "None", "True", "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del", "elif",
	"else", "except", "finally", "for", "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or",
	"pass", "raise", "return", "try", "while", "with", "yield",
]);

function pyIdentifier(name: string): string {
	const id = name.replace(/[^A-Za-z0-9_]/g, "_");
	return /^[0-9]/.test(id) || PY_KEYWORDS.has(id) ? `_${id}` : id || "_";
}

/**
 * The parameter list of a stub: the arguments object's properties as Python parameters, required ones first, each
 * optional one with its default or `= ...`. Arguments that are not an object of identifier-named properties are one
 * `args` parameter with their type, since `pi.tool` takes them as one dict.
 */
function parameters(schema: unknown, context: RenderContext): string {
	context.root = schema;
	const resolved = isObject(schema) && typeof schema.$ref === "string" ? resolveSchemaRef(schema.$ref, schema) : schema;
	if (!isObject(resolved) || !(resolved.type === "object" || (resolved.type === undefined && isObject(resolved.properties)))) {
		return `args: ${type(resolved, 0, context, "args")}`;
	}
	const properties = isObject(resolved.properties) ? Object.entries(resolved.properties) : [];
	if (properties.some(([name]) => !PY_IDENTIFIER.test(name) || PY_KEYWORDS.has(name))) {
		return `args: ${type(resolved, 0, context, "args")}`;
	}
	const params = members(resolved, 0, context, "").map(({ name, type, optional }) => `${name}: ${type}${optional}`);
	const extra = extraProperties(resolved, 0, context, "");
	if (extra !== undefined) params.push(`**kwargs: ${extra}`);
	return params.join(", ");
}

function render(schema: unknown, context: RenderContext): string {
	context.root = schema;
	return type(schema, 0, context, "");
}

function type(schema: unknown, depth: number, context: RenderContext, path: string): string {
	if (schema === true || schema === undefined) return "Any";
	if (schema === false) return "Never";
	if (!isObject(schema)) return "Any";
	if (typeof schema.$ref === "string") return reference(schema.$ref, depth, context, path);
	if ("const" in schema) return literal([schema.const]);
	if (Array.isArray(schema.enum)) return literal(schema.enum);
	const variants = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined;
	if (variants !== undefined) return union(variants.map((variant) => type(variant, depth, context, path)));
	if (Array.isArray(schema.allOf)) return allOf(schema, depth, context, path);
	const kind = schema.type;
	if (Array.isArray(kind)) return union(kind.map((entry) => type({ ...schema, type: entry }, depth, context, path)));
	switch (kind) {
		case "string":
			return "str";
		case "integer":
			return "int";
		case "number":
			return "float";
		case "boolean":
			return "bool";
		case "null":
			return "None";
		case "array": {
			// Tuple forms (`prefixItems`, an `items` array) are not drawn item by item.
			if (Array.isArray(schema.items) || Array.isArray(schema.prefixItems)) return "list";
			if (schema.items === undefined) return "list";
			return `list[${type(schema.items, depth, context, `${path}[]`)}]`;
		}
		case "object":
			return object(schema, depth, context, path);
		case undefined:
			if (isObject(schema.properties) || "additionalProperties" in schema) return object(schema, depth, context, path);
			if ("items" in schema) return type({ ...schema, type: "array" }, depth, context, path);
			return "Any";
		default:
			return "Any";
	}
}

function reference(ref: string, depth: number, context: RenderContext, path: string): string {
	context.resolving ??= new Set();
	context.expansions ??= 0;
	if (context.resolving.has(ref) || context.expansions >= MAX_REF_EXPANSIONS) return "Any";
	const target = resolveSchemaRef(ref, context.root);
	if (target === undefined) return "Any";
	context.expansions++;
	context.resolving.add(ref);
	try {
		return type(target, depth, context, path);
	} finally {
		context.resolving.delete(ref);
	}
}

/** `allOf` of object schemas merged into one object; anything else is shown as `Any` rather than guessed. */
function allOf(schema: Record<string, unknown>, depth: number, context: RenderContext, path: string): string {
	const parts = (schema.allOf as unknown[]).map((part) =>
		isObject(part) && typeof part.$ref === "string" ? resolveSchemaRef(part.$ref, context.root) : part
	);
	if (parts.length === 1 && !isObject(schema.properties)) return type(parts[0], depth, context, path);
	if (!parts.every((part) => isObject(part) && (part.type === "object" || isObject(part.properties)))) return "Any";
	const merged: Record<string, unknown> = { type: "object", properties: {}, required: [] };
	for (const part of [schema, ...parts] as Record<string, unknown>[]) {
		if (isObject(part.properties)) Object.assign(merged.properties as object, part.properties);
		if (Array.isArray(part.required)) (merged.required as unknown[]).push(...part.required);
	}
	return object(merged, depth, context, path);
}

function object(schema: Record<string, unknown>, depth: number, context: RenderContext, path: string): string {
	const properties = isObject(schema.properties) ? Object.keys(schema.properties) : [];
	if (properties.length === 0) {
		const extra = extraProperties(schema, depth, context, path);
		return extra === undefined ? "dict" : `dict[str, ${extra}]`;
	}
	if (depth >= context.depthLimit) return "{…}";
	// A nested titled type is declared once per answer, drawn whole; an outline cuts it at a depth that depends on
	// where it is used, so it is written out. Its notes are repeated under each path that uses it.
	const title = depth > 0 && context.types && context.depthLimit === Number.POSITIVE_INFINITY
			&& typeof schema.title === "string" && PY_IDENTIFIER.test(schema.title) && !PY_KEYWORDS.has(schema.title)
		? schema.title
		: undefined;
	if (title === undefined) return objectText(schema, depth, context, path);
	const key = `${context.notes}:${JSON.stringify(schema)}`;
	let declared = context.types!.get(title);
	if (declared === undefined) {
		const notes: string[] = [];
		const text = objectText(schema, depth, { ...context, out: notes }, "");
		declared = { key, text, notes };
		context.types!.set(title, declared);
	}
	// A different schema under a title already declared is written out.
	if (declared.key !== key) return objectText(schema, depth, context, path);
	context.out.push(...declared.notes.map((line) => (path ? `${path}.${line}` : line)));
	return title;
}

function objectText(schema: Record<string, unknown>, depth: number, context: RenderContext, path: string): string {
	const fields = members(schema, depth, context, path).map(({ name, type, optional }) => `${JSON.stringify(name)}: ${type}${optional}`);
	return `{${fields.join(", ")}}`;
}

interface Declaration {
	/** The notes mode and the schema, so a use with other notes or another schema is written out. */
	key: string;
	text: string;
	/** The type's field notes, relative to where it is used. */
	notes: string[];
}

/** The titled types one answer declares, as `Title = {...}` lines before its stubs. */
export class TypeDeclarations {
	private named = new Map<string, Declaration>();

	get(title: string): Declaration | undefined {
		return this.named.get(title);
	}

	set(title: string, declaration: Declaration): void {
		this.named.set(title, declaration);
	}

	/** A copy whose declarations can be kept by using it, or dropped. */
	fork(): TypeDeclarations {
		const copy = new TypeDeclarations();
		copy.named = new Map(this.named);
		return copy;
	}

	/** Characters these declarations add to `base`'s. */
	size(base: TypeDeclarations): number {
		return [...this.named].reduce((sum, [title, { text }]) => sum + (base.named.has(title) ? 0 : title.length + text.length + 4), 0);
	}

	text(): string {
		return [...this.named].map(([title, { text }]) => `${title} = ${text}`).join("\n");
	}
}

/** The type of properties beyond the named ones, or undefined when they are not described. */
function extraProperties(schema: Record<string, unknown>, depth: number, context: RenderContext, path: string): string | undefined {
	const additional = schema.additionalProperties;
	if (isObject(additional)) return type(additional, depth + 1, context, path ? `${path}.*` : "*");
	if (isObject(schema.patternProperties)) return "Any";
	return undefined;
}

/** An object's properties, required ones first, with notes added to `context.out` as they are drawn. */
function members(schema: Record<string, unknown>, depth: number, context: RenderContext, path: string) {
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const properties = Object.entries(isObject(schema.properties) ? schema.properties : {})
		.sort(([a], [b]) => Number(required.has(b)) - Number(required.has(a)));
	return properties.map(([name, property]) => {
		const at = path ? `${path}.${name}` : name;
		const index = context.out.length;
		const drawn = type(property, depth + 1, context, at);
		const text = note(property, context);
		// A property's note goes before the notes of what it holds.
		if (text) context.out.splice(index, 0, `${at}: ${text}`);
		const optional = required.has(name)
			? ""
			: isObject(property) && "default" in property
			? ` = ${pyLiteral(property.default)}`
			: " = ...";
		return { name, type: drawn, optional };
	});
}

function note(property: unknown, context: RenderContext): string {
	if (context.notes === "none" || !isObject(property) || typeof property.description !== "string") return "";
	const text = property.description.replace(/\s+/g, " ").trim().replace(/\.$/, "");
	return context.notes === "short" ? clip(text, NOTE_CHARS) : text;
}

/** `Literal[...]` of scalar values (`None` beside it); a non-scalar value cannot be one, so the type is `Any`. */
function literal(values: unknown[]): string {
	if (values.some((value) => value !== null && typeof value === "object")) return "Any";
	const scalars = values.filter((value) => value !== null);
	const types = [
		...(scalars.length > 0 ? [`Literal[${[...new Set(scalars.map(pyLiteral))].join(", ")}]`] : []),
		...(scalars.length < values.length ? ["None"] : []),
	];
	return types.length === 0 ? "Never" : types.join(" | ");
}

function union(types: string[]): string {
	const unique = [...new Set(types)];
	if (unique.includes("Any")) return "Any";
	return unique.length === 0 ? "Never" : unique.join(" | ");
}

/** A JSON value as a Python literal. */
function pyLiteral(value: unknown): string {
	if (value === null || value === undefined) return "None";
	if (value === true) return "True";
	if (value === false) return "False";
	if (typeof value === "number") return Number.isFinite(value) ? String(value) : "None";
	if (typeof value === "string") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(pyLiteral).join(", ")}]`;
	if (isObject(value)) return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${pyLiteral(v)}`).join(", ")}}`;
	return "None";
}

// Names in any spelling, as codemode's api() reads them.

/**
 * A name as models write it: lowercase, `.` and `/` as `__`, other characters invalid in identifiers as `_`, without
 * a leading `mcp__`. `GitHub`, `mcp__github` and `github` are one name; `github.get_me` is `github__get_me`.
 */
function looseName(name: string): string {
	return name.trim().replace(/[./]/g, "__").replace(/[^A-Za-z0-9_$]/g, "_").toLowerCase().replace(/^mcp__/, "");
}

/** The namespaces `name` names, in any spelling, by their name or an alias. */
function findNamespaces(namespaces: readonly Namespace[], name: string): Namespace[] {
	const wanted = looseName(name);
	return namespaces.filter((namespace) => [namespace.name, ...(namespace.aliases ?? [])].some((alias) => looseName(alias) === wanted));
}

/**
 * The tools `name` names in a looser spelling: by its full name (`docs.lookup` for `mcp__docs__lookup`); else with
 * its namespace in front (`billing.list_invoices` for `list_invoices` in `billing`); else tools whose name ends in
 * `__<name>` (`get_me` for `mcp__github__get_me`), so a spelling that fits several tools shows them all.
 */
function findTools(tools: readonly ToolInfo[], name: string): ToolInfo[] {
	const wanted = looseName(name);
	const named = tools.filter((tool) => looseName(tool.name) === wanted);
	if (named.length > 0) return named;
	const prefixed = tools.filter((tool) =>
		tool.namespace !== undefined && wanted === `${looseName(tool.namespace.name)}__${looseName(tool.name)}`
	);
	if (prefixed.length > 0) return prefixed;
	return tools.filter((tool) => looseName(tool.name).endsWith(`__${wanted}`)).slice(0, MAX_NAME_MATCHES);
}

// Text helpers.

/** The first sentence: up to the first period followed by whitespace, or the first line. "e.g." does not end it. */
function firstSentence(text: string): string {
	return (/^(?:[^.\n]|\.(?=\S))*\.?/.exec(text)?.[0] ?? text).trim();
}

function oneLine(text: string | undefined): string {
	return text?.replace(/\s+/g, " ").trim() ?? "";
}

/** `text` cut to at most `max` characters, ending with "…" when cut. */
function clip(text: string, max: number): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

function count(n: number, noun: string): string {
	return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
