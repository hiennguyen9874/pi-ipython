// Listed Harness tools: the part of the `ipython` description that names callable `direct` and `codemode` tools.
//
// The round-robin budget selection and namespace markers are ported from pi's codemode tool
// (packages/coding-agent/src/extensions/codemode/tool.ts, `selectCatalog`, `createCodemodeDescription`).
// Copyright (c) 2025 Mario Zechner
// MIT License, see LICENSE.

import type { ToolLoadout, ToolNamespace } from "@earendil-works/pi-coding-agent";

/** Fixed budget for the listed tool entries, in estimated tokens. */
export const PI_TOOL_LIST_BUDGET = 3000;
/** Budget for the whole compact listing (`harnessTools.compact`), intro and omission line included, in estimated tokens. */
export const COMPACT_PI_TOOL_LIST_BUDGET = 1000;
/** Characters kept of a namespace's first description line in the compact listing. */
const COMPACT_SUMMARY_CHARS = 160;
const CHARS_PER_TOKEN = 4;

export interface PiToolListOptions {
	/** `harnessTools.compact`: names and one line per namespace instead of a line per tool. */
	compact: boolean;
	/** `harnessTools.search`: whether the compact listing's lookup hint may mention searching. */
	search: boolean;
	/** `harnessTools.api`: point the listing's lookups at `harness.api` instead of `harness.tools`, `harness.search` and `harness.describe`. */
	api: boolean;
}

interface Entry {
	name: string;
	line: string;
	cost: number;
}

interface Group {
	namespace: ToolNamespace | undefined;
	entries: Entry[];
}

/**
 * The listing appended to the `ipython` description, or undefined when no callable tool has `direct` or
 * `codemode` exposure. `bridged` holds the names Cells may call; `deferred` tools are never listed, so
 * tools registering late with that exposure (MCP by default) leave the description unchanged. With `compact`
 * (`harnessTools.compact`, off by default) the listing is `listPiToolsCompactly` instead.
 */
export function listPiTools(
	loadout: ToolLoadout,
	bridged: ReadonlySet<string>,
	options: PiToolListOptions,
): string | undefined {
	if (options.compact) return listPiToolsCompactly(loadout, bridged, options);
	const groups = new Map<string, Group>([["", { namespace: undefined, entries: [] }]]);
	let count = 0;
	for (const tool of loadout.callable) {
		const exposure = loadout.getExposure(tool.name);
		if (!bridged.has(tool.name) || (exposure !== "direct" && exposure !== "codemode")) continue;
		const namespace = loadout.getNamespace(tool.name);
		const key = namespace ? `ns:${namespace.name}` : "";
		const group = groups.get(key) ?? { namespace, entries: [] };
		groups.set(key, group);
		const summary = tool.description.trim().split("\n")[0]?.trim();
		const line = summary ? `- \`${tool.name}\`: ${summary}` : `- \`${tool.name}\``;
		group.entries.push({ name: tool.name, line, cost: Math.ceil(line.length / CHARS_PER_TOKEN) });
		count++;
	}
	if (count === 0) return undefined;

	// Tools without a namespace first, then namespaces by name.
	const ordered = [...groups.values()].sort((a, b) =>
		a.namespace === undefined ? -1 : b.namespace === undefined ? 1 : a.namespace.name.localeCompare(b.namespace.name)
	);
	const shown = selectEntries(ordered, PI_TOOL_LIST_BUDGET);
	const sections = [
		options.api
			? "Harness tools you can call from Python with `await harness.tools.<name>(...)`; `await harness.api(name)` shows a tool's Call contract. This list may be incomplete: `await harness.api()` lists every callable tool."
			: "Harness tools you can call from Python with `await harness.tools.<name>(...)`; `await harness.describe(name)` shows a tool's parameters. This list may be incomplete: `await harness.tools()` lists every callable tool.",
	];
	for (const { namespace, entries } of ordered) {
		const visible = entries.filter((entry) => shown.has(entry.name));
		const lines = visible.map((entry) => entry.line);
		if (namespace) {
			// Only tools that did not fit the budget are counted as not listed.
			const marker = visible.length === entries.length
				? ""
				: visible.length === 0
				? " (tools not listed)"
				: " (some tools not listed)";
			const description = namespace.description?.trim();
			lines.unshift(`## ${namespace.name}${marker}${description ? `\n${description}` : ""}`);
		}
		if (lines.length > 0) sections.push(lines.join("\n"));
	}
	return sections.join("\n\n");
}

/**
 * The compact listing (`harnessTools.compact`, #144): the names of namespace-less `direct` and `codemode` tools on one
 * line, then one line per namespace holding any callable tool (`deferred` ones included, such as MCP servers) with
 * its tool count and the first line of its description, and one shared hint for listing a namespace's tools. Tools
 * inside a namespace and namespace-less `deferred` tools are not named, so the intro always marks the list as
 * possibly incomplete and points at `harness.tools()`, which enumerates (`harness.search` only ranks matches), or with `api` at
 * `harness.api()` and `harness.api(namespace)`, which enumerate (a `harness.api` query only ranks matches). Everything
 * fits `COMPACT_PI_TOOL_LIST_BUDGET`; namespace lines are placed before names, and what does not fit is counted on
 * a last line. Undefined when there is nothing to list.
 */
function listPiToolsCompactly(
	loadout: ToolLoadout,
	bridged: ReadonlySet<string>,
	{ search, api }: PiToolListOptions,
): string | undefined {
	const names: string[] = [];
	const namespaces = new Map<string, { namespace: ToolNamespace; tools: number }>();
	for (const tool of loadout.callable) {
		const exposure = loadout.getExposure(tool.name);
		if (!bridged.has(tool.name) || exposure === "hidden") continue;
		const namespace = loadout.getNamespace(tool.name);
		if (namespace) {
			const entry = namespaces.get(namespace.name) ?? { namespace, tools: 0 };
			entry.tools++;
			namespaces.set(namespace.name, entry);
		} else if (exposure === "direct" || exposure === "codemode") names.push(tool.name);
	}
	if (names.length === 0 && namespaces.size === 0) return undefined;

	const name = (n: string) => `\`${n}\``;
	const lookup = api
		? "`await harness.api(name)` with a namespace's name shows its tools"
			+ (search ? "; `await harness.api({\"query\": query, \"namespace\": name})` finds matching ones." : ".")
		: "List a namespace's tools with `[t for t in await harness.tools() if t[\"namespace\"] == name]`"
			+ (search ? "; find matching ones with `await harness.search(query, namespace=name)`." : ".");
	const intro = [
		`Harness tools you can call from Python with \`await harness.tools.<name>(...)\`, listed compactly: tools without a namespace by name, then one line per namespace with its tool count. This list may be incomplete: \`await ${api ? "harness.api()" : "harness.tools()"}\` lists every callable tool.`,
		...(namespaces.size > 0 ? [lookup] : []),
	].join(" ");
	const namespaceLines = [...namespaces.values()]
		.sort((a, b) => a.namespace.name.localeCompare(b.namespace.name))
		.map(({ namespace, tools }) => {
			const summary = clip(namespace.description?.trim().split(/\r?\n/)[0]?.trim() ?? "", COMPACT_SUMMARY_CHARS);
			return `- ${name(namespace.name)} (${tools} tool${tools === 1 ? "" : "s"})${summary ? `: ${summary}` : ""}`;
		});
	const namesPrefix = "- Tools: ";

	// Reserve room for the largest possible omission line, then place namespace lines before names.
	const omissionLine = (tools: number, groups: number) => {
		const parts = [
			...(groups > 0 ? [`${groups} namespace${groups === 1 ? "" : "s"}`] : []),
			...(tools > 0 ? [`${tools} tool${tools === 1 ? "" : "s"}`] : []),
		];
		return `${parts.join(" and ")} not listed.`;
	};
	let remaining = COMPACT_PI_TOOL_LIST_BUDGET * CHARS_PER_TOKEN - intro.length
		- (2 + omissionLine(names.length, namespaceLines.length).length);
	const shownNamespaces: string[] = [];
	for (const line of namespaceLines) {
		if (line.length + 1 > remaining) break;
		shownNamespaces.push(line);
		remaining -= line.length + 1;
	}
	const shownNames: string[] = [];
	remaining -= namesPrefix.length + 1;
	for (const n of names) {
		const cost = name(n).length + (shownNames.length > 0 ? 2 : 0);
		if (cost > remaining) break;
		shownNames.push(name(n));
		remaining -= cost;
	}

	const lines = [
		...(shownNames.length > 0 ? [`${namesPrefix}${shownNames.join(", ")}`] : []),
		...shownNamespaces,
	];
	const omittedTools = names.length - shownNames.length;
	const omittedNamespaces = namespaceLines.length - shownNamespaces.length;
	if (omittedTools > 0 || omittedNamespaces > 0) lines.push(omissionLine(omittedTools, omittedNamespaces));
	return [intro, lines.join("\n")].join("\n\n");
}

/** `text` cut to at most `max` characters, ending with "…" when cut. */
function clip(text: string, max: number): string {
	const chars = [...text];
	return chars.length <= max ? text : `${chars.slice(0, max - 1).join("").trimEnd()}…`;
}

/**
 * Pick the entries that fit the budget: in each round every group places its cheapest remaining entry; a
 * group whose next entry does not fit drops out while the others continue.
 */
function selectEntries(groups: readonly Group[], budget: number): Set<string> {
	const queues = groups.map((group) => [...group.entries].sort((a, b) => a.cost - b.cost));
	const shown = new Set<string>();
	let remaining = budget;
	let active = queues.filter((queue) => queue.length > 0);
	while (active.length > 0) {
		active = active.filter((queue) => {
			const next = queue[0]!;
			if (next.cost > remaining) return false;
			remaining -= next.cost;
			shown.add(next.name);
			queue.shift();
			return queue.length > 0;
		});
	}
	return shown;
}
