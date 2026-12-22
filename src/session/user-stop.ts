// User-stop notices: tell the model that the user stopped a command or asked a task to cancel from `/kernel`.

import { element } from "./harness-markup.ts";

export const USER_STOP_TYPE = "ipython_user_stop";

export interface UserStopMessage {
	customType: typeof USER_STOP_TYPE;
	content: string;
	display: true;
}

export function commandStopMessage({ pid, command }: { pid: number; command: string }): UserStopMessage {
	return message(element("user-stop", { pid },
		`Command: ${JSON.stringify(command)}\n\n` +
		"The user stopped this command from /kernel, so its exit code does not mean it failed. " +
		"If you kept its handle, .output() or .tail(n) shows what it printed.",
	));
}

export function taskStopMessage(task: { name: string; function: string }): UserStopMessage {
	return message(element("user-stop", { task: task.name },
		`Function: ${task.function}\n\n` +
		"The user asked this asyncio task to cancel from /kernel. A task that catches the cancellation can still be running.",
	));
}

function message(content: string): UserStopMessage {
	return { customType: USER_STOP_TYPE, content, display: true };
}
