// REPL mode's transcript: each response becomes a marked `ipython` call at `message_end`, and requests rebuild
// marked pairs as the original response followed by its output in a `<python_output>` user message (ADR 0009).

import { randomUUID } from "node:crypto";
import type { AssistantMessage, ImageContent, TextContent, ToolCall, UserMessage } from "@earendil-works/pi-ai";
import type { ContextEvent } from "@earendil-works/pi-coding-agent";
import { IPYTHON_TOOL_NAME } from "../tool/ipython-tool.ts";

type AgentMessage = ContextEvent["messages"][number];

/** The `replMarker` argument of an `ipython` call made from a response. */
export const REPL_CELL_MARKER = "response";

/** Arguments of a marked call; the shared `ipython` schema accepts the extra fields and runs `code`. */
interface ReplCellArguments {
	code: string;
	/** The response's text, byte for byte. */
	originalText: string;
	replMarker: typeof REPL_CELL_MARKER;
}

const OUTPUT_TAG = "python_output";

/**
 * The Cell in a response: the whole text, without one Markdown code fence around all of it.
 * A fence closed before the end leaves the text unchanged.
 */
export function cellCode(text: string): string {
	const lines = text.trim().split("\n");
	if (lines.length < 2) return text;
	const open = /^ {0,3}(`{3,}|~{3,})(.*?)\r?$/.exec(lines[0]!);
	// A backtick fence's info string has no backticks (CommonMark).
	if (!open || (open[1]!.startsWith("`") && open[2]!.includes("`"))) return text;
	const fence = open[1]!;
	const closing = new RegExp(`^ {0,3}${fence[0] === "`" ? "`" : "~"}{${fence.length},}[ \\t]*\\r?$`);
	const body = lines.slice(1, -1);
	if (!closing.test(lines.at(-1)!) || body.some((line) => closing.test(line))) return text;
	return body.join("\n");
}

/** The response as a marked `ipython` call, or undefined when it is not a Cell. Other blocks (thinking) stay. */
export function responseToCell(message: AgentMessage): AssistantMessage | undefined {
	if (message.role !== "assistant" || message.stopReason !== "stop") return undefined;
	if (message.content.some((block) => block.type === "toolCall")) return undefined;
	const text = message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
	if (!text.trim()) return undefined;
	const args: ReplCellArguments = { code: cellCode(text), originalText: text, replMarker: REPL_CELL_MARKER };
	const call: ToolCall = { type: "toolCall", id: `call_${randomUUID().replaceAll("-", "")}`, name: IPYTHON_TOOL_NAME, arguments: { ...args } };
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
export function neutralizeOutputTags(text: string): string {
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

/** Requests' messages with marked pairs rebuilt, or undefined when there is none. */
export function rebuildReplContext(messages: readonly AgentMessage[]): AgentMessage[] | undefined {
	const calls = new Set<string>();
	let changed = false;
	const rebuilt = messages.map((message): AgentMessage => {
		if (message.role === "assistant") {
			const call = markedCall(message);
			if (!call) return message;
			calls.add(call.id);
			changed = true;
			const text: TextContent = { type: "text", text: call.arguments.originalText };
			return { ...message, content: message.content.map((block) => (block === call ? text : block)) };
		}
		if (message.role === "toolResult" && calls.has(message.toolCallId)) {
			const output: UserMessage = { role: "user", content: pythonOutputContent(message.content), timestamp: message.timestamp };
			return output;
		}
		return message;
	});
	return changed ? rebuilt : undefined;
}
