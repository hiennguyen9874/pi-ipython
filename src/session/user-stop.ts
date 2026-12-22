// User-stop notices: tell the model that the user, not a failure, stopped a command or task from `/kernel`.

export const USER_STOP_TYPE = "ipython_user_stop";

export interface UserStopMessage {
	customType: typeof USER_STOP_TYPE;
	content: string;
	display: true;
}

export function commandStopMessage({ pid, command }: { pid: number; command: string }): UserStopMessage {
	return message(
		`[user-stop pid:${pid}]\n\nCommand: ${JSON.stringify(command)}\n\n` +
		"The user stopped this command; it did not fail. Read what it printed with its handle's .output() or .tail(n).",
	);
}

export function taskStopMessage(task: { name: string; function: string }): UserStopMessage {
	return message(
		`[user-stop task:${JSON.stringify(task.name)}]\n\nFunction: ${task.function}\n\n` +
		"The user asked this asyncio task to cancel; it did not fail. A task that handles the cancellation can still be running.",
	);
}

function message(content: string): UserStopMessage {
	return { customType: USER_STOP_TYPE, content, display: true };
}
