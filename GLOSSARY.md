# pi-ipython

A pi extension that gives the model a persistent Python REPL as its primary tool, modelled on Unharnessed.

## Language

**Kernel**:
The long-lived Python process owned by one pi session, in which all Cells run against one shared namespace.
_Avoid_: Jupyter kernel, ipykernel, interpreter

**Kernel runtime**:
The Python package running inside the Kernel that speaks the host protocol (vendored from Unharnessed's `rlm`).
_Avoid_: rlm, shim

**Cell**:
One unit of Python code the model submits to the Kernel in a single `ipython` tool call.
_Avoid_: Script, snippet, execution

**Background command**:
A `bash()` command still running after the Cell that started it has ended.
_Avoid_: detached bash, background job, async bash

**Background task**:
An asyncio task or thread started by a Cell's code and still running after that Cell has ended.
_Avoid_: background function, async job, Background command (that is a `bash()` command)

**Background work**:
Every Background command and Background task of the Kernel, taken together.
_Avoid_: background jobs, activity, processes

**Background-command notice**:
The message telling the model that a Background command finished, which can start a turn while the session is idle.
_Avoid_: bash-done message, wake-up, completion event

**User-stop notice**:
The message telling the model that the user stopped work from `/kernel`: killed a command no running Cell awaits, or asked a task to cancel; it never starts a turn.
_Avoid_: kill notice, cancel message, Background-command notice (that is for a command that finished on its own)

**Running-command notice**:
The one-off message telling the model, when a run that cannot be woken later is about to end, which Background commands are still running and that it should await or kill them before answering.
_Avoid_: run-end guard, unfinished-command warning, Background-command notice (that is a finished one's)

**Background output**:
Output with no owning Cell (threads, subprocesses, tasks of finished Cells), reported with the next Cell.
_Avoid_: unattributed output, orphan output

**Spill file**:
The file holding a Cell's full output when its result is cut, keeping only its start and end.
_Avoid_: temp file, full output file, log

**Progress frame**:
A line of command or Cell output that a later carriage return overwrites; the model sees only the last Progress frame of each line, while the raw output keeps them all.
_Avoid_: progress collapse (Collapse is the model's), progress bar noise

**Command log**:
The file holding a `bash()` command's full output, named when its in-memory output dropped the middle.
_Avoid_: bash log, Spill file (that is a Cell's)

**Command-status line**:
The line in a Cell result for each `bash()` command the Cell awaited that failed, timed out, was stopped by the user, or dropped the middle of its output, naming the command, how it ended (the user, when they stopped it) and its Command log if any; it does not fail the Cell.
_Avoid_: exit line, error marker, Background-command notice (that is for unawaited commands)

**Kernel replacement**:
The Kernel process that ran earlier Cells is gone for any reason (crash, protocol break, user kill, user restart, new session), so the next Cell runs in a different process.
_Avoid_: restart, reset, crash (as the umbrella term)

**Harness tool**:
A tool registered in the pi session other than `ipython`, which a Cell may call from Python.
_Avoid_: Pi tool, host tool, extension tool

**Bridged call**:
One call a Cell makes to a **Harness tool**, subject to pi's tool hooks and permission checks.
_Avoid_: nested call, host request, tool bridge call

**Call contract**:
What the model needs to know before its first call to a **Harness tool**: the parameters it takes, its usage guidelines, and the shape of what it returns.
_Avoid_: schema, signature, tool spec

**Model call**:
One request a Cell makes to a model outside the session's conversation, with no tools and no Kernel of its own: either a chat model answering a prompt (text, optionally with images) with text, or a classifier answering typed questions about given data.
_Avoid_: sub-call, LLM call, subagent, Bridged call (that is a Harness tool's)

**Kernel package**:
A third-party Python package installed for the Kernel from config (a default or a configured one). A package the model installs during a session is not a Kernel package and can be lost.
_Avoid_: dependency, extra, pip package

**Outline**:
A compact view of a source file's structure (imports, types, functions, and their line ranges) that the model reads before reading only the parts it needs.
_Avoid_: skeleton, index, symbol map

**Python state**:
The user-defined names (variables, functions, imports) living in the Kernel's namespace between Cells.
_Avoid_: Kernel memory, variables, notebook state

**Kernel builtin**:
A name bound in every Kernel before the first Cell for the model to call, such as `harness` or `bash`; it is not **Python state**, and only `harness` is bound again when a Cell rebinds it.
_Avoid_: reserved name, global helper, prelude import

**Builtin-rebind line**:
The line in a **Cell** result saying that the **Cell** rebound a **Kernel builtin**, and whether it was bound again or is still reachable under `harness`.
_Avoid_: overwrite warning, shadow notice, Command-status line (that is a `bash()` command's)

**Python-state notice**:
The message telling the model which Python state survived after a compaction.
_Avoid_: State summary, kernel report

**Kernel summary note**:
The note pi's summarizer reads at the end of the conversation it compacts, asking it to name the **Python state** that holds ongoing work and what it is for; the model never sees the note itself.
_Avoid_: Python-state notice (that one goes to the model after the compaction), custom instructions (those are the user's)

**State-loss notice**:
The message warning the model that earlier Python state is unavailable and that external effects may still exist.
_Avoid_: Restart notice, kernel reset

**Collapse**:
The model replacing a **Collapsed span** with a summary it wrote, for later requests on the branch that carries it; the originals stay in session history and can still be read.
_Avoid_: context edit (that is pi's per-entry mechanism), fold, prune, compaction (that is pi's)

**Collapsed span**:
A contiguous run of completed assistant turns and their **Cell** results that a **Collapse** replaced.
_Avoid_: archived range, collapsed block

**Cell tag**:
The label naming a **Cell**, at the start of each of its results, that the model uses to name the ends of a **Collapsed span** and to read originals back.
_Avoid_: entry ID (that is pi's), event tag

**Per-Cell meter**:
The line at the end of a **Cell** result giving pi's latest token estimate, the context window and pi's compaction trigger, shown on every result or only while the context is past the **Context-pressure notice**'s threshold; it does not count the result it ends.
_Avoid_: context meter, usage footer

**Context-pressure notice**:
The one-off message telling the model that its context has grown past a configured size and what it can do to shrink it, including **Collapse** where that is available.
_Avoid_: context meter, budget warning

**Compacted-Cells notice**:
The message telling the model, after a compaction, which **Cell tags** that compaction summarized and that their originals can still be read back.
_Avoid_: recall notice, originals notice, Python-state notice (that one is about Python state)
