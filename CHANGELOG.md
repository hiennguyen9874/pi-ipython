# Changelog

## [Unreleased]

### Added

- REPL mode tracer (`src/repl/index.ts`, not loaded by the package): the model sees no tools, and each response runs as a Cell through a hidden `ipython` call. Later requests show the response as written and its output in a `<python_output>` user message, with output unable to forge that wrapper. Loading it together with Tool mode fails at startup. (#89)
- REPL mode: Cells reach other Pi tools, `builtin:mcp` tools, and Model calls. The tool description is never sent, so the `pi` API, the Listed Pi tools, and the `pi.ask`/`pi.classify` guidance go in the `<ipython>` section, worked out at the start of each run: a tool registered mid-run is listed from the next run. (#90)
- REPL mode: `say(text)`, called without `await`, shows the user a Progress message at once as a Markdown entry that never enters the model's context, and prints the text into the Cell's output. The Kernel runtime gains `rlm.repl.host_notify()`, a synchronous one-way frame ordered with the Cell's stdout. (#91)
- REPL mode: `finish(answer)`, called without `await`, gives the Final answer to the latest user message. It is shown as an `ipython_final_answer` Markdown entry (`data.text`) that never enters the model's context, and printed into the Cell's output. The rest of the Cell does not run (`finally` blocks do), the Cell is not marked as failed, and the run ends unless steering or follow-up messages are queued. Keep pi’s `steeringMode` and `followUpMode` at `one-at-a-time` (the defaults) for a Final answer per queued message. A second `finish()` for the same user message raises. The Kernel runtime gains `rlm.repl.StopCell`, which ends a Cell as a normal end. (#92)
- REPL mode in scripted runs: `pi -p` prints exactly the last user message's Final answer plus a newline to stdout, and `--mode json` clients read it from the `ipython_final_answer` entry's `entry_appended` event. Without a Final answer for the last user message, pi exits 1 in both modes; only print mode leaves stdout empty. The README documents how to start REPL mode. (#93)
- REPL mode: a response that is empty (thinking only) or cut off by the output-token limit does not run. Its text is kept out of pi's output, the model gets it back with a notice, and the run continues. New config `repl.maxUnrunnableInARow` (default 3) stops the run with an error after that many such responses in a row, and `repl.maxCellsPerRun` (default 50) caps Cells per run in print and JSON modes. A run stopped by a limit exits 1 with empty stdout in print mode. (#94)
- Sessions resume across Tool mode and REPL mode. In REPL mode, earlier Tool mode `ipython` calls are shown under `[tool-mode-cell]` as fenced code followed by their output in `<python_output>` (images kept, wrapper tags neutralized), and a session with calls to other tools stops the run with a clear error instead of a provider rejection. In Tool mode, Cells recorded in REPL mode go out as ordinary `ipython` calls with only `code`. Progress message and Final answer entries never enter the context. (#95)
- REPL mode keeps Tool mode's Kernel lifecycle: confirmEachCell, abort, the State-loss notice, the Python-state notice after compaction, and branch notices. Background-command notices start a REPL turn while idle; a notice turn gets its own Final answer. The prompt only suggests yielding with `finish()` when a notice can resume the work; the last automatic notice tells the model that further notices need a user message. Tests check that the context already sent stays unchanged across REPL requests. (#96)

### Changed

- REPL mode prompt: the `<ipython>` section opens with the response format and what Cell output contains (Spill files, images, Background output), which the unsent tool description held. A `## Talking to the user` part explains `say()` and `finish()`, including that the user may see only their text and that `finish()`'s exception must propagate. The PRD and README describe REPL mode and its differences from Tool mode. (#97)
- Tool mode now uses a shared session core for Kernel lifecycle, notices, and compaction, so a second entrypoint can reuse them and get the `pi` API and Listed Pi tools at run start. (#88)

### Fixed

- Clarify that REPL Cells must call `finish()` outside any `try` that would catch its exception. In both modes, explain how to recover truncated output when no Spill file is available. Prompt tests verify that each rule appears once in its owning layer, and the README and PRD clarify Final answer limits for queued messages. (#97)
- Preserve Tool mode's prompt tool list when another extension queues a tool selection change during run startup. (#88)
- Keep each historical Tool mode Cell paired with its own output and images when call IDs are reused. Preserve ordinary Tool mode call arguments, and prevent idle cache warming from replaying rejected REPL history. (#95)
- Keep REPL mode requests tool-free and Cells callable when another extension forces the prompt or changes active tools between turns. Preserve user-authored prompt sections and tell the model to await command results it needs. (#89)
- Run Python inside indented Markdown fences correctly. Preserve signed assistant text blocks and their order when replaying Cells, and omit incomplete Cells from provider requests. (#89)
- Include REPL mode's `pi` guidance in an existing `<ipython>` section without replacing custom instructions. (#90)
- Keep `say()` echoes in Cell output when `sys.stdout` is redirected, and deliver Progress messages in order with both Python-level stdout and raw stdout writes. (#91)
- Bind `finish()` to the running Cell, keep its display and echo identical, and preserve the Final answer slot on Kernel replacement. If the Kernel dies while preparing the slot, report that the pending Cell did not run. (#92)
- Keep empty, whitespace-only, and length-stopped model responses off `pi -p` stdout, even with automatic compaction disabled. (#93)
- Stop all further model requests when a REPL limit is hit, including queued turns and automatic compaction retries. Keep the Cell budget across provider retries, reset the consecutive count only when a Cell reaches the Kernel, and preserve unrunnable response text with its retry notice through compaction. (#94)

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
