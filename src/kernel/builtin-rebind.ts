// The Builtin-rebind line: one line in a Cell result for each Kernel builtin (`harness`, `bash`, `edit`, `outline`,
// `emit`) the Cell rebound (ADR 0011). The runtime binds `harness` again; the others keep the Cell's value.

import { openTag } from "../session/harness-markup.ts";

/** The runtime's display payload for one rebound builtin (rlm/repl.py `_check_kernel_builtins`). */
export const BUILTIN_REBIND_MIME = "application/vnd.unharnessed.builtin-rebind+json";

export interface BuiltinRebind {
	name: string;
	/** Whether the runtime bound the name to the builtin again. */
	restored: boolean;
	/** Whether the Cell deleted the name instead of binding it to something else. */
	deleted: boolean;
}

/** The Builtin rebind in a display frame's data, or undefined when it carries none or a malformed one. */
export function builtinRebindFromDisplay(data: unknown): BuiltinRebind | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const payload = (data as Record<string, unknown>)[BUILTIN_REBIND_MIME];
	if (typeof payload !== "object" || payload === null) return undefined;
	const { name, restored, deleted } = payload as Record<string, unknown>;
	// A Cell can emit this payload itself; only an identifier is safe to put unescaped in the one-line element (ADR 0010).
	if (typeof name !== "string" || !/^[A-Za-z_]\w*$/.test(name)) return undefined;
	return { name, restored: restored === true, deleted: deleted === true };
}

/** `<builtin-rebind name="edit">…</builtin-rebind>` on one line: what the name refers to now, and what to use. */
export function formatBuiltinRebind({ name, restored, deleted }: BuiltinRebind): string {
	const text = !restored
		? `This Cell rebound \`${name}\`; it keeps your value. The Kernel builtin is still available as \`harness.${name}\`.`
		: deleted
			? `This Cell deleted \`${name}\`; it is bound to the Kernel builtin again.`
			: `This Cell rebound \`${name}\`; it is bound to the Kernel builtin again and your value was dropped. Use another name for it.`;
	return `${openTag("builtin-rebind", { name })}${text}</builtin-rebind>`;
}
