#!/usr/bin/env node
// Edit and escaping survey over pi session files.
//
// Usage:
//   node scripts/edit-survey.mjs [--json] [--since YYYY-MM-DD] [--min-calls N] [dir-or-file.jsonl ...]
//
// --min-calls hides table rows with fewer calls (default 20); --json keeps every row.
//
// With no paths it scans ~/.pi/agent/sessions (every project). Standalone: plain
// Node ESM with no dependencies, so it can be copied to another machine.
//
// Output contains aggregate counts only: tool families, model ids, and error
// categories. It never prints code, file paths, project names, or message text,
// so it is safe to share.
//
// What it counts, per tool family x model:
//   families  ipython | codemode | edit (edit, apply_patch, ...) | write | *all (every tool)
//   calls     tool results seen (a call without a result is not counted)
//   err       results with isError (codemode: "Script failed")
//   args_json "Invalid arguments ... JSON": the tool-call arguments themselves were malformed
//   syntax    the Cell/script failed to parse; split by cause in the breakdown:
//             fence (markdown ``` in code), string (unterminated string/template),
//             fstring, escape (unicode/escape error), indent, other
//   miss      an edit found no match, several matches, overlapping edits, or no change
//             (built-in edit tools, or the same errors raised inside codemode)
//   assert    ipython AssertionError (models often assert old text occurs once before replacing)
//   escWarn   ipython output with "SyntaxWarning: invalid escape sequence": a silent escaping slip
//             (typically a shell regex like '\s' inside a non-raw Python string)
//   writes    calls that write files (ipython/codemode: detected from the code)
//   refix     successful writes followed, within the next 3 tool calls, by another write to
//             a same literal path. A noisy proxy for "the first write was wrong"; compare it
//             across families, not as an absolute number.
// Sessions branched with /tree are read in file order, so branches add some noise.
// Malformed lines (for example a session still being written) are skipped and counted.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
let since = 0;
let minCalls = 20;
const roots = [];
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--json") continue;
	if (args[i] === "--min-calls") {
		minCalls = Number(args[++i]);
		if (!Number.isInteger(minCalls) || minCalls < 0) fail("--min-calls needs a whole number");
		continue;
	}
	if (args[i] === "--since") {
		since = Date.parse(args[++i] ?? "");
		if (Number.isNaN(since)) fail("--since needs a date like 2026-01-31");
		continue;
	}
	if (args[i] === "-h" || args[i] === "--help") {
		console.log("node edit-survey.mjs [--json] [--since YYYY-MM-DD] [--min-calls N] [dir-or-file.jsonl ...]");
		process.exit(0);
	}
	roots.push(args[i]);
}
if (roots.length === 0) roots.push(join(homedir(), ".pi", "agent", "sessions"));

function fail(msg) {
	console.error(msg);
	process.exit(1);
}

function* jsonlFiles(path) {
	let st;
	try {
		st = statSync(path);
	} catch {
		console.error(`skip (not found): ${path}`);
		return;
	}
	if (st.isFile()) {
		if (path.endsWith(".jsonl")) yield path;
		return;
	}
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const p = join(path, entry.name);
		if (entry.isDirectory()) yield* jsonlFiles(p);
		else if (entry.name.endsWith(".jsonl")) yield p;
	}
}

const EDIT_TOOLS = new Set(["edit", "Edit", "MultiEdit", "multi_edit", "str_replace_editor", "str_replace_based_edit_tool", "apply_patch", "insert"]);
const WRITE_TOOLS = new Set(["write", "Write", "create_file"]);

function familyOf(tool) {
	if (tool === "ipython" || tool === "codemode") return tool;
	if (EDIT_TOOLS.has(tool)) return "edit";
	if (WRITE_TOOLS.has(tool)) return "write";
	return undefined;
}

// --- classification -------------------------------------------------------

const RE_ARGS_JSON = /Invalid arguments for tool[^\n]*JSON|Unexpected token[^\n]*in JSON|is not valid JSON/i;
const RE_ARGS_SCHEMA = /Validation failed for tool/;
const RE_MISS = /Could not find|Could not apply edits|Found \d+ occurrences|must be unique|overlap in |No changes made/;

function syntaxCause(text) {
	if (text.includes("```")) return "fence";
	if (/f-string/i.test(text)) return "fstring";
	if (/unterminated (string|triple|template)|EOL while scanning|EOF while scanning|unexpected end of (string|template)|Unterminated (string|template)|Invalid or unexpected token/i.test(text)) return "string";
	if (/unicode error|escape/i.test(text)) return "escape";
	if (/IndentationError|TabError|unexpected indent|unindent/i.test(text)) return "indent";
	return "other";
}

/** Error categories for one failed result. */
function classify(family, text, details) {
	if (RE_ARGS_JSON.test(text)) return ["args_json"];
	if (RE_ARGS_SCHEMA.test(text)) return ["args_schema"];
	if (family === "ipython") {
		const e = details?.error;
		const ename = e?.ename ?? (text.match(/^(\w+Error)\b/m)?.[1] ?? "");
		if (/^(SyntaxError|IndentationError|TabError)$/.test(ename)) {
			const tb = Array.isArray(e?.traceback) ? e.traceback.join("") : text;
			return ["syntax", `syntax:${syntaxCause(`${ename} ${e?.evalue ?? ""} ${tb}`)}`];
		}
		if (ename === "AssertionError") return ["assert"];
		if (ename === "KeyboardInterrupt" || /interrupt|abort/i.test(text.slice(0, 200))) return ["aborted"];
		return ["runtime"];
	}
	if (family === "codemode") {
		const m = text.match(/Script error:\s*\n?([^\n]*)/);
		const line = m?.[1] ?? text.slice(0, 300);
		if (/^SyntaxError/.test(line)) return ["syntax", `syntax:${syntaxCause(line)}`];
		if (RE_MISS.test(line)) return ["miss"];
		if (/abort/i.test(line)) return ["aborted"];
		return ["runtime"];
	}
	if (RE_MISS.test(text)) return ["miss"];
	return ["other"];
}

// --- file-write detection --------------------------------------------------

const RE_PY_WRITE = /\.write_text\(|\.write_bytes\(|open\([^)\n]*,\s*(?:mode\s*=\s*)?["'][wax]|\bpi\.tool\(\s*["'](?:edit|write)["']/;
const RE_PY_PATH = /(?:Path|open)\(\s*[rRbB]?["']([^"'\n]+)["']/g;
const RE_JS_WRITE = /tools\.(?:edit|write)\(\s*\{[\s\S]{0,300}?\bpath\s*:\s*["'`]([^"'`\n]+)["'`]/g;

/** Literal paths a call writes, or undefined when it does not write files. */
function writtenPaths(family, toolArgs) {
	if (!toolArgs || typeof toolArgs !== "object") return undefined;
	if (family === "edit" || family === "write") {
		const p = toolArgs.path ?? toolArgs.file_path ?? toolArgs.filePath;
		return new Set(typeof p === "string" ? [p] : []);
	}
	const code = typeof toolArgs.code === "string" ? toolArgs.code : "";
	if (family === "ipython") {
		if (!RE_PY_WRITE.test(code)) return undefined;
		return new Set([...code.matchAll(RE_PY_PATH)].map((m) => m[1]));
	}
	if (family === "codemode") {
		const paths = [...code.matchAll(RE_JS_WRITE)].map((m) => m[1]);
		return paths.length > 0 ? new Set(paths) : undefined;
	}
	return undefined;
}

// --- aggregation -------------------------------------------------------------

const stats = new Map(); // `${family}\t${model}` -> row
function row(family, model) {
	const key = `${family}\t${model}`;
	let r = stats.get(key);
	if (!r) {
		r = { family, model, calls: 0, err: 0, writes: 0, refix: 0, escWarn: 0, cats: {} };
		stats.set(key, r);
	}
	return r;
}
const bump = (obj, k) => {
	obj[k] = (obj[k] ?? 0) + 1;
};

const totals = { files: 0, sessions: 0, badLines: 0, firstTs: Infinity, lastTs: -Infinity };
const REFIX_WINDOW = 3;

for (const root of roots) {
	for (const file of jsonlFiles(root)) {
		totals.files++;
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const calls = new Map(); // toolCallId -> { name, args, model }
		const recentWrites = []; // { idx, paths, row, counted }
		let resultIdx = 0;
		let used = false;
		for (const line of text.split("\n")) {
			if (!line.trim()) continue;
			let e;
			try {
				e = JSON.parse(line);
			} catch {
				totals.badLines++;
				continue;
			}
			if (e?.type !== "message" || !e.message) continue;
			const m = e.message;
			if (since && typeof m.timestamp === "number" && m.timestamp < since) continue;
			if (m.role === "assistant" && Array.isArray(m.content)) {
				for (const b of m.content) {
					if (b?.type === "toolCall") calls.set(b.id, { name: b.name, args: b.arguments, model: m.model ?? "unknown" });
				}
				continue;
			}
			if (m.role !== "toolResult") continue;
			used = true;
			if (typeof m.timestamp === "number") {
				totals.firstTs = Math.min(totals.firstTs, m.timestamp);
				totals.lastTs = Math.max(totals.lastTs, m.timestamp);
			}
			const call = calls.get(m.toolCallId);
			const tool = m.toolName ?? call?.name ?? "unknown";
			const model = call?.model ?? "unknown";
			const resultText = Array.isArray(m.content) ? m.content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("") : "";
			const family = familyOf(tool);
			const isError = !!m.isError || (family === "codemode" && resultText.startsWith("Script failed"));
			const idx = resultIdx++;

			const all = row("*all", model);
			all.calls++;
			if (isError) {
				all.err++;
				if (RE_ARGS_JSON.test(resultText)) bump(all.cats, "args_json");
			}
			if (!family) continue;

			const r = row(family, model);
			r.calls++;
			if (isError) {
				r.err++;
				for (const c of classify(family, resultText, m.details)) bump(r.cats, c);
			}
			if (family === "ipython") {
				const out = `${resultText}\n${m.details?.stderr ?? ""}`;
				if (/SyntaxWarning: invalid escape sequence/.test(out)) r.escWarn++;
			}

			const paths = writtenPaths(family, call?.args);
			if (!paths) continue;
			r.writes++;
			while (recentWrites.length && idx - recentWrites[0].idx > REFIX_WINDOW) recentWrites.shift();
			for (const w of recentWrites) {
				if (w.counted) continue;
				for (const p of paths) {
					if (w.paths.has(p)) {
						w.counted = true;
						w.row.refix++;
						break;
					}
				}
			}
			if (!isError && paths.size > 0) recentWrites.push({ idx, paths, row: r, counted: false });
		}
		if (used) totals.sessions++;
	}
}

// --- output ------------------------------------------------------------------

const FAMILY_ORDER = ["ipython", "codemode", "edit", "write", "*all"];
const rows = [...stats.values()].sort(
	(a, b) => FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family) || b.calls - a.calls,
);
const day = (ts) => (Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : "-");
const meta = {
	files: totals.files,
	sessionsWithToolResults: totals.sessions,
	skippedLines: totals.badLines,
	from: day(totals.firstTs),
	to: day(totals.lastTs),
	since: since ? day(since) : null,
};

if (asJson) {
	console.log(JSON.stringify({ meta, rows }, null, 2));
} else {
	const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)}%` : "-");
	const head = ["family", "model", "calls", "err", "err%", "args_json", "syntax", "miss", "assert", "escWarn", "writes", "refix", "refix%"];
	const table = [head];
	const shown = rows.filter((r) => r.calls >= minCalls);
	for (const r of shown) {
		const c = r.cats;
		const any = r.family === "*all";
		table.push([
			r.family,
			r.model,
			r.calls,
			r.err,
			pct(r.err, r.calls),
			c.args_json ?? 0,
			any ? "-" : (c.syntax ?? 0),
			any ? "-" : (c.miss ?? 0),
			r.family === "ipython" ? (c.assert ?? 0) : "-",
			r.family === "ipython" ? r.escWarn : "-",
			r.family === "*all" ? "-" : r.writes,
			r.family === "*all" ? "-" : r.refix,
			r.family === "*all" ? "-" : pct(r.refix, r.writes),
		].map(String));
	}
	const widths = head.map((_, i) => Math.max(...table.map((t) => t[i].length)));
	for (const t of table) console.log(t.map((v, i) => (i < 2 ? v.padEnd(widths[i]) : v.padStart(widths[i]))).join("  "));

	console.log("\nError breakdown (family / model: category=count)");
	for (const r of shown) {
		const cats = Object.entries(r.cats).sort((a, b) => b[1] - a[1]);
		if (r.family !== "*all" && cats.length) console.log(`  ${r.family} / ${r.model}: ${cats.map(([k, v]) => `${k}=${v}`).join(" ")}`);
	}
	if (shown.length < rows.length) console.log(`\n${rows.length - shown.length} rows under ${minCalls} calls hidden (--min-calls 0 shows all)`);
	console.log(`\n${meta.files} files, ${meta.sessionsWithToolResults} sessions with tool results, ${meta.from} .. ${meta.to}${meta.since ? ` (since ${meta.since})` : ""}`);
	if (meta.skippedLines) console.error(`skipped ${meta.skippedLines} malformed lines`);
}
