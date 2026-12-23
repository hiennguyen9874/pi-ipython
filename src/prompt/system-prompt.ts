// The sections pi-ipython inserts into pi's system prompt (ADR 0005): an Unharnessed-style
// REPL section and the skills list, which pi leaves out without an active file-reading tool.
//
// Adapted from Unharnessed (crates/uh-core/src/prompts/layers/core.md and
// system_prompt.rs at HEAD; packages/coding-agent/src/core/prompts/rlm.ts at 7d442aafa),
// without the spawn, factory, and memory sections; the Background-command notice branch only when enabled.
// Copyright (c) 2026 Unharnessed
// Copyright (c) 2025-2026 Prime Intellect Ltd.
// MIT License, see LICENSE.

import { formatSkillsForPrompt, type Skill } from "@earendil-works/pi-coding-agent";
import { MAX_MODEL_CALLS_IN_FLIGHT } from "../bridge/model-calls.ts";
import { DEFAULT_PACKAGE_PRELUDE, isOutlinePackage, PRE_IMPORTED_PACKAGE_LABELS } from "../kernel/packages.ts";
import { DEFAULT_PRELUDE, preludeNames } from "../kernel/prelude.ts";
import { SECTION_TAG_NAME } from "./section-tag.ts";

const CORE_PROMPT = `You have one tool, \`ipython\`. Each call runs a Cell in a persistent CPython Kernel. Write Python with top-level \`await\` (IPython \`%magic\` and \`!cmd\` are unavailable). Read and edit files in Python; run programs, including \`rg\` for search, with \`bash()\`.

## Shell commands

- \`bash(command: str, timeout: float | None = 600) -> BashHandle\` starts a command in a new process and returns at once; after \`timeout\` seconds it is killed (\`None\`: no timeout; the command stops at Kernel shutdown).
  - \`r = await bash(cmd)\` waits and gives a \`BashResult\` of plain values: \`.exit_code\`, \`.output\`, \`.duration\`, \`.timed_out\`, \`.ok\` (exit 0 and not timed out).
  - \`h = bash(cmd)\` gives a live \`BashHandle\`: \`.running\`, \`.tail(n=50)\`, \`.output()\`, \`.poll() -> BashResult | None\`, \`.kill()\`, \`.pid\`, \`.command\`; \`await h\` gives its \`BashResult\`.
- Write logic, loops, and parsing in Python; chain dependent shell steps with \`&&\`. \`os.chdir()\` and \`os.environ\` changes carry over to later \`bash()\` calls.
- A build, test, or install passed only if \`r.ok\` is true: check it before reporting success.`;

/** With parallelWorkPrompt on: fan-out and doing other work while a command runs. */
const PARALLEL_WORK_RULES = [
	"- Fan out commands that touch separate files, state, and ports, then collect them: `hs = [bash(c) for c in cmds]; rs = [await h for h in hs]`.",
	"- While independent work remains, keep `h`, do that work, and `await h` in a later Cell.",
];

/**
 * The completion decision for a running command, always present (#141): without a notice to resume the
 * task, the model waits in this turn; whether parallel-work advice is on does not matter.
 */
const WAIT_RULE = "- When the task needs a command's result, `r = await h` and check `r.ok` before relying on it.";

/** Appended to WAIT_RULE with Background-command notices on; the notice itself says how to read the result. */
const BACKGROUND_NOTICE_BRANCH = "If nothing else can proceed until a long command finishes, end the turn rather than await it: keep its handle and say what is pending. A `<bash-done …>` notice starts a later turn for it, possibly batched with other commands, delayed, or held until the user's next message.";

const PI_TOOLS_HEAD = [
	"- `harness`: Harness tools (the session's other tools, such as subagents or MCP servers), callable from Python",
	"  - `await harness.tools()`: list the callable tools as dicts with `name`, `description` (first line), and `namespace`",
];

const PI_SEARCH_LINE = "  - `await harness.search(query: str, limit: int = 8, namespace: str | None = None)`: the callable tools that best match `query` (words or a tool name), best first, as entries like `harness.tools()`; `namespace` searches only that namespace's tools";

const PI_DESCRIBE_LINES = [
	"  - `await harness.describe(name)`: a tool's full `description`, `parameters` JSON schema, usage `guidelines`, and `returns` (output schema, or `\"str\"`)",
	"  - `await harness.describe_namespace(name)`: a namespace's (for example an MCP server's) `description` and `instructions`",
];

/** In both prompt modes (ADR 0012): how to call a tool, whichever lookup is taught. */
const PI_CALL_LINE = "  - `await harness.tools.<name>(param=value, ...)`: call a tool with its parameters as keywords, or as one dict with all of them; use `harness.tools[\"<name>\"](...)` when the name is not an identifier. Returns a dict for tools with an output schema, otherwise text, and raises `harness.ToolError` on failure";

/** With parallelWorkPrompt on. */
const PI_CONCURRENCY_LINE = "  - Fan out calls that touch separate files and state: `import asyncio; await asyncio.gather(harness.tools.a(x=1), harness.tools.b(y=2))`.";

/** Batched read-only discovery (#136), with or without parallelWorkPrompt: the baseline the #132 eval compares `harness.api` to. */
const PI_DESCRIBE_FIRST_LINE = "  - Before first using a tool, call `await harness.describe(name)` to read its schema, guidelines, and returns; for several tools, `import asyncio; ds = await asyncio.gather(*(harness.describe(n) for n in names))`.";

/** With harnessTools.api on (#136): `harness.api` replaces `harness.tools`, `harness.search`, `harness.describe` and `harness.describe_namespace`. */
const PI_API_LINE_START = "  - `print(await harness.api(*items))`: Call contracts as Python stubs. An item is a tool name (its whole contract), a namespace such as an MCP server (its tools' signatures, or only their names when it is large)";
const PI_API_QUERY = ", or `{\"query\": \"what you want to do\", \"namespace\": name}` to search (`namespace` optional)";
const PI_API_LINE_END = "; no items lists every callable tool. Ask for everything you need in one call; \"…\" marks text cut short.";
const PI_API_FIRST_LINE = "  - Before first using a tool, read its Call contract with `print(await harness.api(name))`; batch every name you need in that call.";

const ENVIRONMENT_LINE = "- Run each project in its own environment (`uv run`, `.venv/bin/python`, or its documented commands); Kernel packages serve Cells only.";

const CELL_RULES_HEAD = [
	"## Working in Cells",
	"",
	"- Batch steps whose intermediate results you do not need to see. Print just enough: slices, counts.",
];

/** With the Outline package installed (uv mode). */
const OUTLINE_RULE = "- To read source code, start with `print(outline(path))`, not `cat` or `read_text()`: it gives a file's line count, signatures, and 1-based line ranges. Outline all the files you plan to read in one Cell (`for p in paths: print(p, outline(p))`), then print only the ranges the task needs (`sed -n 'a,bp'`, or `splitlines()[a-1:b]`). `rg -n` hits can give the ranges instead. Print a whole file only when it has under 200 lines or you need every part of it.";

/** With editHelper off. */
const REPLACE_ONCE_RULE = "- Edit by replacing text that occurs exactly once; check the count first.";

/** With editHelper on (#106): the runtime enforces the single match (ADR 0007), so the rule points at it. */
const EDIT_RULE = "- Edit files with `edit(path, old, new)`; it fails unless `old` occurs exactly once; to see the diff, leave the call last in the Cell or `print()` its result.";

const KEEP_DATA_RULE = "- Keep data in named variables; Python state survives compaction, until Kernel replacement.";

export interface PromptPrelude {
	/** Whether the default stdlib prelude runs. */
	defaults: boolean;
	/** Whether the default packages' imports run (the default packages are installed). */
	includeDefaultPackageImports: boolean;
	/** Configured import statements. */
	imports: readonly string[];
}

/** `datetime` is bound to the class; say so, since the module has the same name. */
const DEFAULT_PRELUDE_TEXT = preludeNames(DEFAULT_PRELUDE)
	.map((name) => (name === "datetime" ? "datetime (the class)" : name))
	.join(", ");

/** Whether the prompt lists the default packages' pre-imports. */
function listsPackageImports(prelude: PromptPrelude | undefined): boolean {
	return !!prelude && prelude.defaults && prelude.includeDefaultPackageImports;
}

/**
 * What the prelude bound, scoped to Cells so written files keep their imports. Stdlib defaults
 * are named; configured imports are shown whole, so the model uses them.
 */
function preludeLines(prelude: PromptPrelude): string[] {
	const { defaults, imports } = prelude;
	const withPackages = listsPackageImports(prelude);
	const configured = [...new Set(imports.map((statement) => statement.trim()))]
		.filter((statement) => !(defaults && DEFAULT_PRELUDE.includes(statement)))
		.filter((statement) => !(withPackages && DEFAULT_PACKAGE_PRELUDE.includes(statement)));
	if (!defaults && configured.length === 0) return [];
	return [
		"- Pre-imported in Cells only; files and scripts you write need their own imports:",
		...(defaults ? [`  - stdlib: ${DEFAULT_PRELUDE_TEXT}`] : []),
		...(withPackages ? [`  - packages: ${preludeNames(DEFAULT_PACKAGE_PRELUDE).join(", ")}`] : []),
		...(configured.length > 0
			? [`  - configured for this project, use them where they fit: ${configured.map((s) => `\`${s}\``).join("; ")}`]
			: []),
	];
}

const INSTALL_COMMAND = '`import shlex, sys; r = await bash(f"uv pip install --python {shlex.quote(sys.executable)} package-name")`';

/** The Kernel packages not already listed as pre-imports, and how to add one. */
function packagesLine(labels: readonly string[], listedImports: boolean): string {
	const others = listedImports ? labels.filter((label) => !PRE_IMPORTED_PACKAGE_LABELS.includes(label)) : labels;
	const install = `${INSTALL_COMMAND}, then check \`r.ok\`.`;
	if (others.length === 0) return `- Add a Kernel package with ${install}`;
	const heading = others.length < labels.length ? "Other Kernel packages" : "Installed Kernel packages";
	return `- ${heading}: ${others.join(", ")}. Add one with ${install}`;
}

export interface IpythonPromptOptions {
	/** Without it, the prompt does not mention the prelude. */
	prelude?: PromptPrelude;
	/** Adds the end-the-turn branch to the waiting rule, for commands that outlive their Cell. */
	backgroundNotices?: boolean;
	/** Adds fan-out and do-other-work guidance; the waiting rule is always present. */
	parallelWorkPrompt?: boolean;
	/** Points the edit rule at the Kernel's `edit()` instead of the replace-once rule (default on). */
	editHelper?: boolean;
	/** The Kernel packages (uv mode only; without it the prompt does not say how to install one). */
	packageLabels?: readonly string[];
}

/** The `<ipython>` section: the REPL's functions and rules, joined line by line. */
export function ipythonSection({ prelude, backgroundNotices = false, parallelWorkPrompt = true, editHelper = true, packageLabels }: IpythonPromptOptions): string {
	const shell = [
		CORE_PROMPT,
		...(parallelWorkPrompt ? PARALLEL_WORK_RULES : []),
		backgroundNotices ? `${WAIT_RULE} ${BACKGROUND_NOTICE_BRANCH}` : WAIT_RULE,
	];
	// The model calls `outline()` rather than importing its package, so the package is not listed.
	const outline = packageLabels?.some(isOutlinePackage) ?? false;
	const listedLabels = packageLabels?.filter((label) => !isOutlinePackage(label));
	const environment = [
		"## Python environments",
		"",
		ENVIRONMENT_LINE,
		...(prelude ? preludeLines(prelude) : []),
		...(listedLabels ? [packagesLine(listedLabels, listsPackageImports(prelude))] : []),
	];
	const cells = [...CELL_RULES_HEAD, ...(outline ? [OUTLINE_RULE] : []), editHelper ? EDIT_RULE : REPLACE_ONCE_RULE, KEEP_DATA_RULE];
	return [shell.join("\n"), environment.join("\n"), cells.join("\n")].join("\n\n");
}

/**
 * The `harness` API, for the `ipython` description while a Harness tool is callable: it can change within a run,
 * which the forced prompt cannot. `search` is whether `harness.search` is on; `api` (`harnessTools.api`) teaches
 * `harness.api` instead of the separate discovery calls.
 */
export function piToolsSection(search: boolean, parallelWorkPrompt = true, api = false): string {
	if (api) {
		return [
			PI_TOOLS_HEAD[0],
			`${PI_API_LINE_START}${search ? PI_API_QUERY : ""}${PI_API_LINE_END}`,
			PI_CALL_LINE,
			...(parallelWorkPrompt ? [PI_CONCURRENCY_LINE] : []),
			PI_API_FIRST_LINE,
		].join("\n");
	}
	return [
		...PI_TOOLS_HEAD,
		...(search ? [PI_SEARCH_LINE] : []),
		...PI_DESCRIBE_LINES,
		PI_CALL_LINE,
		...(parallelWorkPrompt ? [PI_CONCURRENCY_LINE] : []),
		PI_DESCRIBE_FIRST_LINE,
	].join("\n");
}

const CONTEXT_USAGE_HINT = "- `await harness.context.usage()`: how full your context is";
const CONTEXT_HELP_HINT = "`help(harness.context)` has the details.";

/**
 * The one hint line for `harness.context`, in the `ipython` description while `contextManagement.enabled` is on: with
 * `collapse` on, it also names `collapse()` and `original()`. It is fixed for the run; the signatures are behind
 * `help(harness.context)`, and the Collapse how-to is in the Context-pressure notice.
 */
export const CONTEXT_HINT_LINE =
	`${CONTEXT_USAGE_HINT} (token estimate, window, compaction trigger, notice threshold); ${CONTEXT_HELP_HINT}`;
export const CONTEXT_COLLAPSE_HINT_LINE =
	`${CONTEXT_USAGE_HINT}; \`harness.context.collapse()\`: replace finished Cells with your summary; \`harness.context.original()\`: read a Cell back by its tag; ${CONTEXT_HELP_HINT}`;

export const contextHintLine = (collapse: boolean): string => collapse ? CONTEXT_COLLAPSE_HINT_LINE : CONTEXT_HINT_LINE;

const PI_ASK_SIGNATURE_START = "- `await harness.ask(prompt: str, *, system: str | None = None";
const PI_ASK_SIGNATURE_END = ") -> str`: one Model call; the model sees only what you pass and returns its answer text";
const PI_ASK_USE_LINE = "  - Use it for semantic work code cannot do reliably, such as summarizing or extracting from text. Make each prompt self-contained: paste in the text to process, the criteria, and the output format. Check the answer against the task before using it.";
const PI_ASK_IMAGES_LINE = "  - Pass `images` to read or describe many images without adding them to the context; they are sent before `prompt`.";

const PI_ASK_FALLBACK_LINE = "  - For yes/no, labels, or scores, request a structured answer and validate it before using it.";
const PI_ASK_BATCH_LINE = "  - For independent prompts, take `batch = prompts[:remaining]` (`remaining` is the unused Cell budget), then `rs = await asyncio.gather(*(harness.ask(p) for p in batch), return_exceptions=True)`. Pair results with inputs; keep answers and handle exceptions separately.";

/** The shared images line; `apis` names the APIs it applies to when more than one takes images. */
const imagesLine = (apis = "") =>
	`  - \`images\`${apis} takes a list of paths, bytes, or PIL.Image; PNG/JPEG/WebP/GIF. Relative paths use the Kernel's current directory.`;

const PI_CLASSIFY_LINES = [
	"  - Prefer typed answers to parsing free text for yes/no, label selection, or scoring. Ask all questions about one `state` in one call.",
	'  - Pass a non-empty `questions` dict mapping string IDs to question objects. For example: `a = await harness.classify({"review": text}, {"positive": {"type": "bool", "instructions": "Is the review positive?", "criteria": {"true": "Positive", "false": "Not positive"}}})`; read `a["positive"]["probability"]`.',
	'  - Each question has `type`, `instructions` (a string), and `criteria`: for `bool`, `{"true": meaning, "false": meaning}`; for `choice`, `{label: meaning}`; for `score`, `[level, ...]` (lowest first). Meanings and levels are strings.',
	'  - Answers include `type` and: for bool, `probability` of true; for choice, the label in `choice`, per-label `probabilities`, and `confidence`; for score, `score` (expected level index) and `confidence`.',
];

/** Model-call limits and guidance for the APIs that resolve in the live `ipython` loadout. */
export function modelCallsSection({ maxPerCell, ask, classify, askImages = false, classifierImages = false }: {
	maxPerCell: number;
	ask: boolean;
	classify: boolean;
	askImages?: boolean;
	classifierImages?: boolean;
}): string | undefined {
	const calls = [ask && "`harness.ask`", classify && "`harness.classify`"].filter(Boolean).join(" and ");
	if (!calls) return undefined;
	return [
		`- Model calls (${calls}): at most ${maxPerCell} total per Cell, with at most ${MAX_MODEL_CALLS_IN_FLIGHT} in flight. The host queues calls waiting for a slot. Fit each batch within the remaining Cell budget and process the rest in later Cells.`,
		"  - Await Model calls in their originating Cell. Failed requests raise `harness.ModelCallError`.",
		...(ask ? [
			`${PI_ASK_SIGNATURE_START}${askImages ? ", images: list | None = None" : ""}${PI_ASK_SIGNATURE_END}`,
			PI_ASK_USE_LINE,
			// The images line appears once, under the first API that takes images.
			...(askImages ? [PI_ASK_IMAGES_LINE, imagesLine(classifierImages ? " (for `harness.ask` and `harness.classify`)" : "")] : []),
			...(!classify ? [PI_ASK_FALLBACK_LINE] : []),
			PI_ASK_BATCH_LINE,
		] : []),
		...(classify ? [
			`- \`await harness.classify(state: dict, questions: dict${classifierImages ? ", *, images=None" : ""}) -> dict\`: ask a classifier model typed questions about the JSON \`state\`; returns the answers by question ID`,
			...(classifierImages && !askImages ? [imagesLine()] : []),
			...PI_CLASSIFY_LINES,
		] : []),
	].join("\n");
}

/** The `<skills>` section's content, or undefined when no skill is visible to the model. */
function skillsSection(skills: readonly Skill[]): string | undefined {
	const listed = formatSkillsForPrompt([...skills], "indirect").trim();
	if (!listed) return undefined;
	return `Read a skill's SKILL.md with Python at its listed location, e.g. \`open(location).read()\`.\n${listed}`;
}

/** Start and end offsets of complete sections, ignoring Markdown examples without changing offsets. */
function sectionRanges(prompt: string): Map<string, { start: number; end: number }> {
	let fence: string | undefined;
	const unfenced = prompt.replace(/[^\r\n]+/g, (line) => {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
			return " ".repeat(line.length);
		}
		if (!marker) return line;
		fence = marker[1];
		return " ".repeat(line.length);
	});
	const ranges = new Map<string, { start: number; end: number }>();
	const completeSection = new RegExp(String.raw`^<(${SECTION_TAG_NAME})>(?:[^\r\n]*|\r?\n[\s\S]*?^)</\1>[ \t]*(?=\r?$)`, "gm");
	for (const match of unfenced.matchAll(completeSection)) {
		const name = match[1]!;
		if (!ranges.has(name)) ranges.set(name, { start: match.index, end: match.index + match[0].length });
	}
	return ranges;
}

/** Where to insert a section: right after the first of `after` present, else before the first of `before`. */
interface SectionPlacement {
	after?: readonly string[];
	before: readonly string[];
}

function insertSection(prompt: string, name: string, content: string, { after = [], before }: SectionPlacement): string {
	const ranges = sectionRanges(prompt);
	if (ranges.has(name)) return prompt;
	const section = `<${name}>\n${content}\n</${name}>`;
	for (const marker of after) {
		const range = ranges.get(marker);
		if (!range) continue;
		const tail = prompt.slice(range.end);
		// Reuse existing line breaks instead of collapsing spacing from another extension.
		const separator = !tail || /^\r?\n[ \t]*\r?\n/.test(tail) ? "" : "\n";
		return `${prompt.slice(0, range.end)}\n\n${section}${separator}${tail}`;
	}
	for (const marker of before) {
		const range = ranges.get(marker);
		if (range) return `${prompt.slice(0, range.start)}${section}\n\n${prompt.slice(range.start)}`;
	}
	return prompt.trim() ? `${prompt.trimEnd()}\n\n${section}` : section;
}

/** Add the skills list before `<cwd>`, then place `<ipython>` using the complete set of sections. */
export function extendSystemPrompt(
	systemPrompt: string,
	skills: readonly Skill[],
	options: IpythonPromptOptions,
	placement: SectionPlacement,
): string {
	const skillsContent = skillsSection(skills);
	const prompt = skillsContent ? insertSection(systemPrompt, "skills", skillsContent, { before: ["cwd"] }) : systemPrompt;
	return insertSection(prompt, "ipython", ipythonSection(options), placement);
}
