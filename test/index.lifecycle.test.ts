import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, expect, test } from "vitest";
import { STATE_LOST_NOTICE } from "../src/index.ts";
import { createHarness, defaultKernelVenv, type Harness, isAlive, kernelPids, pidsOf, resultText, SPAWN_CHILD, waitFor } from "./harness.ts";

/** The State-loss notice as it appears in a JSON-stringified context. */
const SEEN_STATE_LOST = JSON.stringify(STATE_LOST_NOTICE).slice(1, -1);

let h: Harness | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
	await h?.dispose();
	h = undefined;
	for (const cleanup of cleanups.splice(0)) cleanup();
});

test("the venv is prepared at session start, before any Cell", async () => {
	const venvRoot = mkdtempSync(join(tmpdir(), "pi-ipython-warm-"));
	const previous = process.env.PI_IPYTHON_VENV_DIR;
	process.env.PI_IPYTHON_VENV_DIR = join(venvRoot, "venv");
	cleanups.push(() => {
		process.env.PI_IPYTHON_VENV_DIR = previous;
		rmSync(venvRoot, { recursive: true, force: true });
	});

	h = await createHarness();
	const venv = defaultKernelVenv();
	expect(await waitFor(() => existsSync(join(venv, ".pi-ipython-bootstrap.json")), 120_000)).toBe(true);
	expect(kernelPids()).toEqual([]);
}, 150_000);

test.each(["quit", "reload", "new", "resume", "fork"] as const)(
	"session shutdown (%s) kills the Kernel and its child processes",
	async (reason) => {
		h = await createHarness();
		const [r] = await h.runCells(SPAWN_CHILD);
		const [kernel, child] = pidsOf(resultText(r!));
		expect(isAlive(child)).toBe(true);

		await h.session.extensionRunner.emit({ type: "session_shutdown", reason });
		expect(isAlive(kernel)).toBe(false);
		expect(await waitFor(() => !isAlive(child))).toBe(true);
	},
);

test.each(["new", "reload", "resume", "fork", "startup"] as const)(
	"after %s of a session with earlier Cells, the model is told Python state is gone before its next turn",
	async (reason) => {
		h = await createHarness();
		await h.runCells("x = 1");
		const entries = h.fileEntries();
		await h.dispose();
		h = undefined;

		h = await createHarness({ entries, sessionStartEvent: { type: "session_start", reason } });
		let seen = "";
		h.setResponses([
			(context) => {
				seen = JSON.stringify(context.messages);
				return fauxAssistantMessage("noted");
			},
		]);
		await h.session.prompt("continue");
		expect(seen).toContain(SEEN_STATE_LOST);
		const notice = h.session.messages.find((message) => message.role === "custom" && message.customType === "ipython_state_lost");
		expect(notice).toMatchObject({ display: false });
	},
);

test.each(["resume", "fork"] as const)("an explicit %s session is notified even without earlier Cells", async (reason) => {
	h = await createHarness({ sessionStartEvent: { type: "session_start", reason } });
	let seen = "";
	h.setResponses([(context) => {
		seen = JSON.stringify(context.messages);
		return fauxAssistantMessage("noted");
	}]);
	await h.session.prompt("continue");
	expect(seen).toContain(SEEN_STATE_LOST);
});

test.each(["new", "reload"] as const)("a %s session without earlier Cells gets no State-loss notice", async (reason) => {
	h = await createHarness({ sessionStartEvent: { type: "session_start", reason } });
	let seen = "";
	h.setResponses([(context) => {
		seen = JSON.stringify(context.messages);
		return fauxAssistantMessage("noted");
	}]);
	await h.session.prompt("continue");
	expect(seen).not.toContain(SEEN_STATE_LOST);
	expect(h.session.messages.some((message) => message.role === "custom" && message.customType === "ipython_state_lost")).toBe(false);
});

test("reload warns when a branch summary carries Python state from another branch", async () => {
	h = await createHarness();
	await h.runCells("x = 41");
	h.session.sessionManager.branchWithSummary(null, "Earlier Python Cell set x = 41; use x in the next Cell.");
	const entries = h.fileEntries();
	await h.dispose();
	h = await createHarness({ entries, sessionStartEvent: { type: "session_start", reason: "reload" } });
	let seen = "";
	h.setResponses([(context) => {
		seen = JSON.stringify(context.messages);
		return fauxAssistantMessage("noted");
	}]);
	await h.session.prompt("continue");
	expect(seen).toContain("Earlier Python Cell set x = 41");
	expect(seen).toContain(SEEN_STATE_LOST);
});

test("a fresh startup without earlier Cells gets no state-lost notice", async () => {
	h = await createHarness();
	let seen = "";
	h.setResponses([
		(context) => {
			seen = JSON.stringify(context.messages);
			return fauxAssistantMessage(fauxToolCall("ipython", { code: "1" }), { stopReason: "toolUse" });
		},
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("go");
	expect(seen).not.toContain(SEEN_STATE_LOST);
});
