// Listed Pi tools: the part of the `ipython` description that names callable `direct` and `codemode` tools.
//
// The round-robin budget selection and namespace markers are ported from pi's codemode tool
// (packages/coding-agent/src/extensions/codemode/tool.ts, `selectCatalog`, `createCodemodeDescription`).
// Copyright (c) 2025 Mario Zechner
// MIT License, see LICENSE.

import type { ToolLoadout, ToolNamespace } from "@earendil-works/pi-coding-agent";

/** Fixed budget for direct/codemode tool entries, in estimated tokens. */
export const PI_TOOL_LIST_BUDGET = 3000;
/** Separate budget for the entire deferred namespace section, including its heading and omission count. */
export const DEFERRED_NAMESPACE_BUDGET = 1000;
const CHARS_PER_TOKEN = 4;

interface Entry {
	name: string;
	line: string;
	cost: number;
}

interface Group {
	namespace: ToolNamespace | undefined;
	entries: Entry[];
}

/** List callable direct/codemode tools and summarize namespaces containing deferred tools. */
export function listPiTools(loadout: ToolLoadout, bridged: ReadonlySet<string>, search = true): string | undefined {
	const groups = new Map<string, Group>([["", { namespace: undefined, entries: [] }]]);
	let count = 0;
	const deferred = new Map<string, ToolNamespace>();
	for (const tool of loadout.callable) {
		const exposure = loadout.getExposure(tool.name);
		if (!bridged.has(tool.name)) continue;
		const namespace = loadout.getNamespace(tool.name);
		if (exposure === "deferred") {
			if (namespace) deferred.set(namespace.name, namespace);
			continue;
		}
		if (exposure !== "direct" && exposure !== "codemode") continue;
		const key = namespace ? `ns:${namespace.name}` : "";
		const group = groups.get(key) ?? { namespace, entries: [] };
		groups.set(key, group);
		const summary = tool.description.trim().split("\n")[0]?.trim();
		const line = summary ? `- \`${tool.name}\`: ${summary}` : `- \`${tool.name}\``;
		group.entries.push({ name: tool.name, line, cost: Math.ceil(line.length / CHARS_PER_TOKEN) });
		count++;
	}
	if (count === 0 && deferred.size === 0) return undefined;

	// Tools without a namespace first, then namespaces by name.
	const ordered = [...groups.values()].sort((a, b) =>
		a.namespace === undefined ? -1 : b.namespace === undefined ? 1 : a.namespace.name.localeCompare(b.namespace.name)
	);
	const shown = selectEntries(ordered, PI_TOOL_LIST_BUDGET);
	const sections = count ? [
		"Pi tools you can call from Python with `await pi.tool(name, args)`; `await pi.describe(name)` shows a tool's parameters. This list may be incomplete: `await pi.tools()` lists every callable tool.",
	] : [];
	for (const { namespace, entries } of count ? ordered : []) {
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
	if (deferred.size) sections.push(deferredNamespaces([...deferred.values()], search));
	return sections.join("\n\n");
}

/** Include the heading and omission count in the budget, even for oversized namespace descriptions. */
function deferredNamespaces(namespaces: ToolNamespace[], search: boolean): string {
	const heading = "Deferred Pi tool namespaces:";
	const lines: string[] = [];
	const ordered = namespaces.sort((a, b) => a.name.localeCompare(b.name));
	for (const namespace of ordered) {
		const summary = namespace.description?.trim().split(/\r?\n/)[0]?.trim();
		const name = JSON.stringify(namespace.name);
		const lookup = search
			? `await pi.search(query, namespace=${name})`
			: `[t for t in await pi.tools() if t["namespace"] == ${name}]`;
		const line = `- ${namespace.name}${summary ? `: ${summary}` : ""} — \`${lookup}\``;
		// Reserve room for the largest possible omission count, including separators.
		const reserve = `\n${ordered.length} namespaces not listed; use \`await pi.tools()\`.`;
		if ([heading, ...lines, line].join("\n").length + reserve.length <= DEFERRED_NAMESPACE_BUDGET * CHARS_PER_TOKEN) {
			lines.push(line);
		}
	}
	const omitted = ordered.length - lines.length;
	if (omitted) lines.push(`${omitted} namespace${omitted === 1 ? "" : "s"} not listed; use \`await pi.tools()\`.`);
	return [heading, ...lines].join("\n");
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
