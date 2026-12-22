// Loose tool names, shared by Bridged calls (`harness.tool`, `harness.describe`) and `harness.api`, so every lookup accepts the
// same spellings (#135).

/**
 * A name compared loosely, as pi 1.9 codemode compares tool members: lowercase, every character outside `[a-z0-9]`
 * removed. A leading `mcp__` (or `mcp.`, `mcp/`) is dropped too, so `github.get_me` finds `mcp__github__get_me`.
 */
export function looseToolKey(name: string): string {
	return name.trim().replace(/^mcp(?:__|[^a-z0-9_])/i, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Tools whose loose key equals `name`'s; none for a name with no letters or digits. */
export function looselyNamed<T extends { name: string }>(tools: readonly T[], name: string): T[] {
	const wanted = looseToolKey(name);
	return wanted === "" ? [] : tools.filter((tool) => looseToolKey(tool.name) === wanted);
}
