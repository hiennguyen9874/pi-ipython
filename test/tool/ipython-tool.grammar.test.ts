import { afterEach, expect, test, vi } from "vitest";
import { createHarness, type Harness, resultText } from "../harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	vi.unstubAllGlobals();
	await h?.dispose();
	h = undefined;
});

interface ResponsesRequest {
	tools: { name: string; type: string; description: string }[];
	input: unknown[];
}

function completedResponse(item: object): Response {
	const events = [
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { status: "completed", output: [item] } },
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

test.each([
	{ label: "grammar-capable", supportsGrammar: true },
	{ label: "JSON-only", supportsGrammar: false },
])("a $label model sends unchanged Python through the Cell path", async ({ supportsGrammar }) => {
	const code = '\nif True:\n\tprint(r"\\b\\" café")\n';
	const requests: ResponsesRequest[] = [];
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		expect(request.url).toBe("https://faux-responses.invalid/v1/responses");
		const payload: ResponsesRequest = await request.json();
		requests.push(payload);
		if (requests.length === 1) {
			const call = { id: "fc_cell", call_id: "call_cell", name: "ipython" };
			// Play the model at the HTTP boundary, using the tool shape pi actually rendered.
			return completedResponse(payload.tools.find((tool) => tool.name === "ipython")?.type === "custom"
				? { ...call, type: "custom_tool_call", input: code }
				: { ...call, type: "function_call", arguments: JSON.stringify({ code }) });
		}
		return completedResponse({
			id: "msg_done", type: "message", role: "assistant",
			content: [{ type: "output_text", text: "done", annotations: [] }],
		});
	});

	h = await createHarness({ extensions: [(pi) => {
		pi.registerProvider("faux-responses", {
			api: "openai-responses", baseUrl: "https://faux-responses.invalid/v1", apiKey: "test-key",
			models: [{
				id: "test", name: "Test", reasoning: false, input: ["text"],
				contextWindow: 128_000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				compat: { supportsOpenAIGrammarTools: supportsGrammar },
			}],
		});
	}] });
	await h.session.modelRuntime.refresh({ allowNetwork: false });
	await h.session.setModel(h.session.modelRuntime.getModel("faux-responses", "test")!);
	await h.session.prompt("run the Cell");

	expect(requests).toHaveLength(2);
	const tool = requests[0]!.tools.find((tool) => tool.name === "ipython");
	if (supportsGrammar) {
		// The faux provider does not enforce the grammar. Pin the wire definition:
		// it must allow empty input and preserve whitespace, including newlines.
		expect(tool).toMatchObject({
			type: "custom",
			format: {
				type: "grammar",
				syntax: "lark",
				definition: String.raw`
start: SOURCE?
SOURCE: /[\s\S]+/
`,
			},
		});
		expect(tool).not.toHaveProperty("parameters");
	} else {
		expect(tool).toMatchObject({
			type: "function",
			parameters: { type: "object", required: ["code"], properties: { code: { type: "string" } } },
		});
		expect(tool).not.toHaveProperty("format");
	}
	expect(tool?.description).toContain("Use raw Python strings");
	expect(tool?.description).toContain("In f-strings, double literal braces");
	const result = h.session.messages.find((message) => message.role === "toolResult");
	expect(result?.isError).toBe(false);
	expect(resultText(result!)).toBe('\\b\\" café');
	expect(requests[1]!.input).toContainEqual(expect.objectContaining(supportsGrammar
		? { type: "custom_tool_call", input: code }
		: { type: "function_call", arguments: JSON.stringify({ code }) }));
});
