# What pi-ipython can learn from Oppi

I read `oppi.md`, cloned and examined the [huggingface/oppi](https://github.com/huggingface/oppi) repository, reviewed the corresponding implementations in pi-ipython, and checked existing GitHub issues for related work.

I also ran three temporary integration tests using pi-ipython's real pi SDK session, faux provider, and real Kernel to verify several findings.

**My main conclusion: pi-ipython should adopt Oppi's optimization philosophy, not its architecture.** The persistent Python Kernel already solves many problems that Oppi addresses. The greatest remaining opportunities are improving feedback after actions, making failures harder to overlook, reducing unnecessary output, and systematically evaluating actual model behavior.

## Decisions

Decided in a grilling session; tracked in [#152](https://github.com/hiennguyen9874/pi-ipython/issues/152). Where these differ from the recommendations below, these win.

| Topic | Decision | Issue |
|---|---|---|
| `edit()` | Ship to `master` now (no longer an experiment branch). The error names the match count and line numbers; the success diff is capped at 3,000 chars. The prompt rule is swapped for the `edit()` rule without waiting for #62 (runtime enforcement isn't softening: ADR 0007). #129 closed as a duplicate. | #106 |
| Multi-pair `edit()` | Follow-up, built only if the trajectory survey shows it's needed | #158 |
| Command outcomes | `BashResult.timed_out`, `.ok`, `.log_path`; `exit_code` stays real. An automatic **Command-status line** for each awaited command that isn't ok; it never fails the Cell. No `check=True`, no `r.check()`. The prompt `.exit_code` rule stays. | #153 |
| Progress frames | Show only the last **Progress frame** in all model-facing Cell output; raw text stays in the Python values, Command logs and the Spill file | #154 |
| Live updates | On in TUI and RPC, off in print and JSON, configurable | #155 |
| Output budgets | Defaults unchanged; `output.headShare` made configurable; budget arms added to #63 | #156, #63 |
| Images | Ordered labels and `label=` added to #51 | #51 |
| Argument recovery | No `bash()` change, no aliases; bridge hints go in #135 | #135 |
| Trajectory survey | New `scripts/trajectory-survey.mjs`; #99/#100 stay edit-only | #157 |
| Deterministic scenarios (§6.2) | Acceptance criteria on each feature issue, not a separate issue | — |
| Deferred | Lazy inspection (`r.search/lines/tail`), persistent services, autonomous prompt profile, `verify()` | #152 |

New glossary terms: **Progress frame**, **Command-status line**. Note that "collapse progress frames" below means keeping only the last Progress frame; it has nothing to do with **Collapse**.

## 1. Executive summary

| Concept | Oppi | pi-ipython today | Recommendation |
|---|---|---|---|
| Minimal tool surface | Four tools | One tool | 🟢 Keep ours |
| Persistent state | Fresh shell per call | Persistent Python Kernel | 🟢 Keep ours |
| Head + tail truncation | 33% / 67% | 20% / 80% | 🟡 Experiment |
| Output budget | 12,000 characters | 50 KiB / 2,000 lines | 🟡 Experiment |
| Progress-bar suppression | Yes | No | 🔴 Implement |
| Full-output recovery | Saved file with retrieval hints | Spill files and Command logs | 🟡 Improve discoverability |
| Command timeout | 300 seconds | 600 seconds | 🟡 Improve reporting first |
| Shell failure visibility | Explicit failure result | Depends on Cell code | 🔴 Improve |
| Background execution | Shell jobs survive timeout | Managed `BashHandle` | 🟢 Keep ours, improve lifecycle |
| Exact-text editing | Runtime enforced | Prompt guidance | 🔴 Implement |
| Diff after editing | Automatic, bounded | Model must generate it | 🔴 Implement |
| Multiple edits | Validated batch | Arbitrary Python | 🟡 Add safe batch helper |
| Image identification | Includes filename | Anonymous image blocks | 🔴 Improve |
| Argument recovery | Aliases and detailed errors | Python errors and tool schemas | 🟡 Targeted improvements |
| Live updates | Disabled | Throttled every 100 ms | 🟡 Make mode-aware |
| Prompt construction | Replaces pi's prompt | Extends pi's prompt | 🟢 Keep ours |
| Trajectory-driven optimization | Core methodology | Partial survey tooling | 🔴 Invest heavily |

Sources examined:

- [Oppi — `extension/oppi.ts`, commit `0448f03`](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts)
- [Oppi — test scenarios](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/tests/scenarios.py)
- [Oppi — Harbor adapter](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/oppi_harbor/agent.py)
- pi-ipython at `91c8131`, using pi SDK 1.9.0.

One important qualification: Oppi's reported improvement from 50.4% to 53.6% is against **stock Pi 1.2.0**, not pi-ipython. Its changes were also informed by trajectories from the evaluation tasks themselves. We should treat its findings as promising hypotheses, not guaranteed improvements.

---

# 2. High-priority improvements

## 2.1. Introduce a safe editing helper with automatic diff

**This is my highest-priority feature recommendation.**

### What Oppi does

Oppi reuses pi's editing implementation and changes what the model receives after editing.

Instead of:

```text
Successfully replaced 2 block(s) in utils.py.
```

It returns something like:

```diff
Edited utils.py (2 replacements). Changed lines (- old, + new):

  12 def add(a, b):
- 13     return a - b
+ 13     return a + b
```

The diff is capped at 3,000 characters.

According to the trajectory findings documented by Oppi, agents reread an edited file in 15–27% of cases when given a bare success response, versus 9–12% when given a diff.

Source: [oppi.ts:360–389](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L360-L389).

### What pi-ipython does

Currently, `src/prompt/system-prompt.ts:73–76` instructs the model:

> Edit by replacing text that occurs exactly once; check the count first.

The actual implementation is left to the model:

```python
p = Path("utils.py")
s = p.read_text()
assert s.count(old) == 1
p.write_text(s.replace(old, new))
```

This works, but has several weaknesses:

- The model must remember the uniqueness check.
- It repeatedly generates boilerplate.
- A missing match can silently leave the file unchanged.
- The result does not show what changed.
- Multiple sequential edits can leave a partially modified file.

I reproduced the silent no-op problem in a real Kernel:

```python
p = Path("a.py")
p.write_text("hello")
```

Result:

```text
5
```

Then:

```python
p.write_text(p.read_text().replace("no-match", "changed"))
```

Result:

```text
5
```

Both Cells succeeded. Nothing indicated that the intended replacement failed.

### Recommendation

Provide a synchronous Kernel helper:

```python
edit("utils.py", "return a - b", "return a + b")
```

With a concise result:

```diff
Edited utils.py:13 (1 replacement)

-     return a - b
+     return a + b
```

On failure:

```text
EditError: utils.py — expected exactly 1 match, found 3.
Matches at lines 13, 48, 92.
Include more surrounding text to make the match unique.
No changes written.
```

I would also support a batch form, either through the same helper or a separate one:

```python
edit("utils.py", [
    ("return a - b", "return a + b"),
    ("return a + b\n\nclass", "return a * b\n\nclass"),
])
```

The batch implementation should:

1. Read the original file once.
2. Validate every replacement against the original.
3. Reject missing, ambiguous, overlapping and no-op replacements.
4. Construct the complete updated content before writing.
5. Preserve file permissions and newline conventions.
6. Return a bounded unified diff.

The important distinction is that the batch must be **all-or-nothing with respect to validation**. Arbitrary sequential `.replace()` operations do not provide that property.

### Existing issues

This aligns with:

- [#129 — Kernel helper: replace text only when it matches exactly once](https://github.com/hiennguyen9874/pi-ipython/issues/129)
- [#106 — edit(path, old, new) global in the Kernel](https://github.com/hiennguyen9874/pi-ipython/issues/106)
- [#98 — Escaping-free edits experiment](https://github.com/hiennguyen9874/pi-ipython/issues/98)

I recommend using #106 as the first experiment, with automatic diff as a requirement, and evaluating batch editing as a follow-up. #106 currently explicitly excludes a multi-pair form.

I would **not** reintroduce the built-in `edit` tool as a second model-facing tool. A Kernel helper preserves pi-ipython's single-tool architecture.

---

## 2.2. Make command failures impossible to overlook when verification matters

### What Oppi does

Oppi explicitly reports:

```text
[exit code 1]
```

Or:

```text
[timed out after 300s: the command was stopped ...]
```

It also marks the tool result as an error.

Source: [oppi.ts:290–338](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L290-L338).

### What pi-ipython does

`runtime/src/rlm/bash.py:187–190` defines:

```python
@dataclass(frozen=True)
class BashResult:
    exit_code: int
    output: str
    duration: float
```

The system prompt tells the model to check `.exit_code`.

However, the following common pattern hides the exit status:

```python
r = await bash("npm test")
print(r.output)
```

The Cell itself succeeds even when the command fails.

### What I verified

I ran this through the actual SDK test harness:

```python
r = await bash("echo misleading; exit 7")
print(r.output)
```

The provider-facing result was:

```text
misleading
```

With:

```text
isError: false
```

The command's exit code was indeed `7`.

I also reproduced a more subtle timeout case:

```python
r = await bash(
    "trap 'exit 0' TERM; sleep 2",
    timeout=0.25,
)
print(r)
```

Result:

```text
BashResult(
    exit_code=0,
    output='[unharnessed: killed, still running after its 0.25 s timeout] ...',
    duration=0.255...
)
```

**A command can time out and still return exit code zero.** The current result type does not expose timeout as a structured field.

### Recommendation A — structured command status

Extend `BashResult` with information already tracked internally:

```python
@dataclass(frozen=True)
class BashResult:
    exit_code: int
    output: str
    duration: float
    timed_out: bool = False
    log_path: str | None = None
    log_rotated: bool = False

    @property
    def ok(self):
        return self.exit_code == 0 and not self.timed_out
```

Consider exposing the terminating signal as well.

This provides a reliable verification contract without parsing human-readable output.

### Recommendation B — checked execution

Introduce an optional checked execution pattern:

```python
r = await bash("npm test", check=True)
```

Or:

```python
r = await bash("npm test")
r.check()
```

On failure:

```text
CommandError: npm test
Exit code: 1
Duration: 12.3s

... relevant output ...

Command log: /tmp/.../command.log
```

An alternative is a dedicated convenience helper:

```python
await run("npm test")
```

Where `run()` checks the outcome and returns a compact, readable result.

**Do not make every nonzero exit an automatic Cell failure.** Commands such as `rg`, `grep`, `diff`, and `git diff --exit-code` frequently return nonzero statuses intentionally.

The checked behavior should be available for operations where success is required.

Related issue: [#130 — Kernel package installation helper](https://github.com/hiennguyen9874/pi-ipython/issues/130).

---

## 2.3. Suppress progress-bar noise

This is probably the easiest high-value optimization to implement.

### What Oppi does

Oppi's `collapseCarriageReturns()` keeps the final nonempty frame of progress lines.

Source: [oppi.ts:106–117](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L106-L117).

For example:

```text
Downloading 1%\rDownloading 2%\rDownloading 3%\r...Downloading 100%
```

Becomes:

```text
Downloading 100%
```

### What pi-ipython does

I tested 200 progress updates:

```python
r = await bash(
    r"for i in $(seq 1 200); do printf '\rdownloading %d%%' $i; done; printf '\nfinished\n'"
)
print(r.output)
```

The model received all 200 carriage-return frames, consuming **3,302 characters**.

The meaningful output was approximately:

```text
downloading 200%
finished
```

For this synthetic example, almost all the output was unnecessary.

### Recommendation

Add progress-frame normalization to the **model-facing presentation layer**.

Keep the raw output available in:

- `BashResult.output`
- `BashHandle.output()`
- Command logs
- Spill files, where applicable

Do not destructively normalize the Python value. A Cell may deliberately be analyzing terminal output or carriage-return characters.

A possible implementation location:

```text
src/kernel/output-buffer.ts
src/tool/ipython-tool.ts
```

Alternatively, expose a separate command presentation method:

```python
r = await bash("uv sync")
print(r.display())
```

The presentation could:

- Normalize CRLF.
- Collapse repeated carriage-return progress frames.
- Remove unnecessary ANSI formatting.
- Preserve meaningful warnings and errors.
- Explicitly indicate when frames were collapsed.

One advantage over Oppi would be to handle progress frames incrementally, before they consume the presentation budget, while retaining the original output separately.

---

## 2.4. Improve double-truncation and output recovery

This is one area where pi-ipython has a problem Oppi does not encounter in the same form.

### Existing architecture

pi-ipython has two independent output-management layers:

```text
bash() command
      │
      ▼
Command buffer
  512 KiB head
  1.5 MiB tail
  Command log
      │
      ▼
Python Cell prints result
      │
      ▼
Cell output buffer
  20% head
  80% tail
  Spill file
      │
      ▼
Model
```

Relevant implementation:

- `runtime/src/rlm/bash.py:193–332`
- `src/kernel/output-buffer.ts`
- `src/tool/ipython-tool.ts:180–355`

Both layers are individually reasonable. Their interaction is less ideal.

### What I verified

I executed:

```python
r = await bash("seq 1 600000")
print(r.output)
```

The model received:

```text
1
2
3
...
[… 311929 lines elided, full output in /tmp/pi-ipython-....log]
...
599999
600000
```

However, reading that Spill file revealed another truncation marker:

```text
... [1991743 bytes dropped; full output in /tmp/.../bash/....log] ...
```

The original Command log reference was itself hidden by the Cell's truncation.

The Spill file correctly contains the full **Cell output**, but that is not the same as the full **command output**.

### Recommendation

Expose Command log metadata directly on `BashResult`:

```python
r.log_path
r.log_rotated
r.output_truncated
r.dropped_bytes
```

For large output, an optional formatted command result could then say:

```text
[Command output truncated: 1.9 MiB omitted]
[Command log: /tmp/.../bash/abc.log]
```

Separately, improve the existing Spill file marker:

```text
[… lines 401–1400 omitted; Spill file: /tmp/...log]
```

Instead of only:

```text
[… 1000 lines elided, full output in /tmp/...log]
```

The omitted range allows the model to retrieve precisely what it needs.

### An IPython-native improvement over Oppi

Oppi suggests `grep` and `sed` commands to inspect the full output.

pi-ipython could offer a more natural interface:

```python
r.lines(400, 450)
r.search("ERROR", context=3)
r.tail(50)
```

These methods could transparently use the Command log when available, subject to rotation and retention limits.

This leverages the persistent Kernel rather than forcing the model to copy temporary paths into new shell commands.

---

# 3. Medium-priority improvements

## 3.1. Tune output budgets using experiments, not intuition

| Setting | Oppi | pi-ipython |
|---|---:|---:|
| Output size | 12,000 characters | 51,200 bytes |
| Line limit | Character-based for bash | 2,000 lines |
| Head share | 33% | 20% |
| Tail share | 67% | 80% |
| Full output recovery | Yes | Yes |
| Separate Background output budget | No | Yes |
| Traceback preservation | Generic tail | Explicit prioritization |

pi-ipython's implementation is already more sophisticated in several respects:

- UTF-8-safe truncation.
- Separate foreground and Background output handling.
- Traceback prioritization.
- Spill-file write failure reporting.
- Streaming memory bounds.

I would retain those behaviors.

However, the default 50 KiB is generous for a persistent REPL. The model can often retain data in Python and inspect small subsets instead of receiving the entire output.

I recommend evaluating three configurations:

| Configuration | `maxBytes` | `maxLines` | Head share |
|---|---:|---:|---:|
| Current | 51,200 | 2,000 | 20% |
| Balanced | 24,576 | 800 | 25% |
| Compact | 16,384 | 500 | 33% |

The head share is currently hardcoded in `src/tool/ipython-tool.ts:183`; changing it would require an experiment branch.

You can already test a lower output budget without modifying the source:

```json
{
  "pi-ipython": {
    "output": {
      "maxBytes": 16384,
      "maxLines": 500
    }
  }
}
```

My hypothesis is that **16–24 KiB may be a better default for coding tasks**, but this needs real-model evaluation. Data-analysis tasks may benefit from a different budget.

The correct measurement is not simply fewer tokens per Cell. It is fewer tokens and lower cost **per successfully completed task**, including the extra Cells needed to retrieve omitted information.

---

## 3.2. Make image output self-identifying

### Oppi

```text
Image /app/chart.png [image/png]
```

### pi-ipython

```python
from rlm.repl import emit

emit({"image/png": first_image})
emit({"image/png": second_image})
```

I verified that the resulting content contained:

```text
(no output)
[image]
[image]
```

There was no filename or label establishing the identity of the two images.

The current implementation already provides image resizing, a maximum of eight images, and dropped-image notices:

- `src/kernel/images.ts`
- `src/kernel/client.ts:648–652`
- `src/tool/ipython-tool.ts:569–572`

### Recommendation

Prioritize [#51 — attach_image()](https://github.com/hiennguyen9874/pi-ipython/issues/51), and add identification to its acceptance criteria.

For example:

```python
attach_image("before.png", "after.png")
```

Result:

```text
Image 1: before.png (1920×1080)
Image 2: after.png (1920×1080)
```

With image blocks in the corresponding order.

Support explicit labels for generated images:

```python
attach_image(image, label="Validation loss after epoch 10")
```

Integration considerations:

- Preserve the mapping after dropping or resizing images.
- Use explicit ordinal labels in case a provider moves image blocks into a separate message.
- Respect the selected model's supported input modalities.
- Reuse pi's existing non-vision image placeholder behavior instead of creating conflicting fallback mechanisms.

This would be particularly valuable for frontend coding, screenshot comparison, visualization and data analysis.

---

## 3.3. Make live updates mode-aware

Oppi disables streamed tool updates because repeated output can exceed benchmark infrastructure limits.

pi-ipython currently throttles updates to approximately ten per second:

```typescript
const LIVE_UPDATE_INTERVAL_MS = 100;
```

Source: `src/tool/ipython-tool.ts:358–438`.

Throttling is good for interactive usage, but each update can contain another snapshot of the growing output.

### What I measured

I ran a synthetic Cell producing roughly 120 KB over 1.3 seconds in JSON mode.

| Measurement | Result |
|---|---:|
| Live update events | 14 |
| Combined serialized update events | 1,106,895 bytes |
| Final model-facing result | 50,104 bytes |
| Update traffic relative to final result | ~22× |

This is event-stream traffic, **not provider token usage**. Nevertheless, it can affect RPC clients, logging infrastructure, terminal rendering and benchmark environments.

### Recommendation

Introduce a mode-aware policy:

| Mode | Suggested behavior |
|---|---|
| TUI | Keep live updates |
| Print | Disable intermediate updates where unused |
| JSON | Optional or disabled by default |
| RPC | Configurable according to client needs |

Potential configuration:

```json
{
  "liveUpdates": {
    "enabled": "auto",
    "intervalMs": 200,
    "maxBytes": 4096
  }
}
```

The final Cell result should remain unchanged.

Another possibility is sending only the latest few lines for progress updates, rather than repeatedly transmitting almost the entire final output budget.

Related: [#52 — Follow-ups to live Cell output](https://github.com/hiennguyen9874/pi-ipython/issues/52).

---

## 3.4. Improve argument recovery without widespread aliases

Oppi accepts common alternative names:

```text
cmd            → command
timeoutSeconds → timeout
file_path      → path
old_string     → oldText
```

That makes sense for models navigating a collection of JSON tool schemas.

pi-ipython has a different interface. Python already provides useful validation, and the main tool has essentially one parameter.

For example, I verified:

```python
await bash("true", timeoutSeconds=2)
```

Produces:

```text
TypeError: bash() got an unexpected keyword argument 'timeoutSeconds'
```

This is already preferable to silently ignoring the timeout.

### Recommendation

Instead of accepting many aliases, improve targeted error messages:

```text
TypeError: bash() got unexpected argument 'timeoutSeconds'.
Use bash(command, timeout=seconds).
```

For the Pi tool bridge, a failed call could include an actionable recovery instruction:

```text
Tool 'github.get_me' not found.
Did you mean 'github_get_me'?
Use await pi.describe('github_get_me') to inspect its Call contract.
```

Relevant files:

- `src/bridge/pi-tools.ts:79–98`
- `src/bridge/pi-api.ts`
- `src/bridge/tool-search.ts`

This aligns with [#135 — Match Pi tool names loosely](https://github.com/hiennguyen9874/pi-ipython/issues/135).

I would be conservative about automatic correction for tools with external side effects. An exact match should always win, and an ambiguous approximate match must never execute an unintended tool.

---

# 4. Background commands: adopt the lesson, not the implementation

This is where the architectural distinction matters most.

## 4.1. Oppi's approach

Oppi:

1. Starts a fresh shell.
2. Redirects stdout and stderr to a file instead of a pipe.
3. Sends SIGINT to the process group on timeout.
4. Uses Linux `/proc/<pid>/status` to identify processes ignoring SIGINT.
5. Attempts to preserve background processes while killing foreground processes.

Source: [oppi.ts:152–275](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L152-L275).

This is clever for benchmark tasks requiring a server to remain running after the agent exits.

But it is also platform-specific and heuristic. Ignoring SIGINT is not an authoritative declaration that a process should persist.

Oppi's explicit abort path also kills the process group, unlike its timeout path.

## 4.2. pi-ipython already has a better abstraction for most tasks

```python
server = bash("npm run dev", timeout=None)
```

Later:

```python
server.running
server.tail()
server.pid
```

And eventually:

```python
server.kill()
```

pi-ipython provides:

- Managed command handles.
- Foreground completion independent of pipe EOF.
- Process-group containment.
- Orphan cleanup.
- Background-command notices.
- Cancellation semantics.
- Windows-specific process management.
- Command logs with rotation.

The implementation in `runtime/src/rlm/bash.py` is substantially more capable than Oppi's shell wrapper for interactive, persistent sessions.

**I would not replace it with Oppi's implementation.**

## 4.3. The actual gap: premature completion

I verified this scenario in print mode:

```python
h = bash("exec sleep 15", timeout=None)
print(h.pid)
```

The model then returned its final answer.

The command was still alive at that point. Session shutdown subsequently killed it, without another request asking the model to collect the result.

That is the problem documented in [#119 — Running-command notice](https://github.com/hiennguyen9874/pi-ipython/issues/119).

I would prioritize #119 together with [#141 — Waiting rule and Spill-file wording](https://github.com/hiennguyen9874/pi-ipython/issues/141).

The behavior should be:

```text
2 commands are still running:

PID 4210 — npm test — 43s
PID 4211 — npm run build — 39s

This run cannot resume after your final answer.
Await required results or stop unnecessary commands before finishing.
```

## 4.4. Optional persistent services

For genuinely intentional services that must survive the session, consider a separate explicit lifecycle:

```python
service = start_service(
    "npm run dev",
    log="dev-server.log",
    persist=True,
)
```

This should be opt-in, with clear ownership, logging, stop instructions and user-configurable permissions.

I would not make `persist=True` the default for `bash()`.

The distinction should be:

- **Background command:** managed by the current session.
- **Persistent service:** explicitly transferred beyond the session's lifetime.

This would require a separate architectural decision, since it changes the existing containment and cleanup guarantees.

---

# 5. System prompt: what to adopt and what to reject

## 5.1. Do not copy Oppi's system prompt wholesale

Oppi replaces the system prompt with approximately 230 tokens of agent instructions.

Its simplicity is attractive, but it assumes:

- A noninteractive environment.
- A fixed set of tools.
- No user available to answer questions.
- A fresh shell for every call.
- A task that ends when the benchmark is complete.

Those assumptions are not universally valid for pi-ipython.

Replacing pi's prompt would conflict with:

- [ADR 0005 — Extend pi's system prompt instead of replacing it](docs/adr/0005-extend-pi-system-prompt-instead-of-replacing-it.md)
- [ADR 0006 — Append corrections instead of rewriting seen context](docs/adr/0006-append-corrections-instead-of-rewriting-seen-context.md)
- [ADR 0007 — Each prompt rule lives in one layer](docs/adr/0007-each-prompt-rule-lives-in-one-layer.md)

It would also risk losing `SYSTEM.md`, project instructions, skills, extension guidance and user-specific workflows.

The current composition approach is the right one.

## 5.2. Adopt Oppi's principle of moving rules into runtime behavior

The best way to shorten pi-ipython's prompt is not to delete useful instructions. It is to make the corresponding mistakes harder to commit.

| Current prompt responsibility | Potential runtime responsibility |
|---|---|
| Check that replacement occurs exactly once | `edit()` validates matches |
| Verify installation exit code | `pip_install()` raises on failure |
| Do not forget unfinished commands | Running-command notice |
| Locate omitted output | Structured Command log metadata |
| Encode an image as Base64 | `attach_image()` |
| Check command timeout | `BashResult.timed_out` |
| Remember unusual method signatures | `help()` and targeted errors |

This is a better optimization than indiscriminately removing tokens.

## 5.3. Consider an optional prompt profile for autonomous runs

An idea worth testing is an optional profile:

```json
{
  "workflow": {
    "mode": "autonomous"
  }
}
```

For unattended tasks, the additional guidance could emphasize:

- Complete the task without waiting for user interaction when reasonable.
- Verify the result using available evidence.
- Use facts from the task and repository over assumptions.
- Report unresolved limitations rather than claiming success.

This would supplement the current prompt rather than replace it.

For normal interactive sessions, keep the existing behavior.

## 5.4. Test existing compact discovery options before introducing new ones

pi-ipython already has experimental features directly relevant to Oppi's prompt-cost findings:

```json
{
  "piTools": {
    "compact": true,
    "api": true
  }
}
```

These reduce the persistent description footprint and move detailed Call contracts to on-demand discovery.

I would evaluate these existing features under [#132](https://github.com/hiennguyen9874/pi-ipython/issues/132) before designing another discovery interface.

---

# 6. The biggest lesson: build a trajectory-driven optimization loop

I consider this Oppi's most valuable long-term contribution.

The individual changes are relatively straightforward. The harder and more valuable achievement is identifying which changes matter through actual agent behavior.

pi-ipython already has the beginning of this system:

```text
scripts/edit-survey.mjs
```

It collects aggregate measurements including:

- Tool-call errors.
- Python syntax errors.
- Escaping problems.
- Assertion errors.
- File writes.
- Repeated writes to the same literal path.

That is an excellent starting point.

## 6.1. Extend it into a broader trajectory analyzer

I would introduce something like:

```text
scripts/
├── edit-survey.mjs
├── trajectory-survey.mjs
├── eval.mjs
└── eval/
    ├── cases/
    ├── metrics/
    └── reports/
```

The first version can operate entirely on local pi session JSONL files and report aggregate counts, without uploading private source code or conversations.

### Metrics I would collect

| Category | Metric | What it reveals |
|---|---|---|
| Editing | Same-file reread after editing | Missing edit feedback |
| Editing | Repeated write to the same region | Incorrect initial modification |
| Editing | Failed uniqueness assertions | Need for a safe edit helper |
| Shell | Nonzero exits not surfaced | False-success risk |
| Shell | Timeout followed by identical retry | Poor recovery guidance |
| Shell | Handles still running at final answer | Premature completion |
| Shell | Polling and sleep loops | Inadequate waiting behavior |
| Output | Progress-frame characters | Avoidable context consumption |
| Output | Spill-file retrieval frequency | Output budget too small |
| Output | Repeated large identical outputs | Inefficient state usage |
| Output | Nested command/Cell truncation | Poor recovery discoverability |
| Kernel | `NameError` after replacement | State recovery problems |
| Kernel | Recomputed data already available | Underuse of persistent state |
| Bridge | Unknown tool calls | Discovery problems |
| Bridge | Invalid parameters | Incomplete Call contracts |
| Prompt | Description changes across requests | Prompt cache invalidation |
| Images | Multiple unlabeled images | Ambiguous visual context |
| Cost | Cost per successful task | Overall effectiveness |

Some of these can be measured from current session logs. Others, particularly unnoticed shell failures, would require additional structured runtime instrumentation.

It is important to distinguish approximate trajectory heuristics from verified task failures.

## 6.2. Add deterministic scenarios inspired by Oppi

Oppi's `tests/scenarios.py` is especially interesting because it checks both what the model sees and what remains after the agent finishes.

I would add these scenarios to pi-ipython's existing SDK integration tests:

| Scenario | Expected behavior |
|---|---|
| Progress bar with 10,000 frames | Compact presentation; raw data recoverable |
| Command exits 7 while Cell succeeds | Checked execution exposes the failure |
| Command catches SIGTERM and exits 0 | Timeout remains identifiable |
| Command produces 10 MiB | Original Command log remains discoverable |
| Error at beginning and end of long output | Both errors remain available |
| Multiple replacements, last one invalid | No edits written |
| Successful edit | Bounded diff returned |
| Two images in one Cell | Unambiguous image labels |
| Background command in print mode | Running-command notice before completion |
| Long JSON-mode Cell | Bounded update traffic |
| Typo in a tool parameter | Actionable error message |

These tests should use the existing testing seam in `test/harness.ts`, not introduce a parallel testing architecture.

## 6.3. Add real-model evaluations

A faux provider proves what was delivered to the model. It does not prove whether the model makes better decisions.

This is already recognized in:

- [#62 — A/B test the leaner prompt](https://github.com/hiennguyen9874/pi-ipython/issues/62)
- [#63 — Real-provider evaluation harness](https://github.com/hiennguyen9874/pi-ipython/issues/63)

I would promote #63 to a foundational priority.

Suggested evaluation arms:

| Arm | Changes |
|---|---|
| A | Current pi-ipython |
| B | Progress suppression only |
| C | Smaller output budget only |
| D | Safe editing helper with diff |
| E | Structured command outcomes and checked execution |
| F | Combined winning changes |

For each arm, use the same:

- Model and reasoning effort.
- Repository state.
- Task instructions.
- Context window.
- Tool configuration.
- Verification criteria.

Run multiple repetitions and reserve tasks that were not used to design the improvements.

Evaluate:

```text
Task success rate
False-success rate
Cost per successful task
Uncached input tokens
Output tokens
Number of Cells
Wall-clock duration
Repeated file reads
Recovery rate after errors
```

Oppi's own results demonstrate why this matters: improved resolve rates did not necessarily translate into lower cost.

---

# 7. Ideas that could make pi-ipython better than Oppi

These go beyond directly porting Oppi's behavior and leverage the persistent Kernel.

## 7.1. Rich command results with lazy inspection

Instead of returning a large output string every time:

```python
r = await bash("npm test")
r
```

The trailing representation could be concise and useful:

```text
BashResult(exit_code=1, duration=12.4s, lines=8421)

FAIL tests/parser.test.ts
  Expected: 42
  Received: 41

... 8410 lines omitted ...

3 failed, 217 passed
```

Then:

```python
r.search("FAIL", context=5)
r.lines(120, 150)
r.tail(30)
r.check()
```

This gives the model a durable reference to the command output, rather than a large immutable block of conversation text.

It could also address [#120 — Bounded repr for large trailing-expression containers](https://github.com/hiennguyen9874/pi-ipython/issues/120), while keeping raw values intact.

## 7.2. Structured edit results

An edit helper could return a useful object:

```python
change = edit("src/parser.py", old, new)
change
```

```diff
Edited src/parser.py:42

- return parse(value)
+ return parse(value.strip())
```

With optional programmatic access:

```python
change.path
change.diff
change.changed_lines
change.replacements
```

This would let the model compose editing, inspection and verification in the same Cell.

## 7.3. Progressive disclosure for output

Use a smaller default presentation while preserving easy access to the underlying data.

```python
r = await bash("pytest -v")
r
```

Shows a concise outcome.

```python
print(r.output)
```

Shows raw output subject to existing Cell limits.

```python
r.search("FAILED")
```

Shows focused matching sections.

The guiding principle is:

> Keep large data in the Kernel. Send decisions and evidence to the model.

This is a natural extension of pi-ipython's original design.

## 7.4. A lightweight verification helper

For common coding workflows:

```python
results = await verify([
    "npm run typecheck",
    "npm test",
])
```

Potential result:

```text
✓ npm run typecheck   2.4s
✗ npm test           14.1s

1 of 2 checks failed.

FAIL src/parser.test.ts:42
Expected 42, received 41.
```

The helper could collect statuses, preserve handles or results for inspection, and raise or return a structured failure.

I would introduce this only if trajectory evidence shows repeated verification boilerplate or false-success problems. Avoid turning the Kernel into a large collection of specialized agent tools.

---

# 8. What I would explicitly not adopt from Oppi

| Oppi mechanism | Why I would avoid copying it |
|---|---|
| Replacing pi's entire system prompt | Breaks prompt composition and user customization |
| Restoring four model-facing tools | Weakens the single-tool architecture |
| Making all background processes survive | Creates resource leaks and unclear ownership |
| Linux `SigIgn` heuristic | Platform-specific and not a reliable lifecycle contract |
| Disabling all streaming | Degrades interactive TUI experience |
| Reading the entire output file into memory | Worse memory behavior than current bounded buffers |
| Setting exactly 12,000 characters | Not validated for Python REPL workflows |
| Forbidding user questions globally | Inappropriate for interactive sessions |
| Adding many argument aliases | Makes the Python API less predictable |
| Changing compaction based on Oppi | Oppi provides no evidence for such a change |

In particular, I would preserve these existing pi-ipython strengths:

- Persistent Python state across Cells and compaction.
- Explicit Kernel replacement handling.
- Command logs with bounded rotation.
- Background-command notices.
- Python-native concurrency.
- Outline.
- Dynamic Pi tool discovery.
- Prompt cache stability.
- Optional model-driven Collapse.
- The separation between Cell results and Background output.

Oppi does not replace or invalidate any of these concepts.

---

# 9. Recommended implementation roadmap

## Phase 1 — Low-risk improvements

| Priority | Work | Effort |
|---|---|---|
| P0 | Add progress-frame suppression to presentation | Small–medium |
| P0 | Expose `BashResult.timed_out` and reliable success status | Small–medium |
| P0 | Implement Running-command notice — #119 | Medium |
| P0 | Fix waiting and Spill-file guidance — #141 | Small |
| P1 | Improve Spill-file and Command log discoverability | Medium |
| P1 | Reduce JSON-mode live-update traffic | Small–medium |

## Phase 2 — Better editing and verification

| Priority | Work | Effort |
|---|---|---|
| P0 | Safe `edit()` helper with bounded diff — #106/#129 | Medium |
| P1 | Validated multi-replacement editing | Medium |
| P1 | Checked shell execution | Medium |
| P1 | Named image attachment — #51 | Medium |
| P1 | Kernel package installation helper — #130 | Small |

## Phase 3 — Evaluation-driven optimization

| Priority | Work | Effort |
|---|---|---|
| P0 | Real-model evaluation harness — #63 | Large |
| P0 | Extend trajectory survey — #99/#100 | Medium–large |
| P1 | A/B output budgets | Small after harness |
| P1 | A/B editing approaches — #98 | Medium |
| P1 | A/B compact discovery — #132 | Small after harness |
| P2 | Optional autonomous workflow | Medium |
| P2 | Explicit persistent service lifecycle | Large |

I would start the evaluation infrastructure alongside Phase 1 rather than wait for every feature to be implemented.

---

# 10. Final recommendation

If I were maintaining pi-ipython, I would concentrate on five initiatives:

1. **Make editing reliable and self-verifying.** Introduce `edit()` with enforced uniqueness, helpful failure messages and a bounded diff.
2. **Make shell outcomes trustworthy.** Expose structured timeout status, checked execution and direct Command log access.
3. **Reduce output before it enters context.** Suppress progress frames, reconsider output budgets and reduce unnecessary live updates.
4. **Prevent premature task completion.** Implement the Running-command notice and improve mode-specific waiting behavior.
5. **Build a trajectory-driven evaluation framework.** Measure actual behavior and task completion before changing defaults.

The overarching lesson from Oppi is not that a coding harness should have fewer lines of code or a shorter system prompt. It is that **the harness should make the correct next action obvious, make mistakes visible, and minimize the amount of information the model must process to recover.**

pi-ipython has an additional advantage that Oppi lacks: it can retain information, computation and reusable objects outside the conversation context.

That is where I believe its strongest long-term opportunity lies.

---

**Verification:** The three temporary integration probes passed. They covered command outcomes, timeout behavior, editing feedback, progress frames, nested output truncation, image identification, JSON event traffic and Background command shutdown. I did not run a real-model benchmark or reproduce Oppi's leaderboard scores. No repository source files were modified; `oppi.md` remains untouched.

---
