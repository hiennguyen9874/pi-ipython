// A scripted faux provider for CLI smoke tests: the real `pi` binary plays these replies, in order, as the model.
// PI_IPYTHON_SCRIPT names a JSON file of replies (`{ text?, thinking?, stopReason?, errorMessage? }`).
// A request past the end gets an error reply.
// PI_IPYTHON_REQUESTS names a JSONL file that receives each request's messages.

import { appendFileSync, readFileSync } from "node:fs";
import { type AssistantMessage, createFauxCore, fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface Reply {
	text?: string;
	thinking?: string;
	stopReason?: AssistantMessage["stopReason"];
	errorMessage?: string;
}

export default function scriptedProvider(pi: ExtensionAPI): void {
	const replies = JSON.parse(readFileSync(process.env.PI_IPYTHON_SCRIPT!, "utf8")) as Reply[];
	const faux = createFauxCore({ provider: "scripted", api: "scripted-faux", models: [{ id: "model" }] });
	faux.setResponses([...replies, undefined].map((reply) => (context) => {
		appendFileSync(process.env.PI_IPYTHON_REQUESTS!, `${JSON.stringify(context.messages)}\n`);
		return reply
			? fauxAssistantMessage([
				...(reply.thinking ? [fauxThinking(reply.thinking)] : []),
				...(reply.text === undefined ? [] : [fauxText(reply.text)]),
			], { stopReason: reply.stopReason ?? "stop", errorMessage: reply.errorMessage })
			: fauxAssistantMessage([], { stopReason: "error", errorMessage: "end of faux script" });
	}));
	pi.registerProvider("scripted", {
		baseUrl: "http://scripted.invalid",
		apiKey: "fixture-only-not-a-secret",
		api: "scripted-faux",
		streamSimple: faux.streamSimple,
		models: faux.models.map(({ id, name, reasoning, input, cost, contextWindow, maxTokens }) =>
			({ id, name, reasoning, input, cost, contextWindow, maxTokens })),
	});
}
