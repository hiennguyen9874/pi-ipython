// REPL mode's transcript keeps runnable responses as marked `ipython` calls. Requests restore the original
// responses and present Cell output in `<python_output>` user messages (ADR 0009).

import { randomUUID } from "node:crypto";
import type { AssistantMessage, ImageContent, TextContent, ToolCall, UserMessage } from "@earendil-works/pi-ai";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { IPYTHON_TOOL_NAME } from "../tool/ipython-tool.ts";

type AgentMessage = ContextEvent["messages"][number];
type ReplAssistantMessage = AssistantMessage & { replUnrunContent?: AssistantMessage["content"] };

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

/**
 * What a finished model response is in REPL mode: a Cell, or a response that cannot run because it is empty
 * (thinking only) or was cut off by the output-token limit. Other messages are not responses to run.
 */
export function replResponseKind(message: AgentMessage): "cell" | "empty" | "length" | undefined {
	if (message.role !== "assistant" || (message.stopReason !== "stop" && message.stopReason !== "length")) return undefined;
	if (message.stopReason === "length") return "length";
	if (!responseText(message).trim()) return "empty";
	return message.content.some((block) => block.type === "toolCall") ? undefined : "cell";
}

function responseText(message: AssistantMessage): string {
	return message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

/**
 * Record a response of `replResponseKind` "cell" as a Cell, or (with `run` false) any response that will not run,
 * keeping its text without making it printable by pi.
 */
export function recordReplResponse(message: AgentMessage, run: boolean): ReplAssistantMessage | undefined {
	if (message.role !== "assistant") return undefined;
	const text = responseText(message);
	if (!run) {
		const content = message.content.filter((block) => block.type !== "text");
		return content.length === message.content.length ? undefined : { ...message, content, replUnrunContent: message.content };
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
	return { ...message, content: [...message.content.filter((block) => block.type !== "text"), call] };
}

function markedCall(message: AssistantMessage): (ToolCall & { arguments: ReplCellArguments }) | undefined {
	const call = message.content.find((block) => block.type === "toolCall" && block.name === IPYTHON_TOOL_NAME);
	if (call?.type !== "toolCall" || call.arguments.replMarker !== REPL_CELL_MARKER) return undefined;
	return typeof call.arguments.originalText === "string" ? (call as ToolCall & { arguments: ReplCellArguments }) : undefined;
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

/** Restore original response text and rewrite Cell results for model requests. */
export function rebuildReplContext(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
	const results = new Set(messages.flatMap((message) => message.role === "toolResult" ? [message.toolCallId] : []));
	const calls = new Set<string>();
	let changed = false;
	const rebuilt = messages.flatMap((message): AgentMessage[] => {
		if (message.role === "assistant") {
			if ("replUnrunContent" in message && Array.isArray(message.replUnrunContent)) {
				const { replUnrunContent, ...original } = message;
				changed = true;
				return [{ ...original, content: replUnrunContent }];
			}
			const call = markedCall(message);
			if (!call) return [message];
			changed = true;
			// An incomplete Cell has no output to replay. Keep the hidden call out of requests too.
			if (!results.has(call.id)) return [];
			calls.add(call.id);
			const { originalContent, originalText } = call.arguments;
			const content = Array.isArray(originalContent) ? originalContent : message.content.map((block) => block === call ? { type: "text" as const, text: originalText } : block);
			return [{ ...message, content }];
		}
		if (message.role === "toolResult" && calls.has(message.toolCallId)) {
			const output: UserMessage = { role: "user", content: pythonOutputContent(message.content), timestamp: message.timestamp };
			return [output];
		}
		return [message];
	});
	return changed ? rebuilt : undefined;
}
