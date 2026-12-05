# pi-ipython

A [pi](https://pi.dev) extension that makes the model work through Python. It is modelled on Unharnessed.

With the extension on, the model has one tool: `ipython`. Each call sends a piece of Python code, called a **Cell**, to a Python process, called the **Kernel**. The Kernel keeps running for the whole session, so it works much like a Jupyter notebook:

- Variables, functions, and imports from one Cell are still defined in later Cells.
- They stay defined after pi compacts the conversation.
- The model reads files, runs commands, and calls other tools from Python.

```python
# Cell 1
data = json.loads(Path("package.json").read_text())

# Cell 2: `data` is still defined
print(data["version"])
```

## Safety: the Kernel is not a sandbox

Read this section before you install the extension.

Python code in a Cell runs as your user account. It can read, change, and delete your files. It can also start programs and use the network.

pi's permission checks see the `ipython` call. They don't see the file writes or shell commands inside the Cell.

The exception is a **Bridged call**: a Cell that calls another pi tool with `await pi.tool(...)`. pi handles a Bridged call like a normal tool call, so validation, hooks, and permission checks still apply. A Bridged call runs only while its Cell runs:

- Press Esc to stop the Cell and its Bridged calls.
- A background thread that calls `pi.tool` after its Cell finishes gets a `pi.ToolError`, and the tool doesn't run.

To approve each Cell before it runs, set `"confirmEachCell": true` in [Configuration](#configuration). With that setting:

- pi shows you the code before it runs. If you reject it, the Cell doesn't run and the model sees "rejected by user".
- One approval covers the whole Cell, including its Bridged calls.
- Print mode has no UI to ask you, so pi refuses every Cell there.

The Kernel and its `bash()` commands get pi's environment variables, including API keys and tokens. pi-ipython doesn't filter them, because tools like `gh` and `npm` need them. If a Cell prints `os.environ`, the values go into the model's context and into any Spill file.

Going back in the conversation, restarting the Kernel, and undoing file changes are three separate actions. `/tree` moves the conversation and asks whether to keep or restart the Kernel. It never restores files, and nothing re-runs the Cells of the branch you move to. To undo file changes, use git. To edit in two sessions at once, give each session its own worktree.

For untrusted work, run pi in a container. Untrusted work includes unfamiliar repositories, prompts or data you don't trust, and code you wouldn't run yourself. See `docs/containerization.md` in pi.

## Quick start

You need pi and [uv](https://docs.astral.sh/uv/) on your `PATH`. uv downloads Python for you (3.13 by default), so you don't need Python installed.

Install from npm with one of these commands:

```bash
# Install for all sessions
pi install npm:pi-ipython

# Install for this project only (writes .pi/settings.json)
pi install -l npm:pi-ipython

# Try it for one run without changing settings
pi -e npm:pi-ipython
```

To install from GitHub instead, run `pi install git:github.com/hiennguyen9874/pi-ipython`.

To go back to normal pi, disable the extension in `pi config`. For one project, use `pi config --local`. To uninstall, run `pi remove npm:pi-ipython`. If you installed from GitHub, pass the GitHub source to `pi remove` instead.

## What changes when the extension is on

- **Tools.** `ipython` is the only tool the model can call. Other tools still work, but only from Python. See [Call other pi tools from Python](#call-other-pi-tools-from-python).
- **System prompt.** pi keeps its system prompt. pi-ipython adds an `<ipython>` section and the skills list. See [System prompt](#system-prompt).
- **Kernel lifetime.** pi-ipython sets up the Python environment in the background when the session starts. The Kernel starts on the first Cell. It stops when you quit, reload, or switch sessions.
- **Ready-made imports.** Every Kernel runs these imports at startup, so Cells can use the names right away:
  - `json`, `os`, `re`, `sys`, `time`, `math`, `shutil`, `itertools`, `functools`, `collections`, and `textwrap`
  - `Path`, `datetime`, `timedelta`, `Counter`, and `defaultdict`
  - `np` (numpy), `pd` (pandas), `requests`, `httpx`, and `yaml`, with the default [Kernel packages](#kernel-packages) only

  These imports exist only in the REPL. Scripts that the model writes to disk still need their own imports. To turn the imports off or add your own, use the `prelude` settings.

## System prompt

pi-ipython adds to pi's system prompt instead of replacing it. At the start of each run, it inserts two sections into the prompt that pi built. A default setup ends up in this order:

```text
You are a coding assistant running inside pi, ...   (pi's opening text)
<tools>            only `ipython`
<rules>            pi's rules and guidelines, with no advice to use bash or read
<ipython>          added by pi-ipython
<docs>             pi's documentation pointers
<project_context>  AGENTS.md files
<skills>           added by pi-ipython, only when you have skills
<cwd>
```

### The `<ipython>` section

`<ipython>` tells the model how to use the REPL. It always covers `bash()` and the rules for working in Cells. Other parts depend on your settings:

| Part | Included when |
|---|---|
| Rules for parallel work and waiting, and the concurrent Bridged calls hint in the tool description | `parallelWorkPrompt` is not `false` |
| The ready-made imports | `prelude.prompt` is not `false` |
| The Kernel packages, minus the pre-imported ones, and the command to install more | `python.source` is `"uv"` |
| The rule to call `outline(path)` before reading a large source file | `python.source` is `"uv"` and `tree-sitter-language-pack` is in `python.packages` (see [Outline](#outline-experimental)) |
| The rule about `[bash-done …]` notices | TUI and RPC modes, and `backgroundNotices` is not `false` |

pi-ipython places `<ipython>` before `<docs>`. If the prompt has no `<docs>`, `<ipython>` goes before the first section present among `<addendum>`, `<project_context>`, `<skills>`, and `<cwd>`. If none of them is present, it goes at the end. To change the placement, set `systemPrompt.ipythonAfter` and `systemPrompt.ipythonBefore`.

Another extension can also insert text before `<docs>`. Load order then decides whether that text lands before or after `<ipython>`. pi loads local extensions before packages. To put `<ipython>` ahead of those extensions, set `"systemPrompt": { "ipythonAfter": ["rules"] }`. A later handler that inserts directly after `</rules>` can still put its text first. A prompt from `SYSTEM.md` or `--system-prompt` has no `<rules>`, so placement falls back to `ipythonBefore`.

### The `<skills>` section

`<skills>` lists your skills and tells the model to read each `SKILL.md` with Python. pi leaves the list out on its own because no file-reading tool is active. The section goes before `<cwd>`. pi-ipython skips it when you have no skills or pass `--no-skills`.

### The rest of the prompt

pi-ipython doesn't add a section that is already in the prompt. The rest of the prompt behaves as follows:

- pi's own sections stay. They don't name the tools that pi-ipython hides.
- `SYSTEM.md` and `--system-prompt` replace pi's opening text, `<tools>`, `<rules>`, and `<docs>`, as usual. pi-ipython still adds `<ipython>`.
- `APPEND_SYSTEM.md`, `--append-system-prompt`, `AGENTS.md` files, and the cwd stay.
- Other extensions that edit `event.systemPrompt` in `before_agent_start` keep their changes, whether they run before or after pi-ipython.
- pi-ipython returns the prompt as `systemPrompt`, so the prompt stays fixed for the whole run. Later edits to `systemPromptOptions.sections` or `promptGuidelines` don't change the forced text. A later handler can replace the prompt by returning one that doesn't use `event.systemPrompt`. It can also restore pi's structured prompt by clearing `forceSystemPrompt`.
- The `ipython` tool description, not the system prompt, documents the `pi` API for other tools. The description can change during a run. It includes the API only while the Kernel can call at least one other tool, which adds about 1 to 1.5 KB. pi doesn't shorten tool descriptions. Provider limits on description length are untested.
- The prompt has no date, and pi's default prompt has none either. If the model needs the date, add it with `APPEND_SYSTEM.md` or an extension.

## Kernel packages

The uv environment comes with these packages: requests, httpx, pyyaml, tomli, python-dotenv, pandas, numpy, scipy, beautifulsoup4, lxml, pydantic, tyro, and pillow. The system prompt lists pillow as `PIL (Pillow)`. Pillow is not pre-imported, so use `from PIL import Image`.

- **Add packages** with `python.packages`, as uv requirement strings such as `"polars"` or `"rich>=13"`. pi-ipython combines the global and project lists. It ignores package entries from untrusted projects. Use absolute paths for local packages.
- **Turn off the defaults** with `python.defaultPackages: false`.
- **Install during a session.** The model can run `import shlex, sys; await bash(f"uv pip install --python {shlex.quote(sys.executable)} package-name")`, with `package-name` replaced. pi-ipython doesn't record these installs. They are lost when the environment is rebuilt, for example after a pi-ipython upgrade. To keep a package, add it to `python.packages`.
- **Each package list gets its own environment** in `~/.pi/agent/pi-ipython/kernel-venv-<version>-<hash>`. The hash covers the full package set, and an empty set has no hash. Projects with different lists don't rebuild each other's environments. `PI_IPYTHON_VENV_DIR` replaces the path prefix but not the version or the hash. pi-ipython doesn't clean up old directories yet, including directories from the older, shorter-hash layout.
- **A failed install** stops the Kernel from starting. The error names `python.packages`.
- **With `python.source: "project"`**, pi-ipython installs nothing and ignores Kernel packages. It warns you if `python.packages` is set.

### Outline (experimental)

`outline(path)` returns a source file's structure as text: its line count, imports, constants, types, classes with their methods, and functions, with signatures and 1-based `[a-b]` line ranges (one range for the whole imports block). The model reads the outline first, then reads only the lines it needs. This is an experiment: it ships on by default only if it measurably saves tokens without lowering task success ([#63](https://github.com/hiennguyen9874/pi-ipython/issues/63)).

To try it, add the package to your config:

```json
{ "python": { "packages": ["tree-sitter-language-pack"] } }
```

- Every Kernel binds `outline` when `tree-sitter-language-pack` imports, including with `python.source: "project"` if the project venv has it. The system prompt mentions `outline` only in uv mode, and leaves the package out of its package list.
- It supports the languages the package detects from the file path. Each language's parser downloads on first use (up to 10 seconds) into `~/.cache/tree-sitter-language-pack/`. An unknown language, a failed download, or a file over 2 MB raises an error that tells the model to read the file instead. A directory or other non-regular file (such as a FIFO) raises an error too.
- A file with syntax errors still gets an outline of what parsed, with a note saying so.
- What appears depends on the parser: for example, Python module constants and Go types are not listed, and Markdown has no outline.

To pre-import every default package, not just the common ones, add this to your config:

```json
{
	"prelude": {
		"imports": [
			"import scipy, tomli, dotenv, lxml, pydantic, tyro",
			"from bs4 import BeautifulSoup",
			"from pydantic import BaseModel"
		]
	}
}
```

### Troubleshooting: `No module named 'hatchling'`

With `python.source: "uv"`, the Kernel uses its own virtual environment, not the `.venv` of your project. uv can still pick up settings from the enclosing project. This happens most often when pi-ipython is installed locally under `.pi/git/`.

If the runtime build fails with `ModuleNotFoundError: No module named 'hatchling'`, check the `[tool.uv]` settings in your project's `pyproject.toml` or `uv.toml`. A global `no-build-isolation = true` stops uv from creating a separate build environment. uv then can't install `hatchling`, which the runtime declares as its build dependency. If one package needs that behavior, remove the global setting and add a package-specific exception, such as `no-build-isolation-package = ["flash-attn"]`.

To test without uv's config files and without the variable that disables build isolation, restart pi with this command:

```bash
env -u UV_NO_BUILD_ISOLATION UV_NO_CONFIG=1 pi
```

The command also skips uv settings such as custom indexes and mirrors, so fixing the specific setting is the better long-term fix. If the Kernel reuses an existing environment, it doesn't rebuild the runtime, and the command doesn't test the build.

## Call other pi tools from Python

Tools from other extensions, including MCP servers, don't appear to the model as separate tools. The model calls them from Python through the `pi` object:

```python
await pi.tools()                              # list callable tools
await pi.search("screenshot", limit=8)        # find tools by keyword
await pi.search("fetch", namespace="docs")    # search inside one namespace
await pi.describe("tool_name")                # parameters and docs for one tool
await pi.describe_namespace("mcp__docs")      # namespace docs, such as an MCP server's instructions
await pi.tool("tool_name", {"arg": "value"})  # call a tool
```

### Results and errors

- `pi.tool` returns a dict if the tool declares an output schema. All MCP tools declare one. Other tools return text.
- A failed call raises `pi.ToolError`. If the tool has an output schema, `e.result` holds the structured error result, such as the whole `CallToolResult` of an MCP tool. Otherwise `e.result` is `None`. Blocked calls, bad arguments, and unknown tools also leave `e.result` as `None`.

### Tool visibility

Each tool has an exposure level that controls whether the model sees it:

| Exposure | Listed in the `ipython` description | Found by `pi.tools()` and `pi.search()` | Callable |
|---|---|---|---|
| `direct`, `codemode` | Yes | Yes | Yes |
| `deferred` | No | Yes | Yes |
| `hidden` | No | No | No |

- The list in the description is capped at about 3000 tokens. A namespace that doesn't fit is marked `(some tools not listed)` or `(tools not listed)`.
- MCP registers the tools of its `codemode` and `deferred` servers as `deferred`. Only `direct` MCP tools appear in the description.
- To remove the list from the description, set `piTools.list: false`.

### How `pi.search` ranks tools

- `pi.search` ranks every callable tool with BM25 over names, descriptions, parameters, and namespaces.
- A query that exactly matches a tool name puts that tool first.
- With `namespace=`, it searches only that namespace. A namespace with no callable tools raises `pi.ToolError`.
- To turn search off, set `piTools.search: false`. Calls to `pi.search` then raise `pi.ToolError`, and the `ipython` description stops mentioning search.

### MCP

Load pi's built-in MCP extension next to pi-ipython. If you use `--no-extensions`, load both explicitly:

```bash
pi --no-extensions --no-skills -e src/index.ts -e builtin:mcp \
	-p 'Use ipython to run print(await pi.tools())'
```

Read MCP resources through pi's resource tools, which return dicts:

```python
listing = await pi.tool("list_mcp_resources", {})
# {"resources": [{"server", "uri", "name", ...}]}

page = await pi.tool("read_mcp_resource",
                     {"server": "docs", "uri": listing["resources"][0]["uri"]})
page["contents"]   # [{"uri", "mimeType", "text" or "blob"}]
```

A third tool, `list_mcp_resource_templates`, lists resource templates. The resource tools exist only while a server that isn't `hidden` offers resources. The description doesn't list them by default, but `pi.tools()` and `pi.search()` find them.

Keep these points in mind:

- Cells wait for MCP tools to register before they run.
- You don't need `builtin:codemode` or `builtin:tool-search`.
- For connection problems, run `pi mcp list`. For servers that need a login, run `pi mcp login <server>`.
- pi reads a project's `.pi/mcp.json` in trusted projects only.

## Model calls

A **Model call** is a request from a Cell to a model outside the conversation. Model calls are off by default. To turn them on, set `modelCalls.enabled: true`. Model calls spend your credentials and money, and pi adds their usage to the session totals.

- `await pi.ask(prompt, system=None, images=None)` returns a text answer from the chat model.
- `await pi.classify(state, questions)` sends JSON state to the classifier and returns bool, choice, or score answers by question ID.

Both functions share one budget: `modelCalls.maxPerCell` calls per Cell, with at most 8 in flight at once. One `pi.classify` request counts as one Model call, even when it answers several questions.

### Images

`pi.ask` and `pi.classify` both accept an optional `images=[...]` list. The list can mix these types:

- Paths, as `str` or `os.PathLike`. Relative paths resolve against the Kernel's current directory.
- Bytes-like values: `bytes`, `bytearray`, or `memoryview`.
- Pillow images (`PIL.Image.Image`). The Kernel encodes them as PNG without resizing and converts them to RGB or RGBA when needed.

The host detects PNG, JPEG, WebP, and GIF from the file content. It doesn't resize images and applies no size limit or path restrictions. Provider limits still apply.

- **`pi.ask`** sends the images before the prompt text in one user message. The images go to the same model as the text. That model must support images, or the call raises `pi.ModelCallError` before it spends budget. `images=[]` works with any model. One call counts as one Model call, however many images it carries. A call that the provider rejects still counts. The `ipython` description mentions `images` only while the `pi.ask` model supports them.
- **`pi.classify`** needs a classifier that supports images.

Invalid image arguments raise `TypeError`. These cases raise `pi.ModelCallError` before the call spends budget: an unreadable file, an unsupported format, or images sent to a text-only model.

### Known provider issues

- OpenRouter accepts images in TypeSafe's format but drops them without an error.
- GPT-6 Luna needs an API key. ChatGPT `/login` doesn't work.

## Configuration

pi-ipython reads two config files:

- Global: `~/.pi/agent/pi-ipython.json`
- Project: `.pi/pi-ipython.json`

Project values override global values key by key, with these exceptions:

- pi-ipython combines the global and project lists for `prelude.imports` and `python.packages`. It uses project `python.packages` from trusted projects only.
- pi-ipython applies project `modelCalls.*` keys only when pi trusts the project. Otherwise it ignores them and warns you.

pi-ipython reports bad values and unknown keys with the file and the key, and skips the invalid entry. An invalid `contextManagement.noticeThreshold` or `contextManagement.meter` is only a warning, and the default applies even over a valid global value. If an invalid `systemPrompt` value wins the merge, both placement settings fall back to their defaults.

These are the defaults:

```json
{
	"confirmEachCell": false,
	"backgroundNotices": true,
	"parallelWorkPrompt": true,
	"python": { "source": "uv", "version": "3.13", "defaultPackages": true, "packages": [] },
	"output": { "maxBytes": 51200, "maxLines": 2000 },
	"commandLog": { "maxBytes": 33554432 },
	"piTools": { "list": true, "search": true },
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
| `backgroundNotices` | `true` | Sends the model a notice when a Background command finishes. See [Background-command notices](#background-command-notices). TUI and RPC modes only. |
| `parallelWorkPrompt` | `true` | Includes guidance for parallel commands, waiting, and concurrent Bridged calls. `backgroundNotices` controls Background-command notices separately. |
| `python.source` | `"uv"` | `"uv"` uses a separate environment that uv manages. `"project"` uses `<cwd>/.venv`, so Cells can import your project's packages. `"project"` doesn't need uv. |
| `python.version` | `"3.13"` | Python version for the uv environment. Must be 3.11 or newer. |
| `python.defaultPackages` | `true` | Installs the default [Kernel packages](#kernel-packages) and pre-imports `np`, `pd`, `requests`, `httpx`, and `yaml`. uv only. |
| `python.packages` | `[]` | Kernel packages for the uv environment, as uv requirement strings. pi-ipython skips empty entries and entries that start with `-`, and warns you. |
| `output.maxBytes` | `51200` | Byte limit for a Cell result. See [Output limits](#output-limits). |
| `output.maxLines` | `2000` | Line limit for a Cell result. |
| `commandLog.maxBytes` | `33554432` (32 MiB) | Size cap for each Command log file. See [Output limits](#output-limits). |
| `prelude.defaults` | `true` | Loads the [ready-made imports](#what-changes-when-the-extension-is-on). |
| `prelude.imports` | `[]` | Extra imports for every Kernel, such as `"import numpy as np"`. See [Prelude imports](#prelude-imports). |
| `prelude.prompt` | `true` | Lists the prelude in the system prompt. With `false`, the imports still run, but the model isn't told about them. |
| `piTools.list` | `true` | Lists callable `direct` and `codemode` tools in the `ipython` description. |
| `piTools.search` | `true` | Turns on `pi.search()`. |
| `systemPrompt.ipythonAfter` | `[]` | Section tag names. `<ipython>` goes right after the first one present in the prompt. pi-ipython checks this list before `ipythonBefore`. |
| `systemPrompt.ipythonBefore` | `["docs", "addendum", "project_context", "skills", "cwd"]` | Section tag names. If no `ipythonAfter` section is present, `<ipython>` goes before the first one present, or at the end if none is present. |
| `modelCalls.enabled` | `false` | Turns on `pi.ask` and `pi.classify`. Trusted projects only. |
| `modelCalls.model` | unset | Chat model for `pi.ask`, as an exact `provider/id`. Unset means the current session model. If the model isn't found or has no credentials, you get a warning at startup and `pi.ask` fails. There is no fallback. Trusted projects only. |
| `modelCalls.classifier` | unset | Classifier for `pi.classify`, as an exact `provider/id`. There is no default. If the classifier isn't found or has no credentials, you get a warning at startup when Model calls are on, and `pi.classify` fails. Trusted projects only. |
| `modelCalls.maxPerCell` | `100` | Model calls allowed per Cell. The next call fails before pi-ipython sends it. Trusted projects only. |
| `modelCalls.maxOutputTokens` | `4096` | Output-token cap for `pi.ask`. The model's own limit also applies. Trusted projects only. |
| `modelCalls.thinking` | `"off"` | Thinking level for `pi.ask`: `"off"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, or `"max"`. Models without reasoning ignore it. Trusted projects only. |
| `contextManagement.enabled` | `false` | Turns on the [Context-pressure notice](#context-management) and `pi.context.usage()`. With `false`, nothing new changes the context and every `pi.context` call raises an error, except `original()` while the branch carries a committed Collapse or a Compacted-Cells notice. |
| `contextManagement.noticeThreshold` | `0.75` | When the notice fires. A number between 0 and 1 is a fraction of pi's compaction trigger (of the context window when compaction is off), so the default needs no tuning per window size; with compaction on it can only fire when the window is larger than `reserveTokens`. Rounded down to whole tokens. An integer of 1 or more is an absolute token count. Any other value is a config warning and the default is used. The notice never fires when the count is at or above pi's compaction trigger. |
| `contextManagement.collapse` | `true` | Model-driven [Collapse](#context-management): a Cell tag at the start of every `ipython` result, `pi.context.collapse()` and `pi.context.original()`, the Compacted-Cells notice after a compaction, and the Collapse how-to in the Context-pressure notice. Applies only with `contextManagement.enabled`; with `false`, none of these run, while the notice, `usage()` and the [per-Cell meter](#context-management) still do. |
| `contextManagement.list` | `false` | Turns on [`pi.context.list()`](#context-management); while off, it raises `pi.ContextError`. Needs `contextManagement.collapse`; with `collapse` off, pi-ipython warns and ignores it. |
| `contextManagement.meter` | `"auto"` | The [per-Cell meter](#context-management) line at the end of `ipython` results: `"auto"` adds it only while pi's estimate is at or past the notice threshold, `true` on every result, `false` never. Any other value is a config warning and the default is used. Applies only with `contextManagement.enabled`. |

### Context management

Off by default. Set `contextManagement.enabled: true` to turn it on in global or project config (project values win). A session that never enabled it sends the same requests as before.

- **Context-pressure notice.** When pi's estimate of the context reaches the notice threshold, the model gets one notice that tells it to keep data in Python state and print less, and, with `collapse` on, how to Collapse finished work. It never fires when the count is at or above pi's compaction trigger, which is `contextWindow - reserveTokens` from pi's effective settings (including per-model `reserveTokens` overrides), or the context window when compaction is off. The threshold is `contextManagement.noticeThreshold`: by default 0.75 of that trigger (for example 22,500 tokens on a 32K window with a 2,000-token reserve), or an absolute token count when set to an integer. It is skipped while the estimate is unknown, or while the context window is unknown for a fractional threshold, and fires again after a compaction or after a known estimate below the count, such as the first one after a Collapse. Delivery is best-effort: pi checks compaction after the turn ends and before the next request, so a single Cell that jumps past both counts is compacted before the model sees the notice, and a notice that would itself push the context past the trigger is not sent.
- **`await pi.context.usage()`** returns `{"tokens", "context_window", "compaction_trigger", "notice_threshold"}`. `tokens` is `None` while the estimate is unknown (for example right after compaction), `compaction_trigger` is `None` when compaction is off, and `notice_threshold` is the effective threshold in tokens (`None` while a fractional threshold's window is unknown). With the feature off, every `pi.context` call raises `pi.ContextError` (except `original()`, below).
- The `pi` API part of the `ipython` description gets one hint line about `pi.context` while the feature is on.
- **Cell tags.** With `contextManagement.collapse` also on (the default), every `ipython` result starts with a short Cell tag such as `[c12]` on its own line: successful, failed, aborted, rejected by approval, and State-loss results alike, plus errors pi returns without running the Cell (invalid arguments, a blocked call). Tags increase by one per Cell and are unique across the whole session, every branch included. Their numbers are stored with each result and read back from the session's entries, so numbering continues after Kernel replacement and resume. Earlier results are never rewritten. With `collapse` off, results carry no tags.
- **`await pi.context.original(tag)`** returns the original code and result text of the Cell tagged `tag` (`"c12"`, `"[c12]"` or `12`) as one string. It reads pi's session history on the active branch, including Cells that pi compaction has summarized; a tag that exists only on another branch is unknown and raises `pi.ContextError`. Image blocks are reported, not re-sent, and printing the string follows the normal output limits and Spill files. It is read-only: the context does not change and it adds no edit or entry beyond the Cell's own history. It needs `collapse` on, but keeps working with the feature turned off while the branch carries a committed Collapse or a Compacted-Cells notice, so the headers and notices that point to it stay true.
- **Compacted-Cells notice.** With `collapse` on, after every pi compaction (threshold, overflow or manual `/compact`) that summarized at least one tagged Cell on the active branch, the model gets one notice naming the tags that compaction summarized, such as `Compaction summarized your Cells c1-c40, c43-c57`, and how to read one back: `` await pi.context.original("c1") ``. Tags are folded into runs as `list()` folds them; gaps are Cells on other branches, and Cells inside committed Collapses count too. A list longer than about 500 characters names only its ends and the count (`c1 … c57 (52 Cells)`). It is sent whether or not a Kernel is running, and separately from the notice listing the Python names that survived compaction, which is sent only while a Kernel is running and then comes first. Like that notice it is new content only: when idle it is stored right after the compaction, and during a run it reaches the next request and keeps the place where requests first carried it, also after resume. If a later compaction summarizes the message such a notice followed but keeps the notice, the notice follows that compaction's summary. No notice is sent when the compaction summarized no tagged Cell, for example Cells it had already summarized earlier.
- **`await pi.context.collapse(start_tag, end_tag, summary)`** stages a Collapse: from the next request on, the turns from the start tag's turn through the end tag's turn are replaced by a host header (naming the span's Cell tags and how to read them back with `original()`) followed by the model's summary. It returns a receipt naming the span actually used. An end inside a turn with several Cells widens to the whole turn, and an end inside an earlier Collapsed span widens to that whole span, which is then flattened into the new one; the receipt says so. The Cell only stages it: at the end of the turn pi-ipython checks it again and commits it as `context_edit` entries (the span's first assistant entry gets the header and summary, every other entry is omitted, so no tool result is left without its call), with an `ipython_collapse` entry marking it. pi's raw session history, UI, exports and accounting keep the originals, and Python state is untouched. Each Collapse costs a provider cache miss from the first collapsed entry on.
  - A span may hold only the model's finished turns that call nothing but `ipython`, their Cell results unless one carries a State-loss notice, Background-command notices, and earlier Collapse headers. Anything else (a user message, a Python-state or Compacted-Cells notice or other harness notice, another tool's call, the current turn) rejects it. A Python-state or Compacted-Cells notice counts where the model saw it: pi stores one sent during a run after that turn, but a span cannot cross the spot where requests carried it, and may cross the later spot where pi stored it. That spot is saved in the session (a hidden `ipython_state_anchor` entry), so it holds after resume. If a Collapse hides the message such a notice followed, the notice follows the header instead.
  - If the turn-end check fails, for example because another extension changed the span at the same turn boundary, the model gets a short `[collapse-failed]` notice instead of an edit. pi compaction after a Collapse summarizes what requests carry: the header and summary, not the originals.
  - `collapse()` also raises `pi.ContextError`, staging nothing, for an unknown tag, a tag pi compaction already summarized, a start after the end, a summary over about 2,000 characters, header plus summary longer than half of the span's text as currently visible (measured after earlier Collapses; images do not count), and a second Collapse in the same assistant turn, including from a parallel Cell.
  - A Cell that fails or is aborted discards the Collapse it staged.
  - Committed Collapses follow pi's branches: navigating `/tree` to a point before a Collapse shows the originals again, and navigating back shows the summary. They are session entries, so they survive resume and Kernel replacement. They also survive turning the feature off: pi applies them without pi-ipython, Cells get no tags and nothing new is collapsed, and `original()` still reads the collapsed Cells back while the active branch carries a committed Collapse. A nested Collapse's header names every Cell it covers, and `original()` reads any of them, also after pi compaction has summarized the header.
- **`await pi.context.list()`**, with `contextManagement.list` on (off by default), returns one row per visible unit of the context, oldest first, as dicts `{"tag", "start", "end", "collapsed", "chars", "preview"}`: a tagged Cell still visible (`tag` such as `"c12"`, preview of its code and result) or a visible Collapsed span (`tag` such as `"c3-c5"`, or `"c3-c4, c7"` when its tags have gaps, `collapsed` true, preview of the header's tag line and the summary). Cells inside a Collapsed span get no rows of their own; neither do user messages, notices or untagged Cells. `start` and `end` are candidate endpoints for `collapse()`, which still checks the span and may refuse it (see `help(pi.context.collapse)`). `chars` is the text the unit shows now: a span's header plus summary, or a Cell's result plus its call, which is only part of a turn's Collapse budget. Previews are at most 120 characters and at most the oldest 200 units are returned; the result's `omitted` attribute (also shown in its repr) counts the newer units left out. The model filters the rows in Python, so requests change only by what it prints. The `ipython` description does not change; `help(pi.context)` documents it. With `list` off, or with `collapse` or the feature off, it raises `pi.ContextError`.
- **Per-Cell meter.** An `ipython` result can end with one short line such as `[context ~41200/200000 tokens, notice at 137712, compaction at 183616; latest available estimate, not counting this result]`: pi's token estimate, the context window, the effective notice threshold (left out while unknown or when the notice cannot fire) and pi's compaction trigger (left out when compaction is off). It is the latest estimate available when the Cell ends, so it does not yet count that Cell's own result. `contextManagement.meter` decides which results get it. With `"auto"` (the default), only results that end while pi's latest estimate is at or above the effective notice threshold, the same threshold the notice uses, even when the notice itself was held back; it stops as soon as a known estimate falls below that threshold again, for example after a Collapse or a compaction, and never shows when the threshold is at or above pi's compaction trigger (the notice can never fire then). Below the threshold it costs nothing. With `true`, every result gets it; with `false`, none. The line is skipped while the estimate is unknown, for example right after compaction. It is new content only: earlier results are never rewritten, but each result that gets it grows by one line. The line is part of the stored result, so `pi.context.original()` returns it with the estimate as it stood then. It works with `collapse` on or off.

### Background-command notices

A **Background command** is a `bash()` command that is still running after its Cell ends. When one finishes, pi-ipython sends the model a `[bash-done pid:… exit:…]` notice:

- If the session is idle, the notice starts a new turn.
- Notices that arrive close together go out as one notice.
- After 5 turns in a row that notices started, or after you abort one of those turns, notices wait for your next message.

### Output limits

When a Cell prints more than `output.maxBytes` or `output.maxLines`, the result keeps the start (about 20%) and the end (about 80%). A `[… N lines elided, full output in <path>]` marker replaces the middle. The full output goes to that **Spill file**.

A smaller limit means the model re-reads less result text on later turns, but it may need extra Cells to read the Spill file. For long sessions or expensive models, try `output.maxBytes` around `16384`.

A `bash()` command that prints more than 2 MiB keeps its first 512 KiB and its last 1.5 MiB in memory. Its full output goes to a **Command log** under the session's state directory. pi-ipython deletes the state directory when the session ends. The dropped-middle marker in `.output()` and `.tail()` names the Command log, and so does the `[bash-done …]` notice.

Each Command log file is capped at `commandLog.maxBytes`. When more output arrives after the log fills, the log moves to `<log>.1` and replaces the previous `<log>.1`. After a rotation, the marker and the notice name both kept files as the latest output.

### Prelude imports

Each `prelude.imports` entry must follow these rules:

- The entry is a single absolute `import …` or `from … import …` statement, without `*`. pi-ipython skips any other entry and warns you.
- If an import fails when the Kernel starts, such as when the package isn't installed, you get a warning and the other imports still run.

## Packaging and publishing

pi loads `src/index.ts` directly, so the package needs no JavaScript build or bundling step. The npm tarball includes the Python runtime sources and the uv lockfile. uv sets up the Kernel environment separately.

```bash
npm pack --dry-run  # inspect the file list
npm pack            # create pi-ipython-<version>.tgz
```

To try the exact packaged contents before you publish, extract the tarball to a temporary directory and point pi at its `package/` directory:

```bash
scratch=$(mktemp -d)
tar -xzf "$(npm pack --silent)" -C "$scratch"
pi -e "$scratch/package"
```

### Automated npm releases

[The GitHub Actions workflow](.github/workflows/npm.yml) runs type checks and the TypeScript and Python tests, then uploads the npm tarball:

- Pull requests and pushes to `master` only build.
- A pushed tag such as `v0.5.1` publishes that same tarball after the checks pass. The workflow then creates a GitHub Release from the matching section of `CHANGELOG.md`.
- The tag must match `package.json`, and the changelog section must not be empty.

For the full release runbook and recovery steps, see [docs/agents/publishing.md](docs/agents/publishing.md).

#### One-time setup

Do these steps once per package:

1. If `pi-ipython` doesn't exist on npm yet, have an npm owner publish the first version manually with `npm publish --access public`. The package settings exist only after the first publish.
2. In the npm package settings, add a [trusted publisher](https://docs.npmjs.com/trusted-publishers/). Select **GitHub Actions**, and set these values:
	- Owner: `hiennguyen9874`
	- Repository: `pi-ipython`
	- Workflow filename: `npm.yml`
	- Environment: `npm`
3. Under **Allowed actions**, turn on `npm publish`. Allowing only `npm stage publish` is not enough.
4. Create an environment named `npm` in the GitHub repository.

The workflow uses OIDC and doesn't need an `NPM_TOKEN` secret.

#### Each release

1. Bump `package.json` and `package-lock.json` together, for example with `npm version patch --no-git-tag-version`. Use a version that isn't published yet.
2. In `CHANGELOG.md`, move the release notes under a versioned heading such as `## [0.5.1]`.
3. Merge those changes.
4. Create and push the tag on the merged commit:

	```bash
	git tag v0.5.1  # must match package.json on this commit
	git push origin v0.5.1
	```

## License

MIT. Includes code from Unharnessed, Prime Intellect, and Mario Zechner. See `LICENSE` and `NOTICE`.
