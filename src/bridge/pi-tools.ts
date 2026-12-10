// Host side of Bridged calls: which Pi tools a Cell may call, and how a call's outcome reaches Python
// (`src/bridge/pi.py` sends the `pi.tool`, `pi.tools`, `pi.search`, `pi.describe`, `pi.describe_namespace`, and
// `pi.api` host requests answered here).

import type { ExtensionToolContext, ToolInfo } from "@earendil-works/pi-coding-agent";
import { HostRequestError } from "../kernel/client.ts";
import { answerApi } from "./pi-api.ts";
import { rankTools } from "./tool-search.ts";

export const PI_TOOL_REQUEST = "pi.tool";
export const PI_TOOLS_REQUEST = "pi.tools";
export const PI_SEARCH_REQUEST = "pi.search";
export const PI_DESCRIBE_REQUEST = "pi.describe";
export const PI_DESCRIBE_NAMESPACE_REQUEST = "pi.describe_namespace";
export const PI_API_REQUEST = "pi.api";

type ToolOutcome = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

/**
 * Pi tools a Cell may call: every registered tool except `ipython`, `hidden` and `model-only` ones
 * (pi never lets tools call those), tools that reach other tools (`codemode`, `tool_search`), and pi's
 * built-in file/shell tools, which Python replaces. Tools from `builtin:mcp` remain callable.
 */
export function bridgedTools(tools: readonly ToolInfo[], ipythonName: string): ToolInfo[] {
	return tools.filter((tool) =>
		tool.name !== ipythonName
		&& tool.exposure !== "hidden"
		&& tool.exposure !== "model-only"
		&& !tool.reachesTools
		&& (tool.sourceInfo.source !== "builtin" || tool.sourceInfo.path === "builtin:mcp")
	);
}

/**
 * Answer one host request of a running Cell. Resolves with the value Python receives; rejects with the
 * error text `pi.ToolError` carries (and, for a failed structured tool, its `result`). `search` is whether `pi.search` is on (`piTools.search`).
 */
export async function answerHostRequest(
	data: Record<string, unknown>,
	callable: readonly ToolInfo[],
	ctx: ExtensionToolContext,
	signal: AbortSignal | undefined,
	search: boolean,
): Promise<unknown> {
	if (data.type === PI_TOOLS_REQUEST) return callable.map(toolEntry);
	if (data.type === PI_SEARCH_REQUEST) {
		if (!search) throw new Error("pi.search is turned off (piTools.search: false)");
		const { query, limit, namespace } = data;
		if (typeof query !== "string" || query.trim() === "") throw new Error("query must be a non-empty string");
		if (!Number.isInteger(limit) || (limit as number) <= 0) throw new Error("limit must be a positive integer");
		let tools = callable;
		if (namespace !== undefined && namespace !== null) {
			if (typeof namespace !== "string") throw new Error("namespace must be a string");
			// Filter first, so BM25 statistics and the limit apply within the namespace.
			const found = findNamespace(callable, namespace);
			if (!found) throw new Error(`Namespace ${namespace} not found`);
			tools = callable.filter((tool) => tool.namespace?.name === found.name);
		}
		return rankTools(tools, query, limit as number, namespace != null).map(toolEntry);
	}
	if (data.type === PI_API_REQUEST) {
		const { items } = data;
		if (!Array.isArray(items)) throw new Error("items must be a list");
		return answerApi(callable, items, { search, outputSchema: (name) => outputSchema(ctx, name) });
	}
	if (data.type === PI_DESCRIBE_NAMESPACE_REQUEST) {
		const { name } = data;
		if (typeof name !== "string") throw new Error(`${data.type} name must be a string`);
		const namespace = findNamespace(callable, name);
		if (!namespace) throw new Error(`Namespace ${name} not found`);
		return {
			name: namespace.name,
			description: namespace.description ?? null,
			instructions: namespace.instructions ?? null,
		};
	}
	if (data.type !== PI_TOOL_REQUEST && data.type !== PI_DESCRIBE_REQUEST) {
		throw new Error(`host request ${String(data.type)} is not supported by pi-ipython`);
	}
	const { name, args } = data;
	if (typeof name !== "string") throw new Error(`${data.type} name must be a string`);
	const tool = callable.find((candidate) => candidate.name === name);
	// Same text as pi's unknown tool, so an excluded tool is indistinguishable from a missing one.
	if (!tool) throw new Error(`Tool ${name} not found`);
	if (data.type === PI_DESCRIBE_REQUEST) {
		return {
			name,
			description: tool.description,
			namespace: tool.namespace?.name ?? null,
			parameters: tool.parameters,
			guidelines: [...(tool.promptGuidelines ?? [])],
			// `ToolInfo` carries no output schema; the session's tools do.
			returns: outputSchema(ctx, name) ?? "str",
		};
	}
	const outcome = await ctx.executeTool(name, args ?? {}, { signal });
	return toPythonValue(name, outcome, outputSchema(ctx, name) !== undefined);
}

/** Only namespaces of callable tools, matched by name or alias as codemode's describeNamespace(). */
function findNamespace(callable: readonly ToolInfo[], name: string) {
	return callable
		.map((tool) => tool.namespace)
		.find((candidate) => candidate && (candidate.name === name || candidate.aliases?.includes(name)));
}

/** A `pi.tools()` entry: name, first description line, and namespace name or null. */
function toolEntry(tool: ToolInfo) {
	return {
		name: tool.name,
		description: tool.description.trim().split("\n")[0] ?? "",
		namespace: tool.namespace?.name ?? null,
	};
}

function outputSchema(ctx: ExtensionToolContext, name: string): unknown {
	return ctx.tools.find((tool) => tool.name === name)?.outputSchema;
}

/**
 * Successful calls return `structuredContent` when the tool declares an output schema and supplies it,
 * else the text; images become a marker. Errors raise `pi.ToolError` with their text and, when available
 * from a tool with an output schema, a structured dict in `result`. Unlike pi codemode, we also raise
 * for failed structured calls rather than returning their structured result.
 */
function toPythonValue(name: string, { result, isError }: ToolOutcome, structured: boolean): unknown {
	const blocks = result.content ?? [];
	const images = blocks.filter((block) => block.type === "image").length;
	const text = [
		...blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])),
		...(images > 0 ? [`[${images} image(s) omitted]`] : []),
	].join("\n");
	const structuredContent = structured ? result.structuredContent : undefined;
	if (isError) {
		const errorResult = structuredContent !== null && typeof structuredContent === "object" && !Array.isArray(structuredContent)
			? structuredContent
			: null;
		throw new HostRequestError(text || `Tool ${name} failed`, errorResult);
	}
	return structuredContent !== undefined ? structuredContent : text;
}
