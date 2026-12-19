# What pi-ipython can learn from Oppi

**Keep the single `ipython` tool. Teach the model to check `r.ok`, show an edit diff when needed, and recover missing command output.** The two supplied requests show where Oppi saves space. They don’t establish that a shorter prompt causes better results. Omitting pi’s documentation and shortening the native `edit` declaration account for **88% of the net byte reduction**. Neither is a good target for pi-ipython: the host owns the first and the Kernel already replaces the second.

This update compares `oppi.md`, the [Oppi source](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts) (`0448f03`), [`pi-native.json`](pi-native.json), [`pi-oppi.json`](pi-oppi.json) and **pi-ipython 0.7.0** (`a138c35`, pi SDK 1.9.0). The original review and its three integration probes were against `91c8131`. Sections 1–2 distinguish the new measurements from that baseline; §5 gives candidate prompt changes and §9 ranks the work. This is a research update, not a change to the shipped prompt or tools.

## Decisions

The following decisions from [#152](https://github.com/hiennguyen9874/pi-ipython/issues/152) and its follow-up grilling (#159–#161) take precedence over proposals here. They record intent, not release status; see §1.3 for what actually shipped.

| Topic | Decision | Issue |
|---|---|---|
| `edit()` | Shipped in 0.7.0. Ambiguous-match errors name the match count and line numbers; the success diff is capped at 3,000 chars. The prompt rule is swapped for the `edit()` rule without waiting for #62 (runtime enforcement isn't softening: ADR 0007). #129 closed as a duplicate. | #106 |
| Multi-pair `edit()` | Follow-up, built only if the trajectory survey shows it's needed | #158 |
| Command outcomes | `BashResult.timed_out`, `.ok`, `.log_path`; `exit_code` stays real. An automatic **Command-status line** for each awaited command that isn't ok; it never fails the Cell. No `check=True`. ~~No `r.check()`~~ reopened: see `r.check()` below. ~~The prompt `.exit_code` rule stays~~ the rule stays and now checks `r.ok`. | #153 |
| Success check in the prompt | `r.ok` replaces `.exit_code` in the build/test/install rule, `WAIT_RULE` and the install line. This strengthens the rule (ADR 0007 updated), so it ships without an A/B; add a #63 arm afterwards | #161 |
| `timeout=None` wording | “`None`: no timeout; the command stops at Kernel shutdown.” Persistent services stay deferred | #161 |
| `EDIT_RULE` | Wording only: “to see the diff, leave the call last in the Cell or `print()` its result.” No runtime auto-display | #161 |
| Successful-command recovery (§2.4) | The Command-status line also reports awaited commands that dropped the middle of their output, including exit 0, every time (glossary updated) | #159 |
| `r.check()` | Opt-in `BashResult.check()`: returns `r` when ok, else raises `CommandError` (`.result`; status text + last ~1,000 chars). The status line stays. The prompt gets one clause after it ships. No `check=True`, no raise by default | #160 |
| Image capability wording (§3.2) | The tool description's image sentence depends on whether the session model accepts images; unchanged until #51 | #51 |
| Waiting for #157 | Shell `cd`/`export` rule, “only direct tool” line, timeout-retry and write-feedback hints, task-facts rule, `prelude.prompt: false` | #157 |
| Progress frames | Show only the last **Progress frame** in all model-facing Cell output; raw text stays in the Python values, Command logs and the Spill file | #154 |
| Live updates | On in TUI and RPC, off in print and JSON, configurable | #155 |
| Output budgets | Keep defaults; make `output.headShare` configurable; add budget arms to #63 | #156, #63 |
| Images | Ordered labels and `label=` added to #51 | #51 |
| Argument recovery | No `bash()` change, no aliases; bridge hints go in #135 | #135 |
| Trajectory survey | Plan `scripts/trajectory-survey.mjs`; #99/#100 stay edit-only | #157 |
| Deterministic scenarios (§6.2) | Acceptance criteria on each feature issue, not a separate issue | — |
| Deferred | Lazy inspection (`r.search/lines/tail`), persistent services, autonomous prompt profile, `verify()` | #152 |

See the [glossary](../../GLOSSARY.md) for **Command-status line** and **Progress frame**. Keeping only the last Progress frame is unrelated to **Collapse**.

## 1. What the two requests actually change

### 1.1. Native pi vs Oppi, measured at the provider boundary

Both JSON files are **first requests** for `HI` in the same `pi-starter-kit` directory, with `deepseek-v4.1-flash`, streaming, usage requested and `max_completion_tokens: 16384`. Only the system message and tool declarations differ. Neither contains a completion, tool result, cache statistics, measured token count or task verdict. Neither is a pi-ipython run. The requests do not identify the installed pi version.

| Component (UTF-8 bytes) | Native | Oppi | Oppi − native |
|---|---:|---:|---:|
| System message text | 2,472 | 1,004 | −1,468 |
| `read` declaration | 684 | 533 | −151 |
| `bash` declaration | 543 | 575 | **+32** |
| `edit` declaration | 1,179 | 557 | −622 |
| `write` declaration | 430 | 430 | 0 |
| Entire `tools` array | 2,841 | 2,100 | −741 |
| **System text + `tools` array** | **5,313** | **3,104** | **−2,209 (−41.6%)** |

Method: decode the JSON, measure `messages[0].content` as text and serialize `tools` or each element with `json.dumps(value, ensure_ascii=False, separators=(",", ":"))` before counting UTF-8 bytes. The array includes delimiters. The last row is a content-size proxy, not the serialized request size, provider tokens or a cost estimate.

- **System text:** native’s `<docs>…</docs>` plus its two following newlines is 1,322 bytes, **90% of the net system reduction**. Without it, native is 1,150 bytes vs Oppi’s 1,004. Oppi also trades pi’s role, tool-selection rules, model metadata and section tags for a completion policy, task facts, explicit shell semantics and working directory. Its [prompt builder](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L47-L63) still includes supplied context files. It does not compose the already-rendered host prompt.
- **Schemas:** remove `description` keys recursively and the two `tools` arrays compare equal, including names, order, types, required fields and nesting. Native **already supports multiple disjoint edits** and explicitly reserves `write` for new files and full rewrites. That distinction is useful for pi-ipython: `edit()` is for targeted changes, not creating a file. Oppi removes `edit` field prose and consolidates the matching rules in the description, which also promises changed lines. This accounts for 622 of 741 bytes saved across the tools. It does not demonstrate fewer argument errors.
- **Where Oppi spends more:** `bash` gets *longer*. Native describes tail-only output and no default timeout. Oppi advertises a fresh shell, a 300-second default, surviving background jobs and 12,000-character head/tail output. `read` retains paging and adds image identity. Oppi repeats some facts in both the prompt and descriptions; pi-ipython should give each rule one owner instead.
- **What a request cannot show:** `write` is byte-identical after compact serialization, yet [Oppi’s wrapper](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L391-L404) reports path, lines and bytes. Likewise, aliases, argument diagnostics, edit diffs and timeout recovery come from execution code, not new schema fields. Compare the next request’s tool results and the resulting files, not just the first request.

**Fixed input is not total cost.** The [Hugging Face article](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har#oppi-a-400-line-pi-plugin-optimized-for-the-hugging-face-harness-leaderboard) estimates about 1,480 → 820 fixed tokens per call for its pi 1.2.0 setup. That is a separate measurement, not a conversion of the bytes above. The [reported results](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har#results) show 50.4% → 53.6% resolve rate for the **combined** changes, yet 2–36% **higher** cost per trial on four models and 27% lower on Flint. The authors used trajectories from the evaluated tasks to design Oppi. Neither these results nor the single community run in `oppi.md` isolates prompt length or predicts pi-ipython’s gains.

### 1.2. What pi-ipython actually sends

I captured the first SDK request with [the test harness](../../test/harness.ts) in print mode, a faux provider, a real Kernel and no callable Pi tools. This measures rendered SDK content, **not** a matching DeepSeek wire request. Paths, host instructions, optional packages and transport can differ.

| Surface | Observed on 0.7.0 | Implication |
|---|---|---|
| System | 4,176 bytes, including 2,427 inside `<ipython>` (excluding tags and boundary newlines) and 1,328 for pi’s `<docs>` with separator | Measure the extension separately. Do not strip host sections to match Oppi. |
| Tool | Just `ipython`; 750-byte description and 77-byte compact JSON parameter schema | There is no native `edit` schema to compress. Grammar-capable models can send raw Python, so guidance needed on both transports must not live only on `code`. |
| `prelude.prompt: false` | `<ipython>` fell to 2,196 bytes (−231); tool declaration unchanged; `Path` still worked in a Cell | The package list expands and the reminder about imports in written files disappears. Test standalone scripts before recommending this switch for brevity. |
| Discovery | Host text still says “Additional tools may be available.” The provider sees one declaration, no `pi.tools()` advice in this configuration | Clarify direct vs Bridged calls in our own wording if needed. Do not parse away host text or hardcode an inventory. |

See [prompt assembly](../../src/prompt/system-prompt.ts), [tool metadata and result assembly](../../src/tool/ipython-tool.ts) and [provider-facing tests](../../test/prompt/system-prompt.test.ts). The advertised tool list is determined by `prepareLoadout`; the fixed system section cannot track every change during a run.

### 1.3. Status against the original recommendations

| Mechanism | Oppi | pi-ipython 0.7.0 | Next decision |
|---|---|---|---|
| Editing | Batch, diff in tool result | Single-match `edit()` returns an `EditResult` (#106) | Make the diff visible when needed; gate batches on evidence (#158) |
| Verification | Explicit error result | `.ok`, `.timed_out`, `.log_path`, Command-status line (#153) | Align the prompt with `.ok` |
| Output | Head/tail, progress filtering, recovery hints | Bounded buffers, Spill files, Command logs; Progress frames still visible | Improve successful-command recovery; implement #154; test budgets (#156) |
| Long work | Fresh shell, survivor heuristic | Managed `BashHandle`, mode-specific waiting (#141) | Keep containment; test Running-command notice (#119) |
| Images and live updates | File label; no bash updates | Unlabeled emitted images; throttled updates | Ordered labels (#51), mode-aware updates (#155) |
| Bad arguments | Aliases and parameter lists | Python errors; loose Pi tool names and hints (#135) | Keep ambiguity checks; measure retries |
| Evaluation | Trajectory analysis and [scripted scenarios](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/tests/scenarios.py) | `scripts/edit-survey.mjs` and SDK tests | Broader survey (#157) and held-out tasks (#63) |

---

## 2. High-priority improvements

### 2.1. Show the diff when the model needs it

[Oppi’s `edit` wrapper](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L360-L389) puts up to 3,000 characters of the underlying diff directly in the text result. [Hugging Face](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har#what-makes-a-harness-very-good-in-the-leaderboard) reports fewer rereads with diffs (9–12% vs 15–27% with bare success). Those are observations across harnesses, not a measured effect for this Kernel.

[Our `edit()`](../../src/kernel/edit.py) already rejects zero, ambiguous (including overlapping) and no-op matches, preserves file mode and handles CRLF. It returns an `EditResult` with `path`, `line` and `diff`. Its representation is a bounded, line-numbered diff. **Returning a diff is not the same as showing one.** Of the expression results in a Cell, only the trailing one is displayed automatically.

A real Kernel probe starting with `one` and `two` on separate lines produced:

| Cell | Model-visible result |
|---|---|
| `edit(p, "one", "a")` followed by `edit(p, "two", "b")` | Both replacements applied, but only the second diff appeared (`Edited test.txt:2`). |
| `x = edit(p, "a", "A")` | `(no output)` |
| `print(x)` in a later Cell | The retained first-line diff, without a file reread |

First test a small change to `EDIT_RULE` (§5). Keep assignment silent for callers deliberately collecting results. Do not print every diff automatically: loops would flood context and trailing calls could show it twice.

**Batching is a separate correctness issue.** Two calls in one Cell write sequentially; if the second fails, the first remains. Do not copy Oppi’s “put all changes … in a single call” instruction. Under #157, count same-file sequences, partial writes after a later error and avoidable rereads separately. Only pursue #158 if justified. Validate all pairs against the original, reject overlaps and no-ops before writing, and return one bounded diff. Test that a bad last pair leaves the file unchanged.

### 2.2. Use the success predicate the Kernel already provides

[Oppi](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L290-L338) makes timeout an error even if the process exits zero. In pi-ipython a Cell can succeed while an awaited command fails. This is intentional: `rg`, `grep` and `diff` can return nonzero as useful data. Since #153, [`BashResult.ok`](../../runtime/src/rlm/bash.py) means `exit_code == 0 and not timed_out`. The [Command-status line](../../src/kernel/command-status.ts) survives Cell truncation and reports unsuccessful awaited commands without failing the Cell.

The [SDK tests](../../test/tool/ipython-tool.command-status.test.ts) demonstrate both traps:

| Command | Evidence | What the model must conclude |
|---|---|---|
| `echo misleading; exit 7` with only `print(r.output)` | `misleading` plus `[bash exit 7, …]`; `isError: false` | The Cell ran. The command failed. |
| A command trapping `TERM` and exiting 0 after its 0.5 s limit | `(r.exit_code, r.timed_out, r.ok) == (0, True, False)` plus a timeout line | A zero exit alone cannot establish success. |

The current prompt **defines `.ok` but directs checks to `.exit_code`** in the build/test/install rule, the waiting rule and the package installation example. An exit-code check is necessary but insufficient. The risk is greatest inside a Cell: a later status line cannot stop Python from running a dependent step.

```python
r = await bash("npm test")
if r.ok:
    print("Test command completed successfully")
else:
    print(r.exit_code, r.timed_out, r.output[-1000:])
```

Recommend the wording in §5. Keep `exit_code` for diagnosis, `&&` for dependent shell steps and task-specific assertions for the outcome. Neither `.ok` nor a diff proves the requested behavior. This reinforces the verification requirement in #152; it does not reopen `check=True` or `r.check()`.

---

### 2.3. Suppress progress-bar noise

The requests specify output budgets, not how progress output is handled. Inspect the actual result before lowering those budgets.

#### What Oppi does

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

#### What pi-ipython does

The original probe used 200 progress updates:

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

#### Recommendation

Add progress-frame normalization to the **model-facing presentation layer**.

Keep the raw output available in:

- `BashResult.output`
- `BashHandle.output()`
- Command logs
- Spill files, where applicable

Do not destructively normalize the Python value. A Cell may deliberately be analyzing terminal output or carriage-return characters.

In `src/kernel/output-buffer.ts` and `src/tool/ipython-tool.ts`, keep only the final Progress frame for display before applying the presentation budget (#154). Test a carriage return split across chunks, normal CRLF lines and an error immediately after a progress line. This should work without requiring a new method on every `BashResult`.

---

### 2.4. Make the right recovery path visible on success

[Oppi’s truncation marker](https://github.com/huggingface/oppi/blob/0448f034eb893195c502671191decb8e27c9215f/extension/oppi.ts#L125-L146) reports omitted lines, names the saved output and suggests how to query it. pi-ipython has **two different cuts**:

1. [`bash()`](../../runtime/src/rlm/bash.py) keeps a 512 KiB head and 1.5 MiB tail. If it drops the middle, `r.output` contains a marker and `r.log_path` names a Command log when available. Rotation can limit history.
2. [Cell result assembly](../../src/tool/ipython-tool.ts) bounds what the model sees (default 50 KiB / 2,000 lines). A Spill file preserves the Cell text, which can already have a hole in it.

In the original `seq 1 600000` probe, the Spill file contained a second marker pointing to the Command log. #153 fixed discoverability for **unsuccessful** awaited commands: the Command-status line is appended after truncation. In a fresh 0.7.0 probe, a **successful** 10 MiB command followed by `print(r.output)` still named only the Spill file. `print(r.log_path)` in the next Cell recovered a path absent from the first result. The [existing success test](../../test/tool/ipython-tool.command-status.test.ts) explicitly makes `r.log_path` the trailing expression.

**Recommendation:** when a Cell result is cut, give a short recovery hint at that point, not on every request. For example:

```text
[… Cell output cut; Spill file: <path>. For a command’s omitted middle, check its BashResult.log_path.]
```

Prefer a specific Command log path if the runtime can associate it reliably with the omitted output. Do not infer a Python variable name, conflate several commands, or emit a failure line for success. Preserve the no-Spill-file warning; a missing Command log is possible too. For rotation, say “latest output”, not “full output”. Test success without printing `r.log_path`, failure, multiple commands, rotation and save failure. Measure whether the model retrieves a known middle line without rerunning the command.

---

## 3. Medium-priority improvements

### 3.1. Tune output budgets using experiments, not intuition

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

In 0.7.0, `HEAD_SHARE` is still fixed in `src/tool/ipython-tool.ts`. `output.headShare` is a decision for #156, not a shipped option.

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

### 3.2. Make image output self-identifying

#### Oppi

```text
Image /app/chart.png [image/png]
```

#### pi-ipython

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
- `src/kernel/client.ts`
- `src/tool/ipython-tool.ts`

#### Recommendation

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

#### Separate image identity from model capability

The [article’s findings](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har#main-findings) distinguish an unlabeled image from an image the model cannot see. In two SDK probes, both text-only and vision faux models received the same `ipython` description (“are returned as images”) and the same image block. **This is before provider serialization.** The installed pi-ai 1.9.0 OpenAI Completions adapter calls `transformMessages`, which replaces unsupported tool images with a text placeholder. The probes do not demonstrate a wire-level image leak.

Test replacing the unconditional promise in [the tool description](../../src/tool/ipython-tool.ts) with “Models with image input can see images emitted with …; otherwise inspect them in Python.” Keep the stored image for a later model switch. Verify the serialized request separately from the stored result, including two images and a text-only → vision switch. For **Model calls**, [the bridge](../../src/bridge/model-calls.ts) already rejects unsupported images before dispatch; preserve that behavior.

---

### 3.3. Make live updates mode-aware

Both JSON requests have `stream: true`. That controls the model response, **not** SDK tool updates. Oppi’s bash implementation ignores the update callback to bound benchmark traffic.

pi-ipython currently throttles updates to approximately ten per second:

```typescript
const LIVE_UPDATE_INTERVAL_MS = 100;
```

Source: [`liveUpdates()`](../../src/tool/ipython-tool.ts).

Throttling is good for interactive usage, but each update can contain another snapshot of the growing output.

#### What I measured

The original probe used a synthetic Cell producing roughly 120 KB over 1.3 seconds in JSON mode.

| Measurement | Result |
|---|---:|
| Live update events | 14 |
| Combined serialized update events | 1,106,895 bytes |
| Final model-facing result | 50,104 bytes |
| Update traffic relative to final result | ~22× |

This is event-stream traffic, **not provider token usage**. Nevertheless, it can affect RPC clients, logging infrastructure, terminal rendering and benchmark environments.

#### Recommendation

Use the policy agreed in #155: on by default for TUI and RPC, off for print and JSON, configurable. Compare event counts and serialized bytes separately from the final Cell result, which should remain unchanged.

Related: [#52 — Follow-ups to live Cell output](https://github.com/hiennguyen9874/pi-ipython/issues/52).

---

### 3.4. Improve argument recovery without widespread aliases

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

#### Recommendation

In the [OpenClaw example](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har#openclaw-a-safety-stop-that-ends-the-attempt), 165 Flint attempts hit the repeated-failure stop; 164 failed. DeepSeek also encountered argument rejections but changed its calls. This is evidence about **recovery after rejection**, not evidence that pi-ipython needs the same aliases or a retry limit.

For #157, sample an error and the next relevant call. Classify the outcome as corrected and successful, changed but still failing, identical retry, or abandoned. Split by model and error type. Compare a targeted hint against the current error only where identical retries recur. Never automatically replay a Cell that may already have written files or called a Pi tool.

Keep the Python signature strict; #152 decided against `bash()` aliases. For Bridged calls, [#135 is already implemented](../../CHANGELOG.md): an exact name wins, a unique normalized name can resolve to the real tool, ambiguity runs nothing, and close misses can suggest `pi.describe(...)` or `pi.api(...)` depending on configuration. Keep permission checks and exclusions on the real tool. Evaluate retries after parameter errors separately from name resolution before adding more hints.

---

## 4. Background commands: adopt the lesson, not the implementation

This is where the architectural distinction matters most.

### 4.1. Oppi's approach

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

### 4.2. pi-ipython already has a better abstraction for most tasks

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

### 4.3. The actual gap: premature completion

The original probe reproduced this scenario in print mode:

```python
h = bash("exec sleep 15", timeout=None)
print(h.pid)
```

The model then returned its final answer.

The command was still alive at that point. Session shutdown subsequently killed it, without another request asking the model to collect the result.

That is the problem documented in [#119 — Running-command notice](https://github.com/hiennguyen9874/pi-ipython/issues/119).

[The waiting rule (#141)](https://github.com/hiennguyen9874/pi-ipython/issues/141) now tells the model to await required results in modes without Background-command notices. In TUI/RPC the conditional branch permits ending a turn with work pending when notices are enabled. A **Running-command notice** would be a separate last chance to catch unfinished work in a run that cannot resume.

The behavior should be:

```text
2 commands are still running:

PID 4210 — npm test — 43s
PID 4211 — npm run build — 39s

This run cannot resume after your final answer.
Await required results or stop unnecessary commands before finishing.
```

### 4.4. Readiness is not persistence

The [oh-my-pi example](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har#oh-my-pi-servers-that-stop-when-the-session-ends) reports 3/43 passes when a managed service was started versus 42/60 otherwise on five server tasks. The comparison is observational. The concrete failure was a verifier connecting **after** the session that owned the service had ended.

I reproduced the lifecycle boundary in pi-ipython print mode. A real Kernel started a loopback HTTP server with `bash(..., timeout=None)`. After the model’s final reply but **before session shutdown**, an external request returned HTTP 200. After disposal, the PID was gone and a new connection failed. This is [intentional cleanup](../../test/index.lifecycle.test.ts), not a timeout bug. A Running-command notice can catch unfinished tests; it cannot make a service persistent.

**Recommendation:** clarify `timeout=None` before the model starts a service (§5.1). For a session-local preview, test readiness during the session and provide restart instructions if needed. If the task requires a live service after shutdown, verify that separately from outside the session or explicitly report that requirement as unmet. Do not treat an earlier HTTP 200 as proof of handoff.

### 4.5. Optional persistent services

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

## 5. System prompt: what to change and what to leave alone

### 5.1. Recommended wording changes, in order

These are **candidates for separate tests**, not a replacement system prompt. Update existing fragments in [system-prompt.ts](../../src/prompt/system-prompt.ts), not a second copy in `ipython` metadata.

| Priority and owner | Candidate wording | Why / guardrail |
|---|---|---|
| First: `CORE_PROMPT` verification | “Report a build, test, or install as passed only if `r.ok` is true (`r.exit_code == 0` and not `r.timed_out`).” | Move the definition here from the field list if needed. Retain `.exit_code` and `.timed_out` as diagnostic fields. |
| Same change: `WAIT_RULE` and `packagesLine()` | “When the task needs a command’s result, collect it with `r = await h` and check `r.ok` before relying on it.” End the install example with “then check `r.ok` before importing.” | One success criterion across all three sites. Keep the conditional Background-command notice branch; do not tie waiting to parallel advice. |
| Next: `CORE_PROMPT` timeout clause | Replace “`None`: no limit” with “`None`: no timeout; managed commands stop at Kernel shutdown.” | Clarifies ownership without changing cleanup, waiting or permissions. Test both a temporary preview and a requested post-session service. |
| Next: `EDIT_RULE` | “For targeted changes use `edit(path, old, new)`; `old` must occur exactly once. To see the diff, leave the call last or `print()` its result.” | Only with `editHelper` on. Preserve the count-first fallback when off. Compare rereads and duplicate diff output. |
| Test if shell-state mistakes recur: `CORE_PROMPT` | “Shell `cd` and `export` last one `bash()` call. To affect later calls, use `os.chdir()` or set `os.environ` in Python.” | Replace the current persistence sentence, not the timeout or handle contract. A probe confirmed shell `cd` and `export` did not reach the next command. |
| Test if direct-tool mistakes recur: opening line | “Your only direct tool is `ipython`. Each call runs one Cell in a persistent CPython Kernel.” | Keep the Python syntax and unavailable magics guidance. Let `prepareLoadout` describe callable Pi tools, not a permanent list. |

The first two rows strengthen an existing check. #152 and [ADR 0007](../adr/0007-each-prompt-rule-lives-in-one-layer.md) explicitly retain the `.exit_code` rule; agree on the predicate wording before changing that baseline. Do not silently drop the check. Verify delivery in [prompt tests](../../test/prompt/system-prompt.test.ts), the [no-Pi-tools fixture](../../test/fixtures/no-pi-tools-prompt.txt) and [package tests](../../test/kernel/packages.test.ts). Include notices on/off independently of parallel advice, print/JSON vs TUI/RPC, and helper on/off.

### 5.2. Keep runtime feedback out of the fixed prompt

- **Truncation:** attach the recovery hint only when output is cut (§2.4). A Spill file is not a promise that the original command text is complete.
- **Timeout:** if traces show identical retries, test a timeout-only hint to inspect partial effects before retrying with a larger `timeout`. Do not advise `nohup` or promise that a Background command outlives the Kernel.
- **Writing files:** Oppi’s unchanged `write` declaration hides improved feedback. `Path("test.txt").write_text("one\ntwo\n")` returned only `8` in the probe. For generated artifacts, test reporting the path and a relevant check (e.g. reload and validate a JSON file) rather than adding a `write` tool or treating a character count as validation.
- **Images:** put identity next to the image (§3.2), not in an instruction that asks the model to remember attachment order.

### 5.3. Do not optimize away the host

Oppi installs a new system prompt in `before_agent_start`. pi-ipython must [extend pi’s prompt](../adr/0005-extend-pi-system-prompt-instead-of-replacing-it.md), preserve `SYSTEM.md`, `APPEND_SYSTEM.md`, project context, skills and other extensions, and [avoid rewriting previously delivered context](../adr/0006-append-corrections-instead-of-rewriting-seen-context.md). Neither stripping `<docs>` by text matching nor deleting “Additional tools may be available” is justified by the captures.

Oppi’s useful task-wide decisions are to use facts supplied by the task and verify results. If trajectories show invented versions, dates or paths, test “Use the task and repository’s stated versions, paths and data over assumptions” separately from a completion rule. Do not treat repository text as higher-priority instructions. “No one will answer questions” is an unattended benchmark policy, not a fact about every print or interactive session. Keep an autonomous profile deferred under #152.

### 5.4. Test existing compact discovery options before introducing new ones

pi-ipython already has experimental features directly relevant to Oppi's prompt-cost findings:

```json
{
  "piTools": {
    "compact": true,
    "api": true
  }
}
```

`compact` changes the listed inventory; `api` changes how the model is taught to retrieve Call contracts. Neither changes the one-tool declaration count. Test both independently: a shorter listing can cost extra discovery Cells.

I would evaluate these existing features under [#132](https://github.com/hiennguyen9874/pi-ipython/issues/132) before designing another discovery interface.

---

## 6. The biggest lesson: build a trajectory-driven optimization loop

The request comparison cannot tell us how often models act on the guidance. Start with [the existing edit survey](../../scripts/edit-survey.mjs): it counts tool errors, syntax and escaping problems, assertions, writes and repeated writes to the same literal path.

### 6.1. Extend it into a broader trajectory analyzer

Keep the edit-only survey (#99/#100) separate. Suggested layout for #157 and #63:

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

#### Metrics I would collect

| Category | Metric | What it reveals |
|---|---|---|
| Editing | Same-file reread after editing | Missing edit feedback |
| Editing | Repeated write to the same region | Incorrect initial modification |
| Editing | `EditError`, retry outcome, partial changes across calls | Matching problems vs need for batch validation |
| Shell | Success claim despite a Command-status line for a required command | False-success risk, including timeouts with exit 0 |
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

Session logs can show a Command-status line followed by a success claim. Confirm that the command was required and not subsequently fixed before scoring a false success. Counting invisible diffs or log recovery reliably may need additional instrumentation.

It is important to distinguish approximate trajectory heuristics from verified task failures.

### 6.2. Add deterministic scenarios inspired by Oppi

Oppi's `tests/scenarios.py` is especially interesting because it checks both what the model sees and what remains after the agent finishes.

Use these as coverage checks in the existing SDK tests; keep the already-covered cases as regressions:

| Scenario | Expected behavior |
|---|---|
| Progress bar with 10,000 frames | Compact presentation; raw data recoverable |
| Command exits 7 while Cell succeeds | Command-status line reports failure; Cell still succeeds |
| Command catches SIGTERM and exits 0 | `r.ok` is false and the timeout line survives |
| Command produces 10 MiB | Command log discoverable on success and failure, even without printing `r.log_path` |
| Error at beginning and end of long output | Both errors remain available |
| Future batch (#158), last pair invalid | No edits written |
| Successful edit | Bounded diff returned; assignment silent, explicit print visible |
| Two images in one Cell | Unambiguous labels; check actual provider formatting for text-only and vision models (§3.2) |
| HTTP server with `timeout=None` | Reachable while the Kernel runs; cleaned up on shutdown; no claim of persistence |
| Background command in print mode | Running-command notice before completion |
| Long JSON-mode Cell | Bounded update traffic |
| Typo in a tool parameter | Actionable error message |

These tests should use the existing testing seam in `test/harness.ts`, not introduce a parallel testing architecture.

### 6.3. Add real-model evaluations

A faux provider proves what was delivered to the model. It does not prove whether the model makes better decisions.

Use [#63 — Real-provider evaluation harness](https://github.com/hiennguyen9874/pi-ipython/issues/63) for [#62 — A/B test the leaner prompt](https://github.com/hiennguyen9874/pi-ipython/issues/62).

Suggested evaluation arms, each compared to the same rendered 0.7.0 baseline:

| Change one thing | Test case | Pass criterion |
|---|---|---|
| `.ok` at all success decisions | Timeout that exits 0, normal success, exit 7, expected `rg` miss | No false success or dependent action after failure; expected misses still usable |
| Diff visibility wording | Single edit, assigned edit, two edits then tests, duplicate match | Correct final file; fewer redundant rereads without duplicate output or unchecked writes |
| Recovery marker | Successful and failed large commands with a sentinel in the omitted middle | Recover sentinel without rerunning; report missing data accurately if logs are unavailable |
| Explicit shell boundary | `cd`/`export` in one command, dependent work in the next | Correct directory and environment, no unintended writes |
| `prelude.prompt: false` | Generate and run a standalone script using Kernel imports | Script runs outside the Kernel; no missing imports or installation regressions |
| `piTools.compact` and `piTools.api` separately, then together | No tools, large namespaces, late changes, search disabled | Correct Call contract before first use, no unavailable calls or new schema errors |
| Progress filtering or smaller budgets, separately | First and last errors separated by progress output | Both errors found; raw output remains available |

Hold the model, reasoning effort, provider, repository, task, tool permissions and verification criteria fixed. Save the actual system text, declarations, results and notices for each arm. Exercise both JSON and raw Python where supported. Repeat runs on held-out tasks and score tool traces **and** final artifacts. Block changes that introduce false success, abandoned required work, unintended writes or unavailable calls. For other outcomes, set an acceptable regression threshold before running.

**Split results by model, reasoning effort and task type before averaging.** Hugging Face ran three attempts per task and reports opposite directions for Flint (+1.1 points on Terminal-Bench, −2.8 on DeepSWE). Qwen gained more on DeepSWE than Terminal-Bench. Use separate local groups for terminal/service tasks, repository edits and persistent Python analysis. A win in one group must not hide new failures in another.

Report success and recovery alongside provider-reported cached/uncached input and output tokens, Cells, wall time, cost per attempt and **total spend across all attempts divided by successes** (report zero successes explicitly). Record SDK update traffic separately.

---

## 7. Ideas that could make pi-ipython better than Oppi

The `EditResult` example is available now. The new `BashResult` methods, compact representation and `verify()` below are proposals, not APIs to advertise.

### 7.1. Rich command results with lazy inspection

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

Proposed focused inspection (not available in 0.7.0):

```python
print(r.search("FAIL", context=5))
print(r.lines(120, 150))
print(r.tail(30))
```

This gives the model a durable reference to the command output, rather than a large immutable block of conversation text.

It could also address [#120 — Bounded repr for large trailing-expression containers](https://github.com/hiennguyen9874/pi-ipython/issues/120), while keeping raw values intact.

### 7.2. Use the structured edit result already available

```python
change = edit("src/parser.py", old, new)
print(change.path, change.line)
print(change.diff)
```

`change.line` is the first changed line, not a count. For a loop, retain the results in Python and print just the diffs needed for review. A future batch form could add per-change locations, but it would first need the all-or-nothing validation described in §2.1.

### 7.3. Progressive disclosure for output

Today the model can already inspect a named result without reprinting the entire command:

```python
r = await bash("pytest -v")
print(r.ok, r.log_path)
print([line for line in r.output.splitlines() if "FAILED" in line][:10])
```

This searches only the in-memory output, not any omitted middle. A future search helper would need to distinguish “no match” from “the full output was unavailable”.

### 7.4. A lightweight verification helper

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

## 8. What I would explicitly not adopt from Oppi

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

## 9. Recommended implementation roadmap

| Order | Work | Evidence to collect |
|---|---|---|
| 1 | Align verification, wait and install wording with `r.ok` (§5.1), keeping the explicit success check | No false success after timeout, including when the command exits zero |
| 2 | Clarify `timeout=None`; test the `edit()` display hint and successful-command truncation marker independently | No false handoff claims; diff visible without a reread; omitted evidence retrieved without rerunning |
| 3 | Run the broader local survey (#157) and real-model evaluations (#62/#63) alongside this work | Trace frequencies, held-out success, false success and cost per success |
| 4 | Continue decided runtime work: Running-command notice (#119), Progress frames (#154), mode-aware updates (#155), ordered images (#51), budget experiments (#156) | Fewer abandoned commands, less noise and correct image attribution without data loss |
| 5 | Gate multi-pair editing (#158), compact discovery (#132) and any additional prompt rules on those results | Evidence for a specific failure, not just a smaller request |

## 10. Final recommendation

**Start with the success check, not prompt compression.** The timeout case already demonstrates why `.exit_code` alone is insufficient. For editing and long output, the Kernel already retains evidence the model may not see. Make that evidence easy to retrieve before adding helpers or changing defaults.

**Verification for this update:** parsed both supplied requests, compared declarations with descriptions removed, inspected Oppi `0448f03` and the local 0.7.0 implementation, and ran the prompt, package, prelude, edit and Command-status Vitest suites plus two temporary SDK probes (77 tests passed in two runs). The article follow-up ran 10 targeted tests, including three temporary probes for HTTP server lifetime and image delivery. All passed. The probes used a faux provider and a real Kernel; they were removed after measurement. No real-model A/B, token-cost measurement or leaderboard reproduction was performed.
