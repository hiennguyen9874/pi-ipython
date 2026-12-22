// Config: the `"pi-ipython"` section of `<agentDir>/settings.json`, then `<agentDir>/pi-ipython.json` (global),
// then the `"pi-ipython"` section of `<cwd>/.pi/settings.json`, then `<cwd>/.pi/pi-ipython.json` (project).
// Later sources win per key. Invalid values are reported and usually skipped.

import { readFileSync } from "node:fs";
import path from "node:path";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_PYTHON_VERSION } from "./kernel/bootstrap.ts";
import { DEFAULT_PACKAGE_PRELUDE, DEFAULT_PACKAGE_REQUIREMENTS, redactPackageUrls } from "./kernel/packages.ts";
import { DEFAULT_PRELUDE, preludeStatementNames } from "./kernel/prelude.ts";
import { SECTION_TAG_NAME } from "./prompt/section-tag.ts";

export const CONFIG_FILE_NAME = "pi-ipython.json";
/** pi's own settings file; pi-ipython reads only its `SETTINGS_KEY` section. */
export const SETTINGS_FILE_NAME = "settings.json";
export const SETTINGS_KEY = "pi-ipython";

export interface PiIpythonConfig {
	confirmEachCell: boolean;
	/** Background-command notices (default on): a finished Background command can start a turn (TUI and RPC only). */
	backgroundNotices: boolean;
	/** Prompt guidance for parallel work and waiting (default on). */
	parallelWorkPrompt: boolean;
	/** `edit(path, old, new)` in the Kernel and the prompt rule pointing at it (default on, #106); off keeps the replace-once rule. */
	editHelper: boolean;
	/** Off asks the provider for at most one tool call per reply (default on: the request is left as pi built it). */
	parallelToolCalls: boolean;
	/** `packages` concatenates global then project entries; Kernel packages apply only with `source: "uv"`. */
	python: { source: "uv" | "project"; version: string; defaultPackages: boolean; packages: string[] };
	output: { maxBytes: number; maxLines: number };
	/** A `bash()` Command log holds at most `maxBytes` per file before rotating to `.1`. */
	commandLog: { maxBytes: number };
	/**
	 * `compact` (default off, #144) swaps the per-tool listing for names and one line per namespace; needs `list`.
	 * `api` (default off, #136) teaches `harness.api(...)` for discovery and Call contracts instead of `harness.tools`,
	 * `harness.search`, `harness.describe` and `harness.describe_namespace`, which stay callable.
	 */
	harnessTools: { list: boolean; search: boolean; compact: boolean; api: boolean };
	/** `imports` concatenates global then project entries instead of the project winning. */
	prelude: { defaults: boolean; imports: string[]; prompt: boolean };
	/**
	 * Where `<ipython>` goes in pi's prompt: right after the first `ipythonAfter` section present,
	 * else before the first `ipythonBefore` section present, else at the end.
	 */
	systemPrompt: { ipythonAfter: string[]; ipythonBefore: string[] };
	/**
	 * Model calls from Cells (`harness.ask`, `harness.classify`); `model` is `provider/id`, unset meaning the session's model at
	 * call time. `classifier` is `provider/id`, unset meaning `harness.classify` fails.
	 */
	modelCalls: {
		enabled: boolean;
		model?: string;
		classifier?: string;
		maxPerCell: number;
		maxOutputTokens: number;
		thinking: ModelThinkingLevel;
	};
	/**
	 * Opt-in context management (ADR 0009): a Context-pressure notice and `harness.context`. `noticeThreshold` is a fraction
	 * (`0 < x < 1`) of pi's compaction trigger, or an absolute token count (an integer `>= 1`). `meter` ends each Cell
	 * result with a usage line: always (`true`), never (`false`), or while the estimate is at or past that threshold
	 * (`"auto"`); `list` needs `collapse`.
	 */
	contextManagement: {
		enabled: boolean;
		noticeThreshold: number;
		collapse: boolean;
		list: boolean;
		meter: MeterMode;
	};
}

/** `contextManagement.meter`: always, never, or while the estimate is at or past the notice threshold. */
export type MeterMode = boolean | "auto";

/** Default `contextManagement.noticeThreshold`: three quarters of pi's compaction trigger. */
export const DEFAULT_NOTICE_THRESHOLD = 0.75;

/** pi's sections that follow its `<rules>`, in render order: the default `systemPrompt.ipythonBefore`. */
const DEFAULT_IPYTHON_BEFORE: readonly string[] = ["docs", "addendum", "project_context", "skills", "cwd"];

/**
 * The import statements the Kernel bootstrap runs: the defaults (unless turned off), plus the default packages'
 * imports when those packages are installed, then the configured imports.
 */
export function effectivePrelude(config: PiIpythonConfig): string[] {
	const defaults = config.prelude.defaults
		? [...DEFAULT_PRELUDE, ...(hasDefaultPackages(config) ? DEFAULT_PACKAGE_PRELUDE : [])]
		: [];
	return [...new Set([...defaults, ...config.prelude.imports])];
}

/** The Kernel packages to install: the defaults (unless turned off), then the configured ones; none outside uv mode. */
export function effectivePackages(config: PiIpythonConfig): string[] {
	if (config.python.source !== "uv") return [];
	return [...new Set([...(config.python.defaultPackages ? DEFAULT_PACKAGE_REQUIREMENTS : []), ...config.python.packages])];
}

/** Whether the default packages' prelude applies: they are installed. */
export function hasDefaultPackages(config: PiIpythonConfig): boolean {
	return config.python.source === "uv" && config.python.defaultPackages;
}

export interface LoadedConfig {
	config: PiIpythonConfig;
	/** One message per problem, naming the file and the key. */
	errors: string[];
	warnings: string[];
}

/** Default `commandLog.maxBytes`: 32 MiB. */
export const DEFAULT_COMMAND_LOG_MAX_BYTES = 32 * 1024 * 1024;

const isPositiveInt = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
const sectionTagName = new RegExp(`^${SECTION_TAG_NAME}$`);
const isSectionNames = (v: unknown) =>
	Array.isArray(v) && v.every((name) => typeof name === "string" && sectionTagName.test(name));
const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const PROMPT_AFTER = "systemPrompt.ipythonAfter";
const PROMPT_BEFORE = "systemPrompt.ipythonBefore";
const INVALID_PLACEMENT = Symbol("invalid prompt placement");
const MODEL_REF = { valid: (v: unknown) => typeof v === "string" && /^[^/\s]+\/\S+$/.test(v), expected: 'a model as "provider/id"' };
const SECTION_NAMES_EXPECTED = 'an array of section tag names like "rules" (lowercase letters, digits, "_" or "-")';

/** Every supported key (dotted path), with its validator and a description of valid values. */
/** `warn`: an invalid value is a warning, not an error, and the key falls back to its default. */
const FIELDS: Record<string, { valid: (v: unknown) => boolean; expected: string; warn?: true }> = {
	confirmEachCell: { valid: (v) => typeof v === "boolean", expected: "true or false" },
	backgroundNotices: { valid: (v) => typeof v === "boolean", expected: "true or false" },
	parallelWorkPrompt: { valid: (v) => typeof v === "boolean", expected: "true or false" },
	editHelper: { valid: (v) => typeof v === "boolean", expected: "true or false" },
	parallelToolCalls: { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"python.source": { valid: (v) => v === "uv" || v === "project", expected: '"uv" or "project"' },
	"python.version": {
		valid: (v) => {
			if (typeof v !== "string" || !/^\d+\.\d+(\.\d+)?$/.test(v)) return false;
			const [major, minor] = v.split(".").map(Number);
			return major! > 3 || (major === 3 && minor! >= 11);
		},
		expected: 'a Python version >=3.11 like "3.13"',
	},
	"python.defaultPackages": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"python.packages": { valid: Array.isArray, expected: "an array of uv requirement strings" },
	"output.maxBytes": { valid: isPositiveInt, expected: "a positive integer" },
	"output.maxLines": { valid: isPositiveInt, expected: "a positive integer" },
	"commandLog.maxBytes": { valid: isPositiveInt, expected: "a positive integer" },
	"harnessTools.list": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"harnessTools.search": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"harnessTools.compact": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"harnessTools.api": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"prelude.defaults": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"prelude.imports": { valid: Array.isArray, expected: "an array of import statements" },
	"prelude.prompt": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	[PROMPT_AFTER]: { valid: isSectionNames, expected: SECTION_NAMES_EXPECTED },
	[PROMPT_BEFORE]: { valid: isSectionNames, expected: SECTION_NAMES_EXPECTED },
	"modelCalls.enabled": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"modelCalls.model": MODEL_REF,
	"modelCalls.classifier": MODEL_REF,
	"modelCalls.maxPerCell": { valid: isPositiveInt, expected: "a positive integer" },
	"modelCalls.maxOutputTokens": { valid: isPositiveInt, expected: "a positive integer" },
	"modelCalls.thinking": {
		valid: (v) => THINKING_LEVELS.includes(v as ModelThinkingLevel),
		expected: `one of ${THINKING_LEVELS.map((level) => JSON.stringify(level)).join(", ")}`,
	},
	"contextManagement.enabled": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"contextManagement.noticeThreshold": {
		valid: (v) => isPositiveInt(v) || (typeof v === "number" && v > 0 && v < 1),
		expected: "a fraction between 0 and 1, or a positive integer token count",
		warn: true,
	},
	"contextManagement.collapse": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"contextManagement.list": { valid: (v) => typeof v === "boolean", expected: "true or false" },
	"contextManagement.meter": { valid: (v) => typeof v === "boolean" || v === "auto", expected: 'true, false or "auto"', warn: true },
};
const SECTIONS = new Set(["python", "output", "commandLog", "harnessTools", "prelude", "systemPrompt", "modelCalls", "contextManagement"]);
const IMPORT_EXPECTED = 'one "import …" or "from … import …" statement (absolute, without "*")';
const PACKAGE_EXPECTED = 'a uv requirement string, not empty and not starting with "-"';

export function configPaths(cwd: string, agentDir = getAgentDir()): { global: string; project: string } {
	return {
		global: path.join(agentDir, CONFIG_FILE_NAME),
		project: path.join(cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME),
	};
}

/** pi's `settings.json` files, whose `"pi-ipython"` section is config too. */
export function settingsPaths(cwd: string, agentDir = getAgentDir()): { global: string; project: string } {
	return {
		global: path.join(agentDir, SETTINGS_FILE_NAME),
		project: path.join(cwd, CONFIG_DIR_NAME, SETTINGS_FILE_NAME),
	};
}

interface ConfigSource {
	/** The file, or the file and section, that messages name. */
	label: string;
	raw: Record<string, unknown>;
}

/** One scope's sources in override order: the `settings.json` section, then `pi-ipython.json`. */
function readScope(settingsFile: string, configFile: string, errors: string[]): ConfigSource[] {
	const sources: ConfigSource[] = [];
	const section = readSettingsSection(settingsFile, errors);
	if (section) sources.push({ label: `${settingsFile} ("${SETTINGS_KEY}")`, raw: section });
	const config = readJsonObject(configFile, errors);
	if (config) sources.push({ label: configFile, raw: config });
	return sources;
}

/**
 * The `"pi-ipython"` object in a pi `settings.json`. A missing or unparsable file is skipped silently, since pi
 * itself reports problems with its settings; a section that is not an object is reported.
 */
function readSettingsSection(file: string, errors: string[]): Record<string, unknown> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	if (!isPlainObject(parsed) || !Object.hasOwn(parsed, SETTINGS_KEY)) return undefined;
	const section = parsed[SETTINGS_KEY];
	if (isPlainObject(section)) return section;
	errors.push(`${file}: "${SETTINGS_KEY}" must be an object`);
	return undefined;
}

function isModelCallsKey(key: string): boolean {
	return key === "modelCalls" || key.startsWith("modelCalls.");
}

export function loadConfig(cwd: string, agentDir = getAgentDir(), projectTrusted = false): LoadedConfig {
	const errors: string[] = [];
	const warnings: string[] = [];
	const values = new Map<string, unknown>();
	const paths = configPaths(cwd, agentDir);
	const settings = settingsPaths(cwd, agentDir);
	const global = readScope(settings.global, paths.global, errors);
	for (const source of global) collect(source.raw, source.label, values, errors, warnings, true);
	const project = readScope(settings.project, paths.project, errors);
	for (const source of project) collect(source.raw, source.label, values, errors, warnings, projectTrusted);
	const hasPackages = (sources: ConfigSource[]) =>
		sources.some(({ raw }) => isPlainObject(raw.python) && Object.hasOwn(raw.python, "packages"));
	// Model calls spend the user's credentials, so an untrusted project cannot configure them.
	if (!projectTrusted && project.some(({ raw }) => Object.keys(raw).some(isModelCallsKey))) {
		warnings.push('Project "modelCalls" is ignored because the project is not trusted');
	}
	const get = <T>(key: string, fallback: T) => (values.has(key) ? (values.get(key) as T) : fallback);
	const invalidPlacement = values.get(PROMPT_AFTER) === INVALID_PLACEMENT || values.get(PROMPT_BEFORE) === INVALID_PLACEMENT;
	const source = get<"uv" | "project">("python.source", "uv");
	const packages = get<string[]>("python.packages", []);
	if (source === "project" && (hasPackages(global) || hasPackages(project))) {
		warnings.push('"python.packages" is ignored because python.source is "project"');
	} else if (!projectTrusted && hasPackages(project)) {
		warnings.push('Project "python.packages" is ignored because the project is not trusted');
	}
	const collapse = get("contextManagement.collapse", true);
	const list = get("contextManagement.list", false);
	if (list && !collapse) warnings.push('"contextManagement.list" is ignored because contextManagement.collapse is off');
	return {
		config: {
			confirmEachCell: get("confirmEachCell", false),
			backgroundNotices: get("backgroundNotices", true),
			parallelWorkPrompt: get("parallelWorkPrompt", true),
			editHelper: get("editHelper", true),
			parallelToolCalls: get("parallelToolCalls", true),
			python: { source, version: get("python.version", DEFAULT_PYTHON_VERSION), defaultPackages: get("python.defaultPackages", true), packages },
			output: { maxBytes: get("output.maxBytes", DEFAULT_MAX_BYTES), maxLines: get("output.maxLines", DEFAULT_MAX_LINES) },
			commandLog: { maxBytes: get("commandLog.maxBytes", DEFAULT_COMMAND_LOG_MAX_BYTES) },
			harnessTools: { list: get("harnessTools.list", true), search: get("harnessTools.search", true), compact: get("harnessTools.compact", false), api: get("harnessTools.api", false) },
			prelude: { defaults: get("prelude.defaults", true), imports: get<string[]>("prelude.imports", []), prompt: get("prelude.prompt", true) },
			systemPrompt: {
				ipythonAfter: invalidPlacement ? [] : get<string[]>(PROMPT_AFTER, []),
				ipythonBefore: invalidPlacement ? [...DEFAULT_IPYTHON_BEFORE] : get<string[]>(PROMPT_BEFORE, [...DEFAULT_IPYTHON_BEFORE]),
			},
			modelCalls: {
				enabled: get("modelCalls.enabled", false),
				...(values.has("modelCalls.model") ? { model: values.get("modelCalls.model") as string } : {}),
				...(values.has("modelCalls.classifier") ? { classifier: values.get("modelCalls.classifier") as string } : {}),
				maxPerCell: get("modelCalls.maxPerCell", 100),
				maxOutputTokens: get("modelCalls.maxOutputTokens", 4096),
				thinking: get<ModelThinkingLevel>("modelCalls.thinking", "off"),
			},
			contextManagement: {
				enabled: get("contextManagement.enabled", false),
				noticeThreshold: get("contextManagement.noticeThreshold", DEFAULT_NOTICE_THRESHOLD),
				collapse,
				list: list && collapse,
				meter: get<MeterMode>("contextManagement.meter", "auto"),
			},
		},
		errors,
		warnings,
	};
}

function readJsonObject(file: string, errors: string[]): Record<string, unknown> | undefined {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${file}: cannot read: ${String(error)}`);
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		errors.push(`${file}: invalid JSON: ${(error as Error).message}`);
		return undefined;
	}
	if (!isPlainObject(parsed)) {
		errors.push(`${file}: must contain a JSON object`);
		return undefined;
	}
	return parsed;
}

/** `trusted` is false for an untrusted project: its `python.packages` and `modelCalls` are skipped unread. */
function collect(
	raw: Record<string, unknown>,
	file: string,
	values: Map<string, unknown>,
	errors: string[],
	warnings: string[],
	trusted: boolean,
): void {
	const check = (key: string, value: unknown) => {
		if (key === "python.packages" && !trusted) return;
		const field = Object.hasOwn(FIELDS, key) ? FIELDS[key] : undefined;
		if (!field) errors.push(`${file}: unknown key "${key}"`);
		else if (!field.valid(value)) {
			const shown = JSON.stringify(value);
			const message = `${file}: "${key}" must be ${field.expected}, got ${key === "python.packages" ? redactPackageUrls(shown) : shown}`;
			if (field.warn) {
				warnings.push(`${message}; using the default`);
				values.delete(key);
			} else errors.push(message);
			if (key === PROMPT_AFTER || key === PROMPT_BEFORE) values.set(key, INVALID_PLACEMENT);
		} else if (key === "prelude.imports" || key === "python.packages") {
			const validate = key === "prelude.imports" ? validImports : validPackages;
			values.set(key, [...((values.get(key) as string[] | undefined) ?? []), ...validate(value as unknown[], file, errors)]);
		} else values.set(key, value);
	};
	for (const [key, value] of Object.entries(raw)) {
		if (!trusted && isModelCallsKey(key)) continue;
		if (!SECTIONS.has(key)) check(key, value);
		else if (!isPlainObject(value)) {
			errors.push(`${file}: "${key}" must be an object`);
			if (key === "systemPrompt") {
				values.set(PROMPT_AFTER, INVALID_PLACEMENT);
				values.set(PROMPT_BEFORE, INVALID_PLACEMENT);
			}
		} else for (const [sub, subValue] of Object.entries(value)) check(`${key}.${sub}`, subValue);
	}
}

/** Entries that are single import statements; each other entry is reported and skipped. */
function validImports(entries: unknown[], file: string, errors: string[]): string[] {
	return entries.flatMap((entry, i) => {
		if (typeof entry === "string" && preludeStatementNames(entry)) return [entry.trim()];
		errors.push(`${file}: "prelude.imports[${i}]" must be ${IMPORT_EXPECTED}, got ${JSON.stringify(entry)}`);
		return [];
	});
}

/** Entries that are uv requirements; each other entry is reported and skipped. */
function validPackages(entries: unknown[], file: string, errors: string[]): string[] {
	return entries.flatMap((entry, i) => {
		const requirement = typeof entry === "string" ? entry.trim() : "";
		if (requirement && !requirement.startsWith("-")) return [requirement];
		errors.push(`${file}: "python.packages[${i}]" must be ${PACKAGE_EXPECTED}, got ${redactPackageUrls(JSON.stringify(entry))}`);
		return [];
	});
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
