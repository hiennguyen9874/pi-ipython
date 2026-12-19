// The Command-status line: one line in a Cell result for each `bash()` result the Cell awaited that
// exited nonzero or timed out. It only reports: `rg`, `grep` and `diff` exit nonzero on purpose.

/** The runtime's display payload for one such result (rlm/bash.py `_report_status`). */
export const COMMAND_STATUS_MIME = "application/vnd.unharnessed.bash-status+json";

/** Longest command text a Command-status line shows. */
const COMMAND_CHARS = 200;

export interface CommandStatus {
	command: string;
	exitCode: number;
	duration: number;
	/** Set when the command was killed at its timeout. */
	timeoutSeconds?: number;
	/** Set when its in-memory output dropped the middle and a Command log holds it. */
	logPath?: string;
	logRotated?: boolean;
}

/** The Command status in a display frame's data, or undefined when it carries none or a malformed one. */
export function commandStatusFromDisplay(data: unknown): CommandStatus | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const payload = (data as Record<string, unknown>)[COMMAND_STATUS_MIME];
	if (typeof payload !== "object" || payload === null) return undefined;
	const { command, exitCode, duration, timeoutSeconds, logPath, logRotated } = payload as Record<string, unknown>;
	if (typeof command !== "string" || typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) return undefined;
	return {
		command,
		exitCode,
		duration: typeof duration === "number" && Number.isFinite(duration) ? duration : 0,
		...(typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) ? { timeoutSeconds } : {}),
		...(typeof logPath === "string" && logPath !== "" ? { logPath, logRotated: logRotated === true } : {}),
	};
}

/** `[bash exit 7, 0.1s: echo misleading; exit 7]`, naming the timeout and Command log when there are. */
export function formatCommandStatus({ command, exitCode, duration, timeoutSeconds, logPath, logRotated }: CommandStatus): string {
	const ended = timeoutSeconds === undefined ? `exit ${exitCode}` : `timed out (${timeoutSeconds}s limit), exit ${exitCode}`;
	const lines = command.trim().split("\n");
	let shown = lines[0]!;
	if (shown.length > COMMAND_CHARS) shown = `${shown.slice(0, COMMAND_CHARS)}…`;
	else if (lines.length > 1) shown += " …";
	const log = logPath === undefined ? "" : logRotated ? `; latest output in ${logPath}.1 and ${logPath}` : `; full output in ${logPath}`;
	return `[bash ${ended}, ${duration.toFixed(1)}s: ${shown}${log}]`;
}
