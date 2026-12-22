/**
 * The provider request asking for at most one tool call per reply, or `undefined` to leave it as it is: it declares
 * no tools, or its API has no such switch here.
 */
export function oneToolCallPayload(payload: unknown, api: string | undefined): unknown {
	const request = payload as { tools?: unknown[]; tool_choice?: { type?: string } };
	if (!request.tools?.length) return undefined;
	switch (api) {
		case "anthropic-messages":
			// Anthropic rejects the flag on `tool_choice: none`, which calls no tool anyway.
			if (request.tool_choice?.type === "none") return undefined;
			return { ...request, tool_choice: { ...(request.tool_choice ?? { type: "auto" }), disable_parallel_tool_use: true } };
		case "openai-completions":
		case "openai-responses":
		case "openai-codex-responses":
		case "azure-openai-responses":
			return { ...request, parallel_tool_calls: false };
		default:
			return undefined;
	}
}
