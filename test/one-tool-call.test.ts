import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, writeConfigs } from "./harness.ts";

let h: Harness | undefined;
afterEach(async () => {
	await h?.dispose();
	h = undefined;
});

/** What pi would send for `payload`, after the extension hooks. The faux provider builds no payload of its own. */
async function sent(api: string, config: unknown, payload: object): Promise<unknown> {
	h = await createHarness({ fauxApi: api, setup: (dirs) => writeConfigs(dirs, config) });
	let result: unknown;
	h.setResponses([
		async (_context, options, _state, model) => {
			result = (await options?.onPayload?.(payload, model)) ?? payload;
			return fauxAssistantMessage("hi");
		},
	]);
	await h.session.prompt("hi");
	return result;
}

const off = { parallelToolCalls: false };
const tools = [{ name: "ipython" }];

test.each(["openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses"])(
	"with parallelToolCalls off, %s is told not to call tools in parallel",
	async (api) => {
		expect(await sent(api, off, { tools, parallel_tool_calls: true })).toEqual({ tools, parallel_tool_calls: false });
	},
);

test.each([
	[undefined, { type: "auto", disable_parallel_tool_use: true }],
	[{ type: "any" }, { type: "any", disable_parallel_tool_use: true }],
	[{ type: "none" }, { type: "none" }],
])("with parallelToolCalls off, anthropic-messages with tool_choice %o gets %o", async (choice, expected) => {
	expect(await sent("anthropic-messages", off, { tools, tool_choice: choice })).toEqual({ tools, tool_choice: expected });
});

test.each([
	["by default", "openai-responses", {}, { tools }],
	["without tools", "openai-responses", off, { input: [] }],
	["for another API", "google-generative-ai", off, { tools }],
])("the request is unchanged %s", async (_name, api, config, payload) => {
	expect(await sent(api, config, payload)).toEqual(payload);
});
