// The Command-status line: one line in a Cell result for each `bash()` result the Cell awaited that
// exited nonzero, timed out, was stopped by the user, or dropped the middle of its output. It only reports: `rg`, `grep` and
// `diff` exit nonzero on purpose, and a dropped middle is named because the Cell result rarely shows its marker.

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
	/** Set when the user stopped the command from `/kernel`. */
	stoppedByUser?: boolean;
	/** Set when its in-memory output dropped the middle, with or without a Command log. */
	middleDropped?: boolean;
	/** Set when its in-memory output dropped the middle and a Command log holds it. */
	logPath?: string;
	logRotated?: boolean;
}

/** The Command status in a display frame's data, or undefined when it carries none or a malformed one. */
export function commandStatusFromDisplay(data: unknown): CommandStatus | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const payload = (data as Record<string, unknown>)[COMMAND_STATUS_MIME];
	if (typeof payload !== "object" || payload === null) return undefined;
	const { command, exitCode, duration, timeoutSeconds, stoppedByUser, middleDropped, logPath, logRotated } = payload as Record<string, unknown>;
	if (typeof command !== "string" || typeof exitCode !== "number" || !Number.isSafeInteger(exitCode)) return undefined;
	return {
		command,
		exitCode,
		duration: typeof duration === "number" && Number.isFinite(duration) ? duration : 0,
		...(typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds) ? { timeoutSeconds } : {}),
		...(stoppedByUser === true ? { stoppedByUser: true } : {}),
		...(middleDropped === true ? { middleDropped: true } : {}),
		...(typeof logPath === "string" && logPath !== "" ? { logPath, logRotated: logRotated === true } : {}),
	};
}

/**
 * `[bash exit 7, 0.1s: echo misleading; exit 7]`, naming the timeout or the user's stop, and the Command log, when there are.
 * A dropped middle without a Command log says so: never "full output".
 */
export function formatCommandStatus({ command, exitCode, duration, timeoutSeconds, stoppedByUser, middleDropped, logPath, logRotated }: CommandStatus): string {
	const cause = stoppedByUser ? "stopped by the user, " : timeoutSeconds === undefined ? "" : `timed out (${timeoutSeconds}s limit), `;
	const ended = `${cause}exit ${exitCode}`;
	const lines = command.trim().split("\n");
	let shown = lines[0]!;
	if (shown.length > COMMAND_CHARS) shown = `${shown.slice(0, COMMAND_CHARS)}…`;
	else if (lines.length > 1) shown += " …";
	const log =
		logPath !== undefined
			? logRotated
				? `; latest output in ${logPath}.1 and ${logPath}`
				: `; full output in ${logPath}`
			: middleDropped
				? "; middle of output dropped, no Command log"
				: "";
	return `[bash ${ended}, ${duration.toFixed(1)}s: ${shown}${log}]`;
}
