# pi-ipython

A pi extension that gives the model a persistent Python REPL as its primary tool, modelled on Unharnessed.

## Language

**Kernel**:
The long-lived Python process owned by one pi session, in which all Cells run against one shared namespace.
_Avoid_: Jupyter kernel, ipykernel, interpreter

**Kernel runtime**:
The Python package running inside the Kernel that speaks the host protocol (vendored from Unharnessed's `rlm`).
_Avoid_: rlm, shim

**Tool mode**:
The model reaches the Kernel by calling the `ipython` tool; its prose goes straight to the user.
_Avoid_: classic mode, ipython mode

**REPL mode**:
The model sees no tools: every response it writes is Python run in the Kernel, and it speaks to the user only from Python.
_Avoid_: raw mode, code-response mode, toolless mode

**Cell**:
One unit of Python code the model submits to the Kernel: one `ipython` tool call in Tool mode, one whole response in REPL mode.
_Avoid_: Script, snippet, execution

**Progress message**:
Text a **Cell** in **REPL mode** shows the user while the run goes on.
_Avoid_: say message, update, status

**Final answer**:
Text a **Cell** in **REPL mode** gives the user to answer the latest user message, ending the model's work on it. Each user message (prompt, steering, or follow-up) gets at most one.
_Avoid_: finish message, result, reply

**Background command**:
A `bash()` command still running after the Cell that started it has ended.
_Avoid_: detached bash, background job, async bash

**Background-command notice**:
The message telling the model that a Background command finished, which can start a turn while the session is idle.
_Avoid_: bash-done message, wake-up, completion event

**Background output**:
Output with no owning Cell (threads, subprocesses, tasks of finished Cells), reported with the next Cell.
_Avoid_: unattributed output, orphan output

**Spill file**:
The file holding a Cell's full output when its result is cut, keeping only its start and end.
_Avoid_: temp file, full output file, log

**Command log**:
The file holding a `bash()` command's full output, named when its in-memory output dropped the middle.
_Avoid_: bash log, Spill file (that is a Cell's)

**Kernel replacement**:
The Kernel process that ran earlier Cells is gone for any reason (crash, protocol break, user kill, user restart, new session), so the next Cell runs in a different process.
_Avoid_: restart, reset, crash (as the umbrella term)

**Pi tool**:
A tool registered in the pi session other than `ipython`, which a Cell may call from Python.
_Avoid_: host tool, extension tool

**Bridged call**:
One call a Cell makes to a Pi tool, subject to pi's tool hooks and permission checks.
_Avoid_: nested call, host request, tool bridge call

**Model call**:
One request a Cell makes to a model outside the session's conversation, with no tools and no Kernel of its own: either a chat model answering a prompt (text, optionally with images) with text, or a classifier answering typed questions about given data.
_Avoid_: sub-call, LLM call, subagent, Bridged call (that is a Pi tool's)

**Kernel package**:
A third-party Python package installed for the Kernel from config (a default or a configured one). A package the model installs during a session is not a Kernel package and can be lost.
_Avoid_: dependency, extra, pip package

**Python state**:
The user-defined names (variables, functions, imports) living in the Kernel's namespace between Cells.
_Avoid_: Kernel memory, variables, notebook state

**Python-state notice**:
The message telling the model which Python state survived after a compaction.
_Avoid_: State summary, kernel report

**State-loss notice**:
The message warning the model that earlier Python state is unavailable and that external effects may still exist.
_Avoid_: Restart notice, kernel reset
