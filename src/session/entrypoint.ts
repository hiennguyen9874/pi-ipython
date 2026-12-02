import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type EntrypointMode = "Tool mode" | "REPL mode";

/** Extensions of one session share an event bus, also while they load: entrypoints announce themselves on it. */
const ENTRYPOINT_CHANNEL = "pi-ipython:entrypoint";

interface EntrypointClaim {
	mode: EntrypointMode;
	/** Filled in synchronously by the entrypoints that loaded earlier. */
	loaded: EntrypointMode[];
}

export const ENTRYPOINT_CONFLICT_ERROR =
	"pi-ipython: Tool mode and REPL mode cannot be loaded together; both own the `ipython` tool. " +
	"Start REPL mode without the pi-ipython package: `pi -ne -e builtin:mcp -e <other extensions> -e <pi-ipython>/src/repl/index.ts`.";

/**
 * Call first in an entrypoint's factory. Throws when the other mode already loaded in this session, so the
 * entrypoint that loads second fails to load, whichever it is, and pi reports the error at startup.
 */
export function claimEntrypoint(pi: ExtensionAPI, mode: EntrypointMode): void {
	const claim: EntrypointClaim = { mode, loaded: [] };
	pi.events.emit(ENTRYPOINT_CHANNEL, claim);
	if (claim.loaded.some((other) => other !== mode)) throw new Error(ENTRYPOINT_CONFLICT_ERROR);
	pi.events.on(ENTRYPOINT_CHANNEL, (data) => {
		(data as EntrypointClaim).loaded.push(mode);
	});
}
