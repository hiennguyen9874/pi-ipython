# Changelog

## [Unreleased]

### Added

- The TUI branch-switch prompt now offers "Keep Kernel (no model notice)" to preserve Python state without sending a branch-switch warning to the model.

- `ipython` accepts raw Python on models pi marks as grammar-capable (#140). Other models still send a JSON `code` string. Both run the same Cell; Python string literals still follow Python’s escaping rules.
- `await pi.api(*items)` (#136): one lookup that answers with Call contracts as compact Python stubs, ported from codemode's `api()`. A tool name gives `async def name(param: type, opt: type = ...) -> returns` with a docstring of the description, parameter notes, guidelines, and return notes; a namespace gives its description, instructions, and tools' stubs (first sentences past 6000 characters, then only names); `{"query": ..., "namespace": ...}` searches; no items lists every callable tool. Loose spellings work, unmatched names are searched for, answers follow argument order and are cut at 20000 characters, led by a line pointing at `pi.tools()` and ending with `…`. Stubs keep required arguments from `allOf` parts, `anyOf`/`oneOf` beside properties, and required names without a property. A search inside a small namespace shows it whole only without a `limit`, and says so; an index too long for one answer lists namespaces with their tool counts. With `piTools.search: false` it answers names, namespaces and the index but never searches. `pi.tools`, `pi.search`, `pi.describe` and `pi.describe_namespace` are unchanged.
- `piTools.api` (default `false`, #136): an experiment for the #132 eval. The `pi` section of the `ipython` description teaches `pi.api` and `pi.tool` instead of the four separate discovery calls, and the Listed Pi tools (full, or compact with `piTools.compact`, #144) point at `pi.api()` and `pi.api(name)`. With the option off the description is unchanged.
- `BashResult` gains `timed_out`, `log_path` (the Command log, set only when `output` dropped its middle) and an `ok` property (`exit_code == 0 and not timed_out`); `exit_code` stays the process's own (#153). A Cell that awaits a `bash()` result that exited nonzero or timed out gets a Command-status line, such as `[bash exit 7, 0.1s: echo misleading; exit 7]`, naming the Command log when there is one. It survives Cell output truncation and never fails the Cell.
- `piTools.compact` (default `false`, #144): an experimental compact Listed Pi tools for the #132 eval. The `ipython` description names namespace-less `direct` and `codemode` tools on one line, then gives one line per namespace holding any callable tool, `deferred` ones (such as MCP servers) included, with its tool count and the first line of its description, plus one shared hint for listing a namespace's tools: a `pi.tools()` filter, and `pi.search(query, namespace=name)` for matches while `piTools.search` is on. Tools inside namespaces and namespace-less `deferred` tools are not named, so the intro marks the list as possibly incomplete and points at `pi.tools()`. The listing fits 1000 estimated tokens; namespace lines are placed first, and omitted namespaces and tools are counted on a last line. Exposure, permissions, callability, and Call contracts are unchanged; `piTools.list: false` still leaves the listing out. With the option off the description is unchanged.

### Changed

- The `pi` section's describe-first line also shows batching `pi.describe` with `asyncio.gather` (#136), the baseline the #132 eval compares `pi.api` with.
- Trim duplicate wording from the `<ipython>` section and the `ipython` tool description; no rule is added or removed.

### Fixed

- `outline()` works with `tree-sitter-language-pack` 2.x while retaining support for the previous API.
- `outline()` gives first-time parser downloads up to 30 seconds (was 10) and shows how to cache a parser ahead of time if the download times out.
- `outline()` preserves multiline C function signatures and leaves out function bodies, even when the body starts on the same line.

## [0.6.0] - 2026-12-06

### Changed

- The Kernel imports the default packages' prelude (`np`, `pd`, `requests`, `httpx`, `yaml`) lazily: the names are bound at Kernel start and each module loads on its first attribute access, so a Kernel starts without loading numpy and pandas (about 0.25 s of CPU, more with OpenBLAS starting a thread per core). A missing module still fails at start with the same prelude warning; an installed module that fails to import now fails at first use. The failed module and its prelude alias are removed so an explicit import can retry. Configured `prelude.imports` still run eagerly.
- Tests: Vitest runs Kernels with one BLAS thread and shortened busy, shutdown, abort-grace and state-listing timeouts (`src/kernel/test-timeouts.ts`); `npm run test:ts:real-timeouts` runs the affected tests with the production values. The TypeScript suite drops from about 55 s to about 19 s on 16 cores.

- `contextManagement.meter` (#124, part of #109) also accepts `"auto"`, the new default (was `false`; it still applies only with `contextManagement.enabled`): the per-Cell meter line is added only while pi's latest estimate is at or above the effective notice threshold, also when the notice itself was held back, and stops once a known estimate falls below it (for example after a Collapse or a compaction). It never shows while the estimate is unknown or when the threshold is at or above the compaction trigger. `true` and `false` keep their meaning and the line's wording is unchanged. Any other value is now a config warning (not an error) and falls back to `"auto"`, also over a valid global value. README: the config section says which invalid values fall back to the default; ADR 0009: `true` shows the line on every result while the estimate is known.
- `contextManagement.noticeThreshold` (#123, part of #109) also accepts a fraction `0 < x < 1` of pi's compaction trigger (`contextWindow - reserveTokens` from pi's effective settings, per-model overrides included; the context window when compaction is off), and its default changes from the absolute 100,000 to `0.75`, so the Context-pressure notice (still best-effort) now fires on windows below about 116K too, as long as the window is larger than `reserveTokens`. A fraction is rounded down to whole tokens. An integer `>= 1` is still an absolute token count. `pi.context.usage()` reports the effective threshold in tokens as `notice_threshold` (`None` while a fractional threshold's window is unknown, and the notice is skipped then), and the per-Cell meter shows it as `notice at N` while the notice can fire. Any other value is a config warning (not an error) and falls back to the default.

### Added

- Config can also live in pi's own settings files, under a `"pi-ipython"` key: `~/.pi/agent/settings.json` (global) and `.pi/settings.json` (project). Sources apply in order: global `settings.json`, `~/.pi/agent/pi-ipython.json`, project `settings.json`, `.pi/pi-ipython.json`; later ones win per key, and `prelude.imports` / `python.packages` combine all of them. Problems in the section are reported as `<file> ("pi-ipython"): …`; a `"pi-ipython"` value that is not an object is an error; an unreadable or invalid `settings.json` is left to pi to report. Trust rules apply to the project `settings.json` as to `.pi/pi-ipython.json`.
- Compacted-Cells notice (#125, part of #109): with `contextManagement.enabled` and `collapse` on, after every pi compaction (threshold, overflow or manual `/compact`) that summarized at least one tagged Cell on the active branch, the model gets one `[compacted-cells]` notice naming exactly those tags, folded into runs as `pi.context.list()` folds them (`c1-c40, c43-c57`; gaps are Cells on other branches; Cells inside committed Collapses count), with `c1 … c57 (N Cells)` beyond about 500 characters, and how to read one back with `await pi.context.original(...)`. Sent whether or not a Kernel is running, after the Python-state notice when one is sent. New content only: a deferred one keeps the place where requests first carried it (sharing the Python-state notice's saved anchor, so it survives resume), and no Collapse span may cross it. Not sent with either switch off or when the compaction summarized no tagged Cell; a never-enabled session is unchanged. `original()` keeps working with the switches off while the branch carries one. A notice whose anchor a later compaction summarized, while keeping the notice, follows that compaction's summary (Python-state notices too).
- Per-Cell meter (#117, part of #109): with `contextManagement.enabled` and `meter` on (`"auto"` by default since #124), every `ipython` result ends with one line such as `[context ~41200/200000 tokens, compaction at 183616; latest available estimate, not counting this result]`: pi's latest token estimate, the context window and pi's compaction trigger from its effective settings (including per-model `reserveTokens` overrides; left out when compaction is off). Skipped while the estimate is unknown or cannot be computed (the Cell tag is kept). New content only; with `meter` off results are unchanged. Works with `collapse` on or off.
- `await pi.context.list()` (#116, part of #109): with `contextManagement.list` on (and `enabled` and `collapse`), returns one bounded row per visible unit of the context: a visible tagged Cell (`tag`, preview of code and result) or a visible Collapsed span (its tags with runs folded, such as `c3-c5` or `c3-c4, c7`; preview of the header's tag line and the summary; `collapsed: True`). Cells inside a Collapsed span, user messages, notices and untagged Cells get no rows. Rows also carry `start`/`end` tags as candidate endpoints for `collapse()` (which may still refuse the span) and the unit's visible `chars` (only part of a turn's Collapse budget). Previews are at most 120 characters, never splitting a surrogate pair, and at most the oldest 200 units are returned; the result's `omitted` attribute and repr report the newer units left out. Off by default; while off (or with `collapse` off, which `list` needs and which is reported as a config warning) it raises `pi.ContextError`. The tool description and requests are unchanged, also when `list()` is called and its rows are not printed.

- `await pi.context.collapse(start_tag, end_tag, summary)` (#113, part of #109): with `contextManagement.enabled` and `collapse` on, a Cell stages a Collapse of the turns from the start tag's turn through the end tag's turn; at `turn_end` it is checked again and committed as `context_edit` entries (the span's first assistant entry is replaced by a host header plus the summary, which drops its tool calls; every other entry is omitted) and an `ipython_collapse` marker entry. The receipt names the span actually used: ends inside a multi-Cell turn widen to the whole turn, and ends inside an earlier Collapsed span widen to it (flattened). Rejected in the Cell with `pi.ContextError`: content outside the allowlist (user messages, State-loss notices inside Cell results, Python-state and other notices, other tools' calls, the current turn), unknown or compacted tags, start after end, a summary over about 2,000 characters, header plus summary over half the span's text as currently visible (images do not count), and a second Collapse in the same assistant turn, even after the Cell that staged the first one fails. A Cell that fails or is aborted discards its Collapse; a failed turn-end check appends a short `[collapse-failed]` notice. With `collapse` on, the Context-pressure notice carries the Collapse how-to and the `pi.context` hint line names `collapse()`; with it off, neither mentions Collapse. Host requests now carry the calling Cell's tool call id.

- Collapse across nesting, branches and resume (#115, part of #109): tests pin that a Collapse over an earlier one flattens into one header covering the union of tags, with the earlier header omitted; that `original()` reads tags inside nested spans and inside spans pi compaction has since summarized; that navigating to before a Collapse shows the originals and navigating back shows the summary; that committed Collapses survive resume and Kernel replacement; and that resuming with the feature off keeps them in requests, adds no Cell tags, Collapse edits or notices, raises the feature-off error for `usage()` and `collapse()`, and still answers `original()` while the active branch carries the Collapse (on a branch without one it raises the feature-off error too). They also pin that a nested Collapse whose header plus summary is shorter than the visible span, but over half of it, is rejected.

- Collapse and the existing notices (#114, part of #109): a deferred Python-state notice (compaction during a run) stays where requests first carried it when a Collapse omits the message it followed: it then follows the Collapse header. A span that holds that message before its last turn crosses the notice as the model saw it, even though pi stored the notice later, and is rejected as holding a Python-state notice; a span across where pi stored it is accepted. The notice's place is saved as a hidden `ipython_state_anchor` session entry, so it survives resume. A failed Collapse's notice no longer claims the span is still in context. Pi compaction after a Collapse summarizes the projection (header plus summary, not the originals).

- `await pi.context.original(tag)` (#112, part of #109): with `contextManagement.enabled` and `collapse` on, returns the original code and result text of the Cell tagged `tag` (`"c12"`, `"[c12]"` or `12`) as one str, read from the session history of the active branch, including Cells pi compaction has summarized. Tags only on other branches are unknown, and malformed tags (such as `"[c12"` or `None`) are invalid; both raise `pi.ContextError`, after the feature-off error when the switches are off. Image blocks are reported, not re-sent; printing it follows the normal output limits and Spill files. Read-only: it appends no edit or entry beyond the Cell's own history. While the branch carries a committed Collapse, marked by an `ipython_collapse` session entry beside its edits, it keeps working with the feature turned off. The `pi.context` hint line names it while `collapse` is on.

- Cell tags (#111, part of #109): with `contextManagement.enabled` and `collapse` on, every `ipython` result (successful, failed, aborted, rejected by approval, State-loss, or an error pi returns without running the Cell, such as invalid arguments or a blocked call) starts with a tag such as `[c12]` on its own line. Tags are monotonic and unique across all branches of the session, derived from the tag numbers stored in session entries (never from result text) so numbering continues after Kernel replacement and resume. With either switch off, results are unchanged.

- Opt-in `contextManagement` config (#110, part of #109): with `enabled`, the model gets a one-off Context-pressure notice when pi's context estimate reaches `noticeThreshold` tokens (default 100,000; never at or above pi's compaction trigger, held back when the notice itself would push the context past that trigger, and re-armed after any compaction, including one another extension drafts at a turn boundary, or a known estimate below the count, including one `usage()` reads), and `await pi.context.usage()` reports the token estimate, context window, compaction trigger and threshold. The `pi` API part of the `ipython` description gets one hint line. `list` and `meter` are accepted but not used yet. Off by default; a session that never enabled it sends the same requests as before.

- Experimental `outline(path)` (#69): add `tree-sitter-language-pack` to `python.packages` and every Kernel binds `outline`, which returns a source file's line count, imports, constants, types, classes with methods, and functions, with signatures and 1-based line ranges (one range for the whole imports block). In uv mode the system prompt tells the model to outline a large source file before reading only the lines it needs, and leaves the package out of its package list. Off unless the package is installed.

## [0.5.1] - 2026-11-29

### Changed

- The `pi.ask` guidance in the `ipython` description now says the model sees only what the Cell passes and asks for self-contained prompts that include the text to process, the criteria, and the output format.

### Fixed

- The README config-defaults test reads the reworded defaults heading and parses only the config table.

## [0.5.0] - 2026-11-23

### Added

- Classifier image input: `pi.classify(state, questions, images=[...])` accepts mixed paths and bytes-like values. Relative paths use the Kernel's current directory; the host detects PNG/JPEG/WebP/GIF from content and rejects unsupported input before spending Model-call budget. Image guidance appears only for image-capable classifiers. (#80)
- Pillow is installed in the default Kernel environment without being pre-imported. `pi.classify` accepts Pillow images alongside paths and bytes, encoding them as PNG without resizing and converting unsupported modes to RGB or RGBA as needed. (#81)
- `pi.ask` image input: `pi.ask(prompt, images=[...])` accepts the same paths, bytes-like values, and Pillow images as `pi.classify`, sent before the prompt text to the same model. Images for a model without image input, unreadable files, and unsupported formats raise `pi.ModelCallError` before spending Model-call budget. The `ipython` description mentions `images` for `pi.ask` only while its model accepts images. (#85)

### Fixed

- Classifier images accept non-contiguous memoryviews. On POSIX, image paths containing a symlink followed by `..` select the same file as Python’s `open()`. (#80)
- Classifier images preserve transparency when converting 32-bit grayscale Pillow images to PNG. (#81)
- Model calls that finish preparing images after their Cell aborts or ends now fail without waiting for a slot or using the Cell's budget. (#85)

## [0.4.0] - 2026-11-22

### Added

- Model calls: with `modelCalls.enabled: true`, a Cell can `await pi.ask(prompt, system=None)` to send one request to a model with no tools and get its answer text back. The model is `modelCalls.model` (exact `provider/id`) or the session's current model. At most 8 calls run at once per Cell, and at most `modelCalls.maxPerCell` (default 100) are sent per Cell. Each call's output is capped by `modelCalls.maxOutputTokens` (default 4096), and `modelCalls.thinking` (default `"off"`) sets its thinking level. Usage is added to the `ipython` result, so pi counts it in session totals. Esc aborts calls in flight. Every failure raises `pi.ModelCallError`. Project `modelCalls` settings apply only in trusted projects. The `ipython` description explains `pi.ask` only while Model calls are on. (#75)

- Classifier Model calls: with `modelCalls.enabled: true`, `await pi.classify(state, questions)` returns bool, choice, and score answers by question ID. Set `modelCalls.classifier` to an exact `provider/id`; there is no fallback. Each request shares `pi.ask`’s per-Cell budget, eight in-flight slots, usage totals, TUI summary, and abort behavior. Classifier image input is not included. (#79)

- Model calls in the TUI: a Cell that made Model calls shows one line, `N model calls · X tok · $Y`, updated while it runs and kept in its result. The line shows `$0` when cost is zero or no usage is reported. (#76, #79)

- Command log: when a `bash()` command's output outgrows what the Kernel keeps in memory (the first 512 KiB and last 1.5 MiB), its output is written to `<state dir>/bash/<id>.log` under the session's state directory, which is deleted when the session shuts down. The dropped-middle marker in `.output()`, `.tail()`, and `BashResult.output` names the log, and so does the `[bash-done …]` notice. When the log fills to `commandLog.maxBytes` (default 32 MiB), further output rotates it to `.1`, replacing the previous file. The marker and notice then name both files as the latest output. (#67)

### Changed

- A cut Cell result keeps its start and its end instead of only its tail: about 20% of the output limits for the start and 80% for the end, around a `[… N lines elided, full output in <path>]` marker that replaces the trailing `[Output truncated …]` notice. Background output is cut on its own, with its heading always shown, so the Cell's traceback stays visible however much Background output follows it. Running Cells stream the same shape without a Spill file. (#65)

- `pi.ask` and `pi.classify` share one Model-call path for the budget, in-flight slots, usage, TUI summary, and Cell lifetime. (#78)

### Fixed

- The `ipython` description lists only available Model-call APIs and shows how to fan out within the shared Cell budget while retaining successful answers. A `pi.ask` reply cut off at the output limit raises `pi.ModelCallError` instead of returning partial text; usage still counts. (#82)

- The `pi.classify` guidance explains when to prefer typed answers and shows a complete call with a question-ID map and a matching answer lookup. (#83)

- Classifier questions that cannot be serialized as JSON raise `pi.ModelCallError` without sending a request or using the Cell's Model-call budget. (#79)

- Model-call render tests now cover both free and priced calls for single-call and multiple-call summaries, live and final. (#76)

- Model calls: untrusted project config cannot override `modelCalls` settings, including dotted keys. Startup warns when the session model lacks credentials. Direct requests keep budget-based reasoning within the configured output-token ceiling. (#75)

- Byte-limited Cell results keep their opening output, including a UTF-8-safe prefix of an oversized first line. When the output budget cannot be split, the traceback takes precedence over Background output. The terminal shows the Spill file path without reporting the model's elision count. (#65)

## [0.3.0] - 2026-11-21

### Added

- `parallelWorkPrompt` defaults to `true`. Set it to `false` to leave out the parallel-work rules and the Bridged-call concurrency hint; `backgroundNotices` remains independent.

### Changed

- The `<ipython>` prompt section is about 22% shorter (2319 instead of 2986 bytes by default), and its rules now say what to do rather than what to avoid:
  - Fan out commands, and Bridged calls in the `pi` section, only when they touch separate files, state, and ports.
  - Waiting rules: wait for a long command with `await h`, or keep the handle while independent work remains. The `[bash-done …]` rule is a top-level bullet whether or not `parallelWorkPrompt` is on.
  - The Kernel package list leaves out the packages already shown as pre-imported, and the install example checks `r.exit_code`.
  - Searching with `rg` through `bash()` is allowed, and Cells should print only what is needed.
  - Dropped sentences: "the user cannot redirect you while a Cell runs", "state assumptions", and the escaping hints (raw strings and `{{ }}`), which now live only in the `code` parameter description. (#61)
- With `backgroundNotices` on, the `[bash-done …]` rule says to end the turn rather than await a long command when nothing else can proceed, and that the notice may be batched with other commands or delayed. "Working in Cells" refers to a handle's `.tail()` instead of an undefined `h`.
- ADR 0007: each prompt rule lives in one layer (system prompt, tool description, runtime notice, or `help()`), stated as the behaviour to produce.
- The `[bash-done …]` notice tells the model to await the handle for its `BashResult`. The `ipython` tool description no longer repeats the system prompt's lines about persistent state and top-level `await`. (#61)

## [0.2.0] - 2026-11-21

### Added

- GitHub Actions creates a GitHub Release from the versioned changelog notes after npm publish succeeds.

### Changed

- Background-command notices are now on by default: `backgroundNotices` defaults to `true`. In TUI and RPC, a `bash()` command that outlives its Cell sends the model a `[bash-done …]` notice when it finishes, which starts a new turn if pi is idle, and the system prompt has the `[bash-done …]` rule. Print and JSON modes are unchanged, and the batching, 5-turn limit, and pause-on-abort guards stay as they were. To opt out, set `"backgroundNotices": false` in `~/.pi/agent/pi-ipython.json` or `.pi/pi-ipython.json`. (#59)
- A Python-state notice that a request already carried is no longer dropped when its Kernel dies; the State-loss notice that follows corrects it. pi saves a notice queued during a run only at the end of the turn, so later requests now keep it where the model first saw it instead of after that turn's messages. That preserves the request prefix for provider prompt caches (ADR 0006). A notice that no request carried is still dropped. (#60)
- The `<ipython>` prompt section always has rules for parallel work and waiting, whatever the `backgroundNotices` setting: start independent `bash()` commands together and then await them, wait by awaiting a handle instead of `sleep` or polling loops, and keep a long command's handle for a later Cell while independent work remains, since the user cannot redirect the model while a Cell runs. The `[bash-done …]` rule, still only with `backgroundNotices` on, follows them as a top-level bullet. The `pi` section of the `ipython` tool description shows how to run independent Bridged calls concurrently with `asyncio.gather`. (#58)

- The `ipython` tool's `code` parameter description tells the model to use raw Python strings (`r'...'`, or `rf'...'` when interpolating) for regexes and shell commands with literal backslashes, with examples.

### Fixed

- Python-state notices stay in their original position in later requests even when multiple messages share a timestamp. (#60)

## [0.1.1] - 2026-11-20

### Added

- GitHub Actions now runs type checks and the TypeScript and Python tests, then packs the npm tarball. Pushing a matching version tag publishes that tarball through npm Trusted Publishing.

## [0.1.0] - 2026-11-20

First public npm release. Install with `pi install npm:pi-ipython`.

### Changed

- pi-ipython now adds to pi's system prompt instead of replacing it (ADR 0005). Each run, it inserts an `<ipython>` section (the REPL's functions and rules) before `<docs>` and the skills list before `<cwd>` into the prompt pi and earlier extensions built, and returns that as the run's prompt. `SYSTEM.md`, `APPEND_SYSTEM.md`, pi's own sections, and other extensions' edits of `event.systemPrompt` are kept, whether those extensions run before or after pi-ipython. The `pi` API section moves to the `ipython` tool description, where it still follows the live callable set every turn. The prompt no longer includes the date. (#24)

### Added

- `systemPrompt.ipythonAfter` / `systemPrompt.ipythonBefore` config: choose where `<ipython>` goes in pi's prompt. It goes right after the first `ipythonAfter` section present, else before the first `ipythonBefore` section present (default `docs`, `addendum`, `project_context`, `skills`, `cwd`, the previous behavior), else at the end. With `"ipythonAfter": ["rules"]`, `<ipython>` comes before sections other extensions insert before `<docs>`. A later handler can still insert directly after `</rules>`. (#55)
- A default prelude of stdlib imports (`json`, `os`, `re`, `sys`, `time`, `math`, `shutil`, `itertools`, `functools`, `collections`, `textwrap`, `Path`, `datetime`, `timedelta`, `Counter`, `defaultdict`) runs in every Kernel, including after a Kernel replacement, so Cells can use them without importing. The system prompt lists the prelude, and the Python-state notice leaves its names out like other bootstrap names. (#44)
- `prelude` config: `prelude.defaults: false` drops the default imports, and `prelude.imports` adds import statements (global and project entries concatenate). Entries that are not a single absolute import statement are reported and skipped; an import that fails in the Kernel is reported as a warning and the rest still run. (#45)
- The prompt's prelude line names the stdlib defaults instead of repeating their import statements and says they exist only in the REPL, so files and scripts the model writes keep their own imports. Configured imports get their own sub-line, marked as installed for the project, so the model uses them instead of probing or installing alternatives. (#46)
- `prelude.prompt: false` leaves the prelude out of the system prompt while the Kernel still runs it. (#47)
- Kernel packages: the uv-managed Kernel venv comes with Unharnessed's 12 default packages (requests, httpx, pyyaml, tomli, python-dotenv, pandas, numpy, scipy, beautifulsoup4, lxml, pydantic, tyro). `python.defaultPackages: false` turns them off. `python.packages` adds uv requirement strings, with global and trusted project entries combined; entries that are empty or start with `-` are reported and skipped. Each package set gets its own venv (`kernel-venv-<version>-<hash>`, ADR 0004), so projects with different lists never rebuild or delete each other's. A failed install fails the Kernel start with uv's error and a hint naming `python.packages`. With the default packages, the prelude also imports `np`, `pd`, `requests`, `httpx` and `yaml`. The system prompt lists the installed packages and tells the model to install more with `import shlex, sys; await bash(f"uv pip install --python {shlex.quote(sys.executable)} package-name")`. uv's install dir is on the Kernel's `PATH`, and such installs last until the venv is rebuilt. With `python.source: "project"`, nothing is installed and a set `python.packages` is reported. Cleaning up old venvs is tracked in #53. (#48)
- `backgroundNotices: true` (TUI and RPC only) sends the model a Background-command notice, `[bash-done pid:N exit:M]` with the command, when a `bash()` handle that outlived its Cell finishes. Notices wait until pi is idle and then start a turn. They are batched until no other Background command runs, or for at most 2 minutes. A read of the handle before delivery withdraws its notice. After 5 consecutive turns started by notices, or a user abort of one, notices wait for the user's next message. Queued notices are dropped on shutdown and Kernel replacement. With the switch on, the system prompt tells the model to end its turn instead of sleeping on long commands. (#26)
- A running Cell streams its output live to the TUI: stdout, stderr and Background output appear as they arrive, collapsed to their tail, with a `Running… 12.3s` line. Partial updates are throttled to one every 100 ms like pi's bash tool, cut to the output limits, write no Spill file, and stop when the Cell's result is returned. The model never sees them, and the final result is unchanged. RPC clients get the tail as text, with a `[Output truncated (… so far): …]` notice when cut. (#23)

### Fixed

- Prompt placement review fixes: both placement settings can use the generated `<skills>` section as an anchor. Inserting after an anchor preserves existing blank lines. An invalid effective placement setting reports the file and key and restores both placement defaults. (#55)

- System prompt review fixes: the frozen prompt no longer advertises hidden tools if another extension activates them before the run. Fenced examples in `SYSTEM.md` and `APPEND_SYSTEM.md` no longer interfere with prompt section insertion. The `ipython` description and `pi.tools()` now omit registered tools the Kernel cannot call. (#24)

- Kernel package review fixes: ignore untrusted project requirements, list only verified package names in the prompt, and redact URLs from install errors. Reject incompatible runtime dependencies before marking a venv ready. Use the full package-set hash and keep the Python version in overridden paths. The install example works without the default prelude and with interpreter paths containing spaces. Project mode warns even when `python.packages` is empty. (#48)

- Background-command notices no longer start turns for commands that finish inside their own Cell. Notices can resume after manual compaction, respect the two-minute batch deadline even if the Kernel's command list is slow, and stay withdrawable until delivery. Shutdown and Kernel replacement discard pending notices. A user message only takes queued notices when delivery is paused, and the pause is announced as soon as the fifth consecutive notice-started turn settles. Malformed notices with out-of-range PIDs or non-finite timeouts are rejected. (#26)

- Live Cell output review fixes: `Running…` starts when the Cell is sent to the Kernel, not during startup or a busy-Kernel prompt. Expanding the live row shows each bounded stream tail and the Background output label. The RPC tail respects the byte limit even when that label only fits in the truncation notice. Final results and Spill files are unchanged. (#23)

- Cell output no longer grows pi's memory or session file without bound. Each stream (stdout, stderr, Background output) keeps a bounded tail and begins spooling as soon as either configured output limit is crossed. The Spill file preserves the original text, including Unicode across frames, and `details` stores only the tails. Intermediate spools are removed after assembly or on Kernel loss. A failed spool write keeps the Cell running and reports why full output could not be saved. One resize worker keeps the last eight images in arrival order, including Background displays; drop notices remain visible outside the truncated text. (#19)
- A Background command (a `bash()` handle that outlives its Cell) that finishes no longer adds a misleading `Background bash completion follow-up … was not accepted` warning to the next Cell's background output. The host now acknowledges the runtime's `bash.completed` and `bash.consumed` requests whether or not a Cell is running, without notifying the model; other host requests from finished Cells are still rejected. Real-session regressions cover completion between Cells and during another Cell. (#49)

- State-loss notice review fixes: collapsed Cell-loss diagnostics now show a bounded stderr preview while keeping the exit cause visible and preserving the full expanded/model result. `/tree` Keep and dismissed choices now send hidden branch notices, matching the other lifecycle notices. Real-session regressions cover large-stderr crashes and hidden Keep/dismiss notices. (#42)

- State-loss notices no longer imply a Kernel existed or that external effects were undone. Lifecycle notices are hidden from the UI but still reach the model; `/tree` restart gives a short confirmation, and Cell loss results are concise and expandable. Branch summaries and compaction entries trigger conservative warnings on session start; a clean `/new` remains quiet. (#42)

- A clean `/new` session no longer sends a State-loss notice when its branch has no earlier Cells or summaries. Sessions with earlier Cells or summaries and explicit resume/fork sessions still receive a hidden notice. (#41, #42)

- Pi tool bridge review fixes: successful structured `null` results remain Python `None` instead of falling back to text, and failed calls attach only dicts to `pi.ToolError.result` (other JSON values become `None`). A real-session regression covers null, boolean, number, string, array, and object results. (#37)
- Prompt discovery tests now execute a Cell through the real Kernel before accepting the describe-before-use guidance. The v3 PRD also cross-references the existing MCP resource behavior. (#36, #38, #40)

- Pi tool search ranks a full tool-name match above namespace-suffix matches, even when a namespaced tool has a higher BM25 score. Searching `echo` with `limit=1` now returns `echo` rather than `mcp__docs__echo`; a real-session regression covers this collision. (#35)

- Richer tool discovery's no-callable-tools prompt regression test now checks exact equality against the pre-#33 baseline, substituting only the date and temporary working directory. (#33)

- The system prompt includes the `pi` discovery and call instructions only when a Pi tool is callable. The condition uses the bridge's filtered tool set and is refreshed before every model request, including after late MCP registration or tools becoming hidden. The `pi` module and Cell-level MCP readiness remain unchanged; pending servers with no registered callable tools do not add prompt instructions.

- MCP tools registered by `builtin:mcp` are discoverable and callable from Cells instead of being excluded with pi's built-in file/shell tools. Cells declare that they reach Pi tools so MCP connections finish registration before Python discovery runs. Hidden tools stay unavailable and Bridged calls keep pi's permission hooks.

- Pi tools registered during a Cell are activated before discovery or Bridged calls, including initially inactive `direct` tools. They can be called immediately while their declarations stay hidden from the model. (#31)

- Bridged calls reject background tasks whose originating Cell has finished, and calls without a Cell context, with `pi.ToolError` before dispatch. They cannot borrow a later Cell's tool context or signal; concurrent calls from a live Cell remain supported. (#30)

- Python-state notices are capped at 50 eligible names and 2,000 UTF-16 code units, report omissions and filtering, escape unusual names, and distinguish a failed listing from an empty one. Listing avoids invoking user-defined string-subclass methods; the Kernel still sends the full `list_names` response to the host. Runtime rebuilds refresh uv's cached local wheel so changed sources are installed. (#21)

- Cell rendering clips expansion hints on narrow terminals, applies configured output limits before colouring, keeps large exception messages compact, and preserves warnings when saving full output fails. (#12)

- Compaction namespace listings preserve buffered background text and images for the next Cell. Python-state notices reach the immediate continuation or overflow retry without extra model turns or duplicate notices. Real-session tests cover mid-run threshold/overflow delivery and failed, timed-out, and busy-Kernel listings. (#10)

- Killing a busy Kernel reports the loss of Python state even if replacement startup or execution fails. Interrupt tests use a deterministic interrupt-ignoring Cell and distinguish POSIX synchronous interrupts from cross-platform async interrupts. (#9)

- Branch switches in RPC mode keep the Kernel and notify the model without requesting a selection, even with a dialog-capable RPC UI. (#8)

- Lifecycle cleanup preserves live hosts with unknown identities, never kills historical process groups without ownership proof, and retains journals after unresolved cleanup. Windows Kernels contain ordinary subprocesses in a kill-on-close job. Explicit resume/fork sessions receive a State-loss notice even without earlier Cells; a clean `/new` does not. (#41, #42) After a POSIX host crash, groups whose leaders have already died are deliberately skipped because their ownership cannot be established safely. (#7)

- Cell output spills are owner-only and preserve the Cell result if saving fails. Background text is preserved in full (including literal truncation markers), keeps its attribution after tail truncation, and background image displays are delivered with the next result. (#5)

- Config reports inherited property names as unknown keys instead of failing to load, and rejects Python versions below the runtime's minimum (3.11) so defaults apply.

- Kernel pipe errors fail the Cell instead of crashing pi; a later Cell can start a fresh Kernel.
- Bootstrap locks are published with their owner atomically, reclaim stale locks with identity checks, and recover abandoned ownerless directory locks.

### Added

- The system prompt's `pi` section tells the model to call `await pi.describe(name)` before first using a tool, to read its schema, guidelines, and returns. The listing format and its 3000-token budget are unchanged; without callable Pi tools the prompt is unchanged. (#40)
- `pi.search(query, limit=8, namespace=None)`: with `namespace` (a name or alias, matched as `pi.describe_namespace`), only that namespace's callable tools are ranked with BM25, then `limit` applies. A namespace with no callable tools raises `pi.ToolError`; a non-str or empty `namespace` raises `TypeError`. Without `namespace`, results are unchanged. The prompt's `pi.search` line shows the parameter; without callable Pi tools the prompt is unchanged. (#39)
- MCP resources from Cells, with no API change: pi's `list_mcp_resources`, `list_mcp_resource_templates`, and `read_mcp_resource` (from `builtin:mcp`) are callable with `pi.tool` and return their JSON payloads as dicts. They take the widest exposure of the non-`hidden` servers with resources, so by default they are not listed but `pi.tools()` and `pi.search` find them, and they never reach `hidden` servers. A real-session test with a local stdio MCP server covers listing and reading by URI, a `hidden` server, and their absence when only a `hidden` server has resources; the README documents it. (#38)
- `pi.ToolError.result`: a failed Bridged call to a tool that declares `outputSchema` carries its error result's `structuredContent` (a dict), for example an MCP tool's whole `CallToolResult` with `isError`. It is `None` for tools without an output schema, hook-blocked calls, invalid arguments, unknown tools, and calls after the Cell finished. The message stays the tool's error text. (#37)
- Pi tool search: `await pi.search(query, limit=8)` ranks every callable Pi tool, listed or not, with BM25 over the name, description, parameter schema, and namespace (ported from pi's tool search, which its package root does not export) and returns entries shaped like `pi.tools()`, best match first. A query that is exactly a tool's name ranks it first. An empty or non-str query raises `TypeError`; a non-positive `limit` raises `ValueError`. The system prompt mentions it only inside the `pi` section, so without callable Pi tools the prompt is unchanged. New config key `piTools.search` (default `true`); `false` makes calls raise `pi.ToolError` and leaves it out of the prompt. (#35)
- Listed Pi tools: the `ipython` description (set in `prepareLoadout`) lists callable Pi tools with `direct` or `codemode` exposure, by name and first description line, grouped by namespace (namespace-less tools first, then namespaces by name with their description). Entries share a fixed budget of 3000 estimated tokens round-robin across namespaces, as codemode's catalog does; a namespace that does not fit is marked `(some tools not listed)` or `(tools not listed)`. `deferred` tools, including MCP tools with the default exposure, are never listed, so connecting MCP servers leave the description unchanged. With no listed tool, or with the new config key `piTools.list: false` (default `true`), the description is exactly as before. (#34)
- Richer Pi tool discovery: `await pi.describe(name)` also returns the tool's prompt `guidelines` (a list of str), which never reach the model otherwise, and `returns` (its output schema, or `"str"`). `await pi.describe_namespace(name)` returns a callable tool's namespace as `{name, description, instructions}`, for example an MCP server's instructions, and raises `pi.ToolError` for unknown names. The system prompt's `pi` section mentions it. (#33)
- Bridged call lifetime is covered by tests through a real session: aborting a Cell aborts its in-flight Pi tool, which sees its signal, and Python state is kept. A background `pi.tool` call made after its Cell returned raises `pi.ToolError` without running the tool. Concurrent calls in one Cell each get their own result, and `confirmEachCell` asks once per Cell, never per Bridged call. The README safety section explains that Bridged calls go through pi's hooks and permission checks while direct Python stays unsandboxed. (#32)
- Pi tool discovery: `await pi.tools()` lists the callable Pi tools live (`name`, first description line, `namespace`), and `await pi.describe(name)` returns a tool's full description and parameter JSON schema, raising `pi.ToolError` for names outside the callable set. The system prompt explains `pi` and how to discover tools without listing any. (#31)
- Bridged calls: a Cell can run `await pi.tool(name, args)` to call a Pi tool through pi's `ctx.executeTool`, so argument validation, `tool_call`/`tool_result` hooks, and permission checks apply. Callable: every registered tool except `ipython`, `hidden` and `model-only` tools, tools that reach other tools (`codemode`, `tool_search`), and pi's built-ins; bridged `direct` tools are activated with hidden declarations, so the model still sees only `ipython`. Tools with an `outputSchema` return their `structuredContent` (a dict), others their text (images become `[N image(s) omitted]`); every failure raises `pi.ToolError` (a `RuntimeError`). `pi` is a repo-owned module (`src/bridge/pi.py`) bound in every new Kernel and left out of the Python-state notice. (#30)
- TUI renderer for Cells: the call shows the Cell's code highlighted as Python (first 10 lines until expanded). The result shows the last 5 lines of output until expanded, then the exception name (bold) and message in the error colour; the traceback appears only when expanded. Stderr is shown in the warning colour, background output is dimmed, a Kernel restart, an aborted Cell, and a truncated-output path get a warning line, and images the terminal does not draw get a placeholder. Cells that never ran (refused, busy Kernel) show the reason as an error. (#12)
- `confirmEachCell`: when on, the user sees each Cell's code and approves it before it runs. A rejected Cell does not run (no Kernel is started for it) and the model gets a "Cell rejected by user" error result. Without a UI, every Cell is refused with an error saying confirmation is on but there is no UI. Off by default. `README.md` documents installing and enabling the package, the config keys, and the safety model: the Kernel runs with the user's permissions, is not a sandbox, bypasses pi's tool-call guards, and should run in a container for untrusted work. (#11)
- Python-state notice: after every compaction (manual, threshold, or overflow) while a Kernel is running, the model gets a hidden `[python-state]` message (custom type `ipython_state`) listing the live user-defined names from the Kernel (`list_names`), following Unharnessed's wording. No notice is sent when no Kernel is running. If listing fails, times out after 5s, or the Kernel is still busy with an interrupted Cell, the notice is sent without the names. When idle, the notice is appended right after the compaction, so back-to-back `/compact` runs each add a fresh one. During a run, it is included in the next model request and persisted at the end of the current turn. (#10)
- Interrupt and busy Kernel: aborting a Cell (Esc) interrupts it with `KeyboardInterrupt` and keeps Python state. If the Cell ignores the interrupt, its tool call returns after 1s anyway. The next Cell keeps re-sending interrupts for up to 5s. If the Kernel is still busy after that, the TUI asks whether to wait (keeping state) or kill the Kernel. After a kill, the pending Cell does not run; its error carries the State-loss notice, and the model can resubmit after accounting for lost state (ADR 0003). Without a TUI, or when the choice is dismissed, the model gets a "Kernel busy" error. (#9)
- Branch switch: after a `/tree` navigation with a running Kernel, the user picks "Keep Kernel" or "Restart Kernel". Restart kills the Kernel (the next Cell starts a fresh one) and the model gets the state-lost notice; Keep (also the default when the choice is dismissed or there is no UI) leaves Python state intact and the model is told it may not match the branch. (#8)
- Session lifecycle: `session_start` warms the uv venv in the background (the Kernel still starts on the first Cell). Every `session_shutdown` kills the Kernel and its process group, including subprocesses started by Cells. Kernels are journaled per pi host under `<agentDir>/pi-ipython/journal/`, and Kernels (plus their `bash()` children) left by a crashed host are reaped the next time the extension starts. When a session starts with earlier `ipython` Cells on its branch (resume, fork, reload, `--continue`), the model gets a notice that Python state is gone with its next turn. (#7)
- Forced system prompt: pi's prompt is replaced by an Unharnessed-style REPL prompt (one `ipython` tool, `bash()` handles, no `%magic`/`!cmd`), followed by pi's context files, the skills list with `SKILL.md` paths to read from Python, the current date, and the cwd. (#6)
- Cell output shaping: the result text is truncated to its tail at `output.maxLines` / `output.maxBytes` (pi's 2000 lines / 50KB by default), with the full text spilled to a temp file whose path is in the result. `display` payloads with image MIME types (png, jpeg, gif, webp) become image blocks. stdout/stderr with no owning Cell (threads, subprocesses, tasks of finished Cells) is buffered and appended to the next Cell's result under `[background output]`. (#5)
- Config: `<agentDir>/pi-ipython.json` (global) merged with `.pi/pi-ipython.json` (project), project values winning per key. Keys: `confirmEachCell`, `python.source` (`uv` | `project`), `python.version`, `output.maxBytes`, `output.maxLines`. Invalid files, values, and unknown keys are reported with the file and key and skipped, so defaults apply. `python.source: "project"` runs the Kernel with `<cwd>/.venv`'s Python and the vendored runtime on `PYTHONPATH`. (#4)
- `ipython` tool, the only active tool while the extension is loaded. Each call runs one Cell in a persistent Kernel (`python -m rlm.repl`, REPL protocol v3) started lazily in the session cwd; the result carries stdout, labelled stderr, the trailing expression's repr, errors with tracebacks, and the duration. (#3)
- Kernel bootstrap: a uv-managed venv (Python 3.13) built from the vendored runtime's lockfile on first use, rebuilt when the runtime changes, guarded by a directory lock. Location: `<agentDir>/pi-ipython/kernel-venv-<version>`, overridable with `PI_IPYTHON_VENV_DIR`. (#3)
- Kernel client ported from Unharnessed's pre-Rust host: spawn, `ready` handshake, JSONL framing with frame validation, routing by Cell id, interrupt on abort, shutdown. (#3)
- Pi package skeleton: `package.json` manifest with an empty extension entry (`src/index.ts`). (#2)
- Vendored Kernel runtime (`rlm`) from Unharnessed `fe2cf281` under `runtime/`, with its pytest suite run under uv (Python 3.13). (#2)
- Integration test harness (`test/harness.ts`): a real pi SDK session with pi-ipython loaded through extension factories and a faux model. (#2)
- `npm test` runs vitest and the runtime's pytest suite together. (#2)
- `LICENSE` and `NOTICE` crediting Unharnessed, Prime Intellect, and Mario Zechner. (#2)
