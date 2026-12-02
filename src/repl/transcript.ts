// REPL mode's transcript keeps runnable responses as marked `ipython` calls. Requests restore the original
// responses and present Cell output in `<python_output>` user messages (ADR 0009). Unmarked `ipython` calls
// from Tool mode sessions are shown as fenced code under a separate marker.

import { randomUUID } from "node:crypto";
import type { AssistantMessage, ImageContent, TextContent, ToolCall, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { ContextEvent, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { IPYTHON_TOOL_NAME } from "../tool/ipython-tool.ts";

type AgentMessage = ContextEvent["messages"][number];
type ReplAssistantMessage = AssistantMessage & { replUnrunContent?: AssistantMessage["content"] };
export type NotRunReason = "empty" | "length" | "cap";

/** The context notice that keeps an unrunnable response paired with the recovery instructions. */
export const NOT_RUN_NOTICE_TYPE = "ipython_response_not_run";

/** The `replMarker` argument of an `ipython` call made from a response. */
const REPL_CELL_MARKER = "response";

/** Arguments of a marked call; the shared `ipython` schema accepts the extra fields and runs `code`. */
interface ReplCellArguments {
	code: string;
	originalText: string;
	/** Only needed when the response cannot be rebuilt as one unsigned text block. */
	originalContent?: AssistantMessage["content"];
	replMarker: typeof REPL_CELL_MARKER;
}

const OUTPUT_TAG = "python_output";

/**
 * The Cell in a response: the whole text, without one Markdown code fence around all of it.
 * A fence closed before the end leaves the text unchanged.
 */
function cellCode(text: string): string {
	const lines = text.split(/\r?\n/);
	const start = lines.findIndex((line) => !/^[ \t]*$/.test(line));
	const end = lines.findLastIndex((line) => !/^[ \t]*$/.test(line));
	if (start === -1 || start === end) return text;
	const open = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(lines[start]!);
	// A backtick fence's info string has no backticks (CommonMark).
	if (!open || (open[2]!.startsWith("`") && open[3]!.includes("`"))) return text;
	const indent = open[1]!.length;
	const fence = open[2]!;
	const closing = new RegExp(`^ {0,3}${fence[0]}{${fence.length},}[ \\t]*$`);
	const body = lines.slice(start + 1, end);
	if (!closing.test(lines[end]!) || body.some((line) => closing.test(line))) return text;
	const prefix = new RegExp(`^ {0,${indent}}`);
	return body.map((line) => line.replace(prefix, "")).join("\n");
}

/** Record a finished response as a hidden Cell or keep its original text without making it printable by pi. */
export function recordReplResponse(message: AgentMessage, capped: boolean): { message: ReplAssistantMessage; notRun?: NotRunReason } | undefined {
	if (message.role !== "assistant" || (message.stopReason !== "stop" && message.stopReason !== "length")) return undefined;
	const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
	const notRun = message.stopReason === "length" ? "length" : !text.trim() ? "empty" : undefined;
	if (!notRun && message.content.some((block) => block.type === "toolCall")) return undefined;
	if (notRun || capped) {
		const replUnrunContent = message.content.filter((block) => block.type !== "toolCall");
		const content = replUnrunContent.filter((block) => block.type !== "text");
		return { message: { ...message, content, replUnrunContent }, notRun: notRun ?? "cap" };
	}
	const [first] = message.content;
	const simple = message.content.length === 1 && first?.type === "text" && first.textSignature === undefined;
	const args = {
		code: cellCode(text),
		originalText: text,
		...(simple ? {} : { originalContent: message.content.map((block) => ({ ...block })) }),
		replMarker: REPL_CELL_MARKER,
	} satisfies ReplCellArguments;
	const call: ToolCall = { type: "toolCall", id: `call_${randomUUID().replaceAll("-", "")}`, name: IPYTHON_TOOL_NAME, arguments: args };
	return { message: { ...message, content: [...message.content.filter((block) => block.type !== "text"), call] } };
}

export function isReplCellCall(block: AssistantMessage["content"][number]): block is ToolCall & { arguments: ReplCellArguments } {
	return block.type === "toolCall" && block.name === IPYTHON_TOOL_NAME && block.arguments.replMarker === REPL_CELL_MARKER
		&& typeof block.arguments.originalText === "string" && typeof block.arguments.code === "string";
}

/**
 * Output text that cannot open or close the `<python_output>` wrapper: the `<` of any such tag becomes `&lt;`.
 * Deterministic, so the same output always yields the same request bytes.
 */
function neutralizeOutputTags(text: string): string {
	return text.replace(new RegExp(`<(?=\\s*/?\\s*${OUTPUT_TAG}\\b)`, "gi"), "&lt;");
}

/**
 * A Cell's output as the content of a user message wrapped in `<python_output>`, its images inside the wrapper.
 * Every `<python_output>` rewrite goes through here.
 */
export function pythonOutputContent(content: readonly (TextContent | ImageContent)[]): (TextContent | ImageContent)[] {
	const text = neutralizeOutputTags(content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"));
	const images = content.filter((block): block is ImageContent => block.type === "image");
	const open = `<${OUTPUT_TAG}>\n${text}\n`;
	const close = `</${OUTPUT_TAG}>`;
	if (images.length === 0) return [{ type: "text", text: open + close }];
	return [{ type: "text", text: open }, ...images, { type: "text", text: close }];
}

/** Code in a Markdown fence longer than any backtick run inside it. */
function fencedCode(code: string): string {
	const fence = "`".repeat(Math.max(2, ...Array.from(code.matchAll(/`+/g), (run) => run[0].length)) + 1);
	return `${fence}python\n${code}\n${fence}`;
}

/** Match results within the current assistant turn: providers can reuse call IDs. */
function turnResults(messages: readonly AgentMessage[], start: number): Map<string, ToolResultMessage[]> {
	const results = new Map<string, ToolResultMessage[]>();
	for (let i = start; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "assistant" || message.role === "user") break;
		if (message.role !== "toolResult") continue;
		const batch = results.get(message.toolCallId);
		if (batch) batch.push(message);
		else results.set(message.toolCallId, [message]);
	}
	return results;
}

function pythonOutput(result: ToolResultMessage): UserMessage {
	return { role: "user", content: pythonOutputContent(result.content), timestamp: result.timestamp };
}

/**
 * A Tool mode response as text: each `ipython` call becomes its code, fenced, followed by its output. The response
 * is split after each Cell, so prose, thinking, and output keep their order.
 */
function toolModeCells(message: AssistantMessage, results: ReadonlyMap<string, ToolResultMessage[]>): AgentMessage[] {
	const rebuilt: AgentMessage[] = [];
	let content: AssistantMessage["content"] = [];
	for (const block of message.content) {
		if (block.type !== "toolCall") {
			content.push(block);
			continue;
		}
		const result = results.get(block.id)?.shift();
		// An incomplete Cell has no output to replay.
		if (!result) continue;
		const code = typeof block.arguments.code === "string" ? block.arguments.code : "";
		content.push({ type: "text", text: `[tool-mode-cell]\n${fencedCode(code)}` });
		rebuilt.push({ ...message, content }, pythonOutput(result));
		content = [];
	}
	if (content.length > 0 || rebuilt.length === 0) rebuilt.push({ ...message, content });
	return rebuilt;
}

/** Tools other than `ipython` called in the transcript: REPL mode declares no tools, so it cannot send their calls. */
export function unsupportedToolNames(messages: readonly AgentMessage[]): string[] {
	const names = messages.flatMap((message) => {
		if (message.role === "assistant") return message.content.flatMap((block) => (block.type === "toolCall" ? [block.name] : []));
		return message.role === "toolResult" ? [message.toolName] : [];
	});
	return [...new Set(names.filter((name) => name !== IPYTHON_TOOL_NAME))];
}

function restoreUnrunResponse(message: AgentMessage): AssistantMessage | undefined {
	if (message.role !== "assistant") return undefined;
	const { replUnrunContent, ...original } = message as ReplAssistantMessage;
	return Array.isArray(replUnrunContent) ? { ...original, content: replUnrunContent } : undefined;
}

/** Restore original response text and rewrite Cell results for model requests. */
export function rebuildReplContext(messages: readonly AgentMessage[], session: ExtensionContext["sessionManager"]): AgentMessage[] | undefined {
	let replResult: ToolResultMessage | undefined;
	let changed = false;
	const rebuilt = messages.flatMap((message, index): AgentMessage[] => {
		if (message.role === "custom" && message.customType === NOT_RUN_NOTICE_TYPE) {
			const entryId = (message.details as { responseEntryId?: unknown } | undefined)?.responseEntryId;
			const entry = typeof entryId === "string" ? session.getEntry(entryId) : undefined;
			const response = entry?.type === "message" ? restoreUnrunResponse(entry.message) : undefined;
			if (response) {
				changed = true;
				return [response, message];
			}
		}
		if (message.role === "assistant") {
			const response = restoreUnrunResponse(message);
			if (response) {
				changed = true;
				return [response];
			}
			if (!message.content.some((block) => block.type === "toolCall" && block.name === IPYTHON_TOOL_NAME)) return [message];
			changed = true;
			const results = turnResults(messages, index + 1);
			const call = message.content.find(isReplCellCall);
			if (!call) return toolModeCells(message, results);
			// An incomplete Cell has no output to replay. Keep the hidden call out of requests too.
			replResult = results.get(call.id)?.[0];
			if (!replResult) return [];
			const { originalContent, originalText } = call.arguments;
			const content = Array.isArray(originalContent) ? originalContent : message.content.map((block) => block === call ? { type: "text" as const, text: originalText } : block);
			return [{ ...message, content }];
		}
		if (message.role === "toolResult" && message.toolName === IPYTHON_TOOL_NAME) {
			changed = true;
			// Tool mode results were already placed after their code; orphaned results have no code to replay.
			return message === replResult ? [pythonOutput(message)] : [];
		}
		return [message];
	});
	return changed ? rebuilt : undefined;
}
