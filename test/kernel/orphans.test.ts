import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { createHarness, type Harness, isAlive, pidsOf, resultText, SPAWN_CHILD, waitFor } from "../harness.ts";

let h: Harness | undefined;
const cleanups: (() => void)[] = [];
afterEach(async () => {
	await h?.dispose();
	h = undefined;
	for (const cleanup of cleanups.splice(0)) cleanup();
});

test.skipIf(process.platform === "win32")("a Kernel left behind by a killed pi host is reaped when the extension next starts", async () => {
	const agentDir = mkdtempSync(join(tmpdir(), "pi-ipython-agent-"));
	cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
	const script = `
import { createHarness, resultText } from ${JSON.stringify(new URL("../harness.ts", import.meta.url).href)};
const h = await createHarness({ agentDir: ${JSON.stringify(agentDir)} });
const [r] = await h.runCells(${JSON.stringify(SPAWN_CHILD)});
console.log(resultText(r));
setInterval(() => {}, 1000);
`;
	const host = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", script], {
		stdio: ["ignore", "pipe", "inherit"],
	});
	const exited = new Promise((resolve) => host.once("exit", resolve));
	cleanups.push(() => host.kill("SIGKILL"));
	const line = await new Promise<string>((resolve, reject) => {
		host.stdout.setEncoding("utf8");
		host.stdout.on("data", (text: string) => text.includes("(") && resolve(text));
		host.once("exit", () => reject(new Error("host exited before running the Cell")));
	});
	const [kernel, child] = pidsOf(line);
	cleanups.push(() => {
		for (const pid of [kernel, child]) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {}
		}
	});

	// A stopped Kernel cannot notice its owner died, like a Kernel wedged in native code.
	process.kill(kernel, "SIGSTOP");
	host.kill("SIGKILL");
	await exited;
	expect(isAlive(kernel)).toBe(true);
	expect(isAlive(child)).toBe(true);

	h = await createHarness({ agentDir });
	expect(await waitFor(() => !isAlive(kernel) && !isAlive(child))).toBe(true);
});

test("a live host with an unknown recorded identity keeps its Kernel", async () => {
	h = await createHarness();
	const [result] = await h.runCells("import os; os.getpid()");
	const pid = Number(resultText(result!));
	const dir = join(h.agentDir, "pi-ipython", "journal");
	const name = readdirSync(dir).find((name) => name.startsWith(`${process.pid}-`))!;
	renameSync(join(dir, name), join(dir, `${process.pid}-unknown.jsonl`));

	await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	expect(isAlive(pid)).toBe(true);
	const [next] = await h.runCells("40 + 2");
	expect(resultText(next!)).toBe("42");
});

test("unresolved journal records are kept and retried once identity is available", async () => {
	h = await createHarness();
	const [result] = await h.runCells("import os; os.getpid()");
	const pid = Number(resultText(result!));
	const dir = join(h.agentDir, "pi-ipython", "journal");
	const ownJournal = join(dir, readdirSync(dir).find((name) => name.startsWith(`${process.pid}-`))!);
	const original = readFileSync(ownJournal, "utf8");
	// No process can have this host pid on supported platforms.
	const abandoned = join(dir, "2147483647-unknown.jsonl");
	writeFileSync(abandoned, JSON.stringify({ version: 1, pid, active: true }) + "\n");

	await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	expect(existsSync(abandoned)).toBe(true);
	expect(isAlive(pid)).toBe(true);

	writeFileSync(abandoned, original);
	await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	expect(await waitFor(() => !isAlive(pid))).toBe(true);
	expect(existsSync(abandoned)).toBe(false);
});

test("an unreadable journal is retained without failing session startup", async () => {
	h = await createHarness();
	const journal = join(h.agentDir, "pi-ipython", "journal", "2147483647-unknown.jsonl");
	// A directory deterministically fails readFile, including when tests run as root.
	mkdirSync(journal, { recursive: true });
	await h.session.extensionRunner.emit({ type: "session_start", reason: "reload" });
	expect(existsSync(journal)).toBe(true);
	const [result] = await h.runCells("40 + 2");
	expect(resultText(result!)).toBe("42");
});

test.skipIf(process.platform === "win32")("a historical dead leader never authorizes killing an unverified group", async () => {
	const leader = spawn(process.execPath, ["-e", `
		const { spawn } = require("node:child_process");
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		console.log(child.pid);
		child.unref();
	`], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
	const exited = new Promise((resolve) => leader.once("exit", resolve));
	const child = await new Promise<number>((resolve, reject) => {
		leader.stdout!.once("data", (data) => resolve(Number(String(data).trim())));
		leader.once("error", reject);
	});
	cleanups.push(() => {
		try { process.kill(child, "SIGKILL"); } catch {}
	});
	await exited;
	expect(isAlive(child)).toBe(true);

	h = await createHarness({ setup: ({ agentDir }) => {
		const dir = join(agentDir, "pi-ipython", "journal");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "2147483647-unknown.jsonl"), JSON.stringify({
			version: 1, pid: leader.pid, processStartId: "historical-identity", active: true,
		}) + "\n");
	} });
	expect(isAlive(child)).toBe(true);
});

test.skipIf(process.platform !== "win32")("Windows kills ordinary children even when the Kernel exits abruptly", async () => {
	h = await createHarness();
	const [result] = await h.runCells(SPAWN_CHILD);
	const [kernel, child] = pidsOf(resultText(result!));
	expect(isAlive(child)).toBe(true);
	await h.runCells("os._exit(1)");
	expect(await waitFor(() => !isAlive(kernel) && !isAlive(child))).toBe(true);
});
