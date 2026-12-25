# pi-ipython

A [pi](https://pi.dev) extension that gives the model one tool, `ipython`, backed by a persistent Python Kernel. It is modelled on Unharnessed.

Each `ipython` call sends a Cell of Python code to the Kernel. The Kernel runs for the whole session, like a Jupyter notebook. Variables, functions, and imports from one Cell stay defined in later Cells, also after pi compacts the conversation. The model reads files, runs shell commands, and calls other pi tools from Python.

```python
# Cell 1
data = json.loads(Path("package.json").read_text())

# Cell 2: `data` is still defined
print(data["version"])
```

## The Kernel is not a sandbox

Read this section before you install the extension.

- A Cell runs as your user account. It can read, change, and delete your files. It can also start programs and use the network.
- pi's permission checks see the `ipython` call. They don't see the file writes or shell commands inside the Cell.
- A Bridged call, `await harness.tools.<name>(...)`, is the exception. pi runs validation, hooks, and permission checks on it like on any tool call.
- The Kernel gets pi's environment variables, including API keys and tokens. If a Cell prints `os.environ`, the values go into the model's context.
- `/tree` moves the conversation but never restores files. Use git to undo file changes. Give each concurrent session its own worktree.

To approve each Cell before it runs, set `"confirmEachCell": true`. One approval covers the Cell and its Bridged calls. Print mode has no UI to ask you, so pi refuses every Cell there.

For unfamiliar repositories, untrusted prompts, or untrusted data, run pi in a container. See `docs/containerization.md` in pi.

## Install

You need pi 1.11.0 or later and [uv](https://docs.astral.sh/uv/) on your `PATH`. uv downloads Python for you.

```bash
pi install npm:pi-ipython     # all sessions
pi install -l npm:pi-ipython  # this project only
pi -e npm:pi-ipython          # one run, without changing settings
```

To install from GitHub, use `git:github.com/hiennguyen9874/pi-ipython` as the source.

To disable the extension, use `pi config`. For one project, use `pi config --local`. To uninstall, run `pi remove npm:pi-ipython`.

## What changes in pi

- `ipython` is the only tool the model calls directly. Other tools work from Python. See [Call pi tools from Python](#call-pi-tools-from-python).
- pi keeps its system prompt. pi-ipython adds an `<ipython>` section that explains the REPL, and a `<skills>` section when you have skills.
- The Kernel starts on the first Cell. It stops when you quit, reload, or switch sessions.
- When pi compacts while a Kernel is running, pi-ipython asks pi's summarizer to say what your Python variables and helpers hold, so summaries are somewhat longer. pi still writes the summary, and `/compact <instructions>` works as usual.
- The model edits files with `edit(path, old, new)`, a Kernel function that replaces `old` only if it occurs exactly once and returns a diff with line numbers (capped at 3,000 characters). Set `editHelper: false` to turn it off.
- Every Kernel pre-imports `json`, `os`, `re`, `sys`, `time`, `math`, `shutil`, `itertools`, `functools`, `collections`, `textwrap`, `Path`, `datetime`, `timedelta`, `Counter`, and `defaultdict`. With the default packages, it also binds `np`, `pd`, `requests`, `httpx`, and `yaml`; those packages load on first use. Use the `prelude` settings to turn these imports off or add imports that run at Kernel start.

- Every Kernel also binds `harness`, `bash`, `emit`, `edit` (unless `editHelper` is off), and `outline` (with its package). If a Cell assigns another value to `harness` or deletes it, pi-ipython binds it again after the Cell. The others keep the Cell's value and stay available as `harness.bash`, `harness.edit`, and so on. The Cell's result tells the model either way.

## Kernel packages

The Kernel environment includes requests, httpx, pyyaml, tomli, python-dotenv, pandas, numpy, scipy, beautifulsoup4, lxml, pydantic, tyro, pillow, and matplotlib.

- To add packages, list uv requirement strings in `python.packages`, such as `"polars"` or `"rich>=13"`.
- To drop the defaults, set `python.defaultPackages: false`.
- Packages that the model installs during a session are lost when the environment is rebuilt. To keep a package, add it to `python.packages`.
- Each package set gets its own environment under `~/.pi/agent/pi-ipython/`. To change the location, set `PI_IPYTHON_VENV_DIR`. pi-ipython doesn't delete old environments yet.
- With `python.source: "project"`, the Kernel uses `<cwd>/.venv`, and pi-ipython installs nothing.

### Outline (experimental)

To give the model `outline(path)`, add `tree-sitter-language-pack` to `python.packages`. `outline` returns a source file's imports, classes, and functions with signatures and line ranges, so the model reads only the lines it needs. Parsers download on first use (up to 30 seconds) and are cached under `~/.cache/tree-sitter-language-pack/` by default. [#63](https://github.com/hiennguyen9874/pi-ipython/issues/63) tracks whether it ships on by default.

To avoid a download during `outline()`, run this once in a Kernel Cell while online. List only the languages you need; future Cells and Kernels using the same cache can reuse them.

```python
from tree_sitter_language_pack import get_language

for language in ("c", "python"):
    get_language(language)
```

### Fix `No module named 'hatchling'`

uv can read `[tool.uv]` settings from the enclosing project. This happens most often when pi-ipython is installed under `.pi/git/`. A global `no-build-isolation = true` stops uv from installing `hatchling`, which the runtime needs to build. Replace that setting with a package-specific one, such as `no-build-isolation-package = ["flash-attn"]`.

To confirm the cause, restart pi without uv config files:

```bash
env -u UV_NO_BUILD_ISOLATION UV_NO_CONFIG=1 pi
```

## Call pi tools from Python

Tools from other extensions, including MCP servers, are callable through the `harness` object:

```python
await harness.tools()                              # list callable tools
await harness.search("screenshot", limit=8)        # find tools by keyword
await harness.describe("tool_name")                # parameters and docs for one tool
await harness.describe_namespace("mcp__docs")      # docs for a namespace, such as an MCP server
await harness.tools.tool_name(arg="value")         # call a tool
await harness.tools.docs.lookup(slug="intro")      # call an MCP server's tool, here mcp__docs__lookup
await harness.tools["my-tool"]({"my-arg": 1})      # names that are not Python identifiers
print(await harness.api("tool_name", "mcp__docs", {"query": "screenshot"}))  # Call contracts as Python stubs
```

- Pass arguments as keywords, or as one dict with all of them. Leave out optional parameters you don't set.
- A tool's full name always works. A tool in a namespace also works through the namespace's name or alias. Case and punctuation don't matter when only one tool fits. If several fit, the call fails and lists them.
- A call returns a dict when the tool declares an output schema, as every MCP tool does. Other tools return text.
- A failed call raises `harness.ToolError`. For a tool with an output schema, `e.result` holds the structured error result.
- The `ipython` description lists `direct` and `codemode` tools, up to about 3000 tokens. `harness.tools()` and `harness.search()` also find `deferred` tools. Nothing can call `hidden` tools.
- With `harnessTools.compact` on, the description instead names tools without a namespace and gives one line per namespace, `deferred` ones included. It says the list may be incomplete and points at `harness.tools()` (filtered by `namespace`) to list a namespace's tools, and at `harness.search(query, namespace=...)` for matches when search is on.
- `harness.api(*items)` answers several lookups in one call with printable text. A tool name gives the tool's whole Call contract as a Python stub: `async def harness.tools.<name>(param: type, opt: type = ...) -> returns`, with the path to call, and a docstring with its description, parameter notes, guidelines, and return notes. A namespace name gives its tools' stubs, first sentences only past about 6000 characters, then only their names. `{"query": ..., "namespace": ...}` searches. A search inside a namespace small enough to show whole shows it whole, saying so, unless the search gives a `limit`. With no items it lists every callable tool by name, or, when the names do not fit, every namespace with its tool count. Names may be loosely spelled (`docs.lookup`). An answer is cut at 20000 characters: a leading line says so and points at `harness.tools()`, and the text ends with `…`.
- With `harnessTools.api` on, the description teaches `harness.api` instead of `harness.tools`, `harness.search`, `harness.describe` and `harness.describe_namespace`, and the tool listing (full or compact) points at `harness.api`. The other calls keep working.

### MCP

Load pi's built-in MCP extension next to pi-ipython. With `--no-extensions`, load both explicitly:

```bash
pi --no-extensions -e npm:pi-ipython -e builtin:mcp
```

- To read MCP resources, call `harness.tools.list_mcp_resources()` and `harness.tools.read_mcp_resource(server=..., uri=...)`.
- For connection problems, run `pi mcp list`.
- pi reads a project's `.pi/mcp.json` only in trusted projects.

## Model calls

To let Cells call a model outside the conversation, set `modelCalls.enabled: true`. Model calls spend your credentials, and pi adds their usage to the session totals.

- `await harness.ask(prompt, system=None, images=None)` returns text from `modelCalls.model`, or from the session model if that key is unset.
- `await harness.classify(state, questions)` returns bool, choice, or score answers from `modelCalls.classifier`.

Each Cell can make `modelCalls.maxPerCell` calls, with at most 8 in flight. `images` accepts paths, bytes, and Pillow images in PNG, JPEG, WebP, or GIF format. The model must support images.

Known provider issues:

- OpenRouter drops images without an error.
- GPT-6 Luna needs an API key. ChatGPT `/login` doesn't work.

## Context management

Context management is off by default. To help the model keep its context small, set `contextManagement.enabled: true`. The model gets these features:

- A Context-pressure notice when pi's token estimate passes `contextManagement.noticeThreshold`.
- `await harness.context.usage()`, which returns the token estimate, the context window, the compaction trigger, and the notice threshold.
- A Cell tag, such as `<cell id="c12"/>`, at the start of each result.
- `await harness.context.collapse(start_tag, end_tag, summary)`, which replaces finished turns with the model's summary in later requests. pi's session history keeps the originals, and Python state doesn't change. Each Collapse costs one provider cache miss, so it must save at least 4,000 tokens, or 5% of pi's context estimate when that is more; the receipt reports the approximate saving. The notice also names up to three spans worth collapsing (tags and estimated savings, largest first), so the model need not search its context or turn on `list`. The notice tells the model what a good summary keeps: exact paths, errors and values, decisions with reasons, one-line dead ends, Python state by name rather than value, and a closing `Open:` line.
- `await harness.context.original(tag)`, which returns a Cell's original code and result.
- A notice after each compaction that names the Cell tags it summarized.

**Retrying after a provider error:** a Collapse belongs to the session branch it was committed on, and pi commits it after the Cell's result. If a request fails right after a Collapse (a 429, for example), send "Continue" where you are; don't go back with `/tree` first. Selecting the result of the Cell that called `collapse()` starts a branch from before the commit: the call is still visible, but the full turns return to the context. pi's default tree view hides the commit entries. If you need `/tree`, select the failed reply after the Collapse. If you have already branched, ask the model to collapse the span again.

The model reads the full rules with `help(harness.context)`. [ADR 0009](docs/adr/0009-model-may-collapse-its-own-context.md) explains the design.

## Output and background commands

- When a Cell prints more than `output.maxBytes` or `output.maxLines`, the result keeps the start and the end. The full output goes to a Spill file. A smaller limit, such as `16384` bytes, means the model re-reads less on later turns but may need extra Cells to read the Spill file.
- A `bash()` command that still runs after its Cell ends is a Background command. When it finishes, the model gets a `<bash-done …>` notice, which can start a new turn. After 5 such turns in a row, notices wait for your next message.
- `/kernel` lists what the Kernel is running, also during a Cell: `bash()` commands, asyncio tasks, and threads, grouped into the current Cell and Background work, plus the last 10 finished Background commands. The list refreshes every second.
  - Press Enter to show a command's latest output, `k` twice to kill a command, or `c` twice to cancel a task. A task can ignore a cancel. Python can't stop a thread safely, so threads are view only.
  - The model learns that you stopped something with its next request; this never starts a turn. If the current Cell awaits the command you kill, the Cell gets the result and continues. Looking at the list tells the model nothing.
  - In RPC mode, `/kernel` returns the list as text. Print and JSON modes don't support it.
- The footer counts Background work, such as `2 bash · 1 task · 1 thread`.
- When a `bash()` command prints more than 2 MiB, the full output goes to a Command log of up to `commandLog.maxBytes`. pi-ipython deletes Command logs when the session ends.

## Upgrade from 0.7

0.8.0 renames the `pi` object in the Kernel to `harness`, and the `piTools` config key to `harnessTools`. There is no alias. Update skills, prompts, and config files that use the old names: `pi.*` raises `NameError`, and pi-ipython ignores `piTools` with an unknown-key warning.

Tools are now called by path. `pi.tool(name, args)` has no `harness.tool` counterpart:

| 0.7 | 0.8 |
| --- | --- |
| `await pi.tool("echo", {"text": "hi"})` | `await harness.tools.echo(text="hi")` |
| `await pi.tool("mcp__docs__lookup", {"slug": "intro"})` | `await harness.tools.docs.lookup(slug="intro")` or `await harness.tools.mcp__docs__lookup(slug="intro")` |
| `await pi.tool(name, args)` | `await harness.tools[name](args)` |

`harness.tools()` still lists the tools.

## Configuration

pi-ipython reads its config from these sources, in order. Later sources override earlier ones key by key:

1. The `"pi-ipython"` section of `~/.pi/agent/settings.json`
2. `~/.pi/agent/pi-ipython.json`
3. The `"pi-ipython"` section of `.pi/settings.json`
4. `.pi/pi-ipython.json`

For example, `.pi/settings.json` can hold pi's settings and pi-ipython's together:

```jsonc
{
	"theme": "dark",
	"pi-ipython": { "confirmEachCell": true, "output": { "maxLines": 500 } }
}
```

Exceptions to the override rule:

- `prelude.imports` and `python.packages` combine the lists from all sources.
- In a project that pi doesn't trust, pi-ipython ignores the project's `python.packages` and `modelCalls.*` keys, from either project file.

pi-ipython warns about invalid values and unknown keys, and skips them.

Defaults:

```json
{
	"confirmEachCell": false,
	"backgroundNotices": true,
	"parallelWorkPrompt": true,
	"editHelper": true,
	"parallelToolCalls": true,
	"python": { "source": "uv", "version": "3.13", "defaultPackages": true, "packages": [] },
	"output": { "maxBytes": 51200, "maxLines": 2000 },
	"commandLog": { "maxBytes": 33554432 },
	"harnessTools": { "list": true, "search": true, "compact": false, "api": false },
	"prelude": { "defaults": true, "imports": [], "prompt": true },
	"systemPrompt": {
		"ipythonAfter": [],
		"ipythonBefore": ["docs", "addendum", "project_context", "skills", "cwd"]
	},
	"modelCalls": { "enabled": false, "maxPerCell": 100, "maxOutputTokens": 4096, "thinking": "off" },
	"contextManagement": { "enabled": false, "noticeThreshold": 0.75, "collapse": true, "list": false, "meter": "auto" }
}
```

| Key | Default | Effect |
|---|---|---|
| `confirmEachCell` | `false` | Asks you to approve each Cell before it runs. |
| `backgroundNotices` | `true` | Sends `<bash-done …>` notices. TUI and RPC modes only. |
| `parallelWorkPrompt` | `true` | Adds prompt guidance for parallel commands, doing other work while one runs, and concurrent Bridged calls. The rule for waiting on a command is always in the prompt. |
| `editHelper` | `true` | Binds `edit(path, old, new)` in the Kernel and tells the model to edit files with it. `edit` replaces `old` only if it occurs exactly once, otherwise raises and writes nothing, and returns a diff. Set to `false` to leave `edit` unbound and keep the prompt rule to replace text that occurs once after checking the count. |
| `parallelToolCalls` | `true` | Set to `false` to ask the model for at most one tool call per reply. Works with the Anthropic Messages and OpenAI APIs (including Codex and Azure); other APIs are left unchanged, and an OpenAI-compatible server may ignore or reject the field. |
| `python.source` | `"uv"` | `"uv"` uses a separate environment that uv manages. `"project"` uses `<cwd>/.venv` and doesn't need uv. |
| `python.version` | `"3.13"` | Python version for the uv environment. 3.11 or newer. |
| `python.defaultPackages` | `true` | Installs the default Kernel packages and pre-imports `np`, `pd`, `requests`, `httpx`, and `yaml`. uv only. |
| `python.packages` | `[]` | Extra Kernel packages, as uv requirement strings. uv only. |
| `output.maxBytes` | `51200` | Byte limit for a Cell result. |
| `output.maxLines` | `2000` | Line limit for a Cell result. |
| `commandLog.maxBytes` | `33554432` (32 MiB) | Size cap for each Command log file. Older output rotates to `<log>.1`. |
| `prelude.defaults` | `true` | Runs the ready-made imports. |
| `prelude.imports` | `[]` | Extra imports for every Kernel. Each entry is one absolute `import` or `from … import` statement, without `*`. One that would replace a Kernel builtin such as `bash` is reported, and the builtin stays bound. |
| `prelude.prompt` | `true` | Lists the pre-imported names in the system prompt. |
| `harnessTools.list` | `true` | Lists callable tools in the `ipython` description. |
| `harnessTools.search` | `true` | Turns on `harness.search()`. |
| `harnessTools.compact` | `false` | Experimental. Lists tools compactly: names of tools without a namespace, then one line per namespace (including namespaces of `deferred` tools such as MCP servers) with its tool count and summary, within about 1000 tokens. Needs `harnessTools.list`. |
| `harnessTools.api` | `false` | Experimental. The description teaches `harness.api()` for discovery and Call contracts instead of `harness.tools()`, `harness.search()`, `harness.describe()` and `harness.describe_namespace()`, which stay callable. Works with `harnessTools.compact`. |
| `systemPrompt.ipythonAfter` | `[]` | Section tags. `<ipython>` goes right after the first one present. Checked before `ipythonBefore`. |
| `systemPrompt.ipythonBefore` | `["docs", "addendum", "project_context", "skills", "cwd"]` | Section tags. `<ipython>` goes before the first one present, or at the end if none is present. |
| `modelCalls.enabled` | `false` | Turns on `harness.ask` and `harness.classify`. |
| `modelCalls.model` | unset | Model for `harness.ask`, as `provider/id`. Unset means the session model. |
| `modelCalls.classifier` | unset | Model for `harness.classify`, as `provider/id`. `harness.classify` fails while it is unset. |
| `modelCalls.maxPerCell` | `100` | Model calls allowed per Cell. |
| `modelCalls.maxOutputTokens` | `4096` | Output-token cap for `harness.ask`. |
| `modelCalls.thinking` | `"off"` | Thinking level for `harness.ask`: `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. |
| `contextManagement.enabled` | `false` | Turns on [context management](#context-management). |
| `contextManagement.noticeThreshold` | `0.75` | When the Context-pressure notice fires. A value between 0 and 1 is a fraction of pi's compaction trigger. An integer of 1 or more is a token count. |
| `contextManagement.collapse` | `true` | Turns on Cell tags, `harness.context.collapse()`, `harness.context.original()`, and the notice after compaction. |
| `contextManagement.list` | `false` | Turns on `harness.context.list()`, which lists the visible Cells and Collapsed spans. Needs `collapse`. |
| `contextManagement.meter` | `"auto"` | Adds a token-estimate line to `ipython` results. `"auto"` adds it once the estimate passes the notice threshold. `true` adds it to every result, and `false` never adds it. |

## License

MIT. Includes code from Unharnessed, Prime Intellect, and Mario Zechner. See `LICENSE` and `NOTICE`.
