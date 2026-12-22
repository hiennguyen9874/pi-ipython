// Harness markup (ADR 0010): messages the harness writes to the model (Cell tags, notices, Collapse and original()
// headers) are XML-style elements, like pi's `<summary>` and the system prompt's sections. Markers inside a Cell's
// output (`[stderr]`, `[… elided]`, Command-status lines, the Per-Cell meter) keep square brackets.

type AttrValue = string | number | boolean | undefined;

/** `value` escaped for a double-quoted attribute. */
function escapeAttr(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** ` a="1" b="x"` for the defined attributes, in order; `true` is written as "true", `false` and undefined are left out. */
function attrs(values: Record<string, AttrValue>): string {
	return Object.entries(values)
		.filter(([, v]) => v !== undefined && v !== false)
		.map(([k, v]) => ` ${k}="${escapeAttr(String(v))}"`)
		.join("");
}

/** The opening tag `<name a="1">`. */
export function openTag(name: string, values: Record<string, AttrValue> = {}): string {
	return `<${name}${attrs(values)}>`;
}

/**
 * `body` wrapped in a `name` element, each tag on its own line. A closing tag of the same name inside the body (Cell
 * output, a command, a summary) is escaped as `<\/name`, so the element cannot be closed early.
 */
export function element(name: string, values: Record<string, AttrValue>, body: string): string {
	const safe = body.replaceAll(`</${name}`, `<\\/${name}`);
	return `${openTag(name, values)}\n${safe}\n</${name}>`;
}

/** The Cell tag line: `<cell id="c12"/>`. */
export function cellTagLine(n: number): string {
	return `<cell id="c${n}"/>`;
}

/** A Cell tag line at the start of a result's text, with its newline: the current form or the `[c12]` of older sessions. */
export const LEADING_CELL_TAG = /^(?:<cell id="c[1-9]\d*"\/>|\[c[1-9]\d*\])(?:\n|$)/;
