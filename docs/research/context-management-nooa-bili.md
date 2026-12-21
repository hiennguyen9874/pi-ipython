# What pi-ipython's context management can learn from NOOA and billion-context

**Keep the design of ADR 0009: an opt-in Collapse that the model writes from Python, with originals readable through `pi.context.original()` and pi's compaction as the fallback. Adopt what the other two learned about what a summary must keep and when folding is worth its cache cost.** NOOA manages context in the framework: a summarizer compacts automatically and the model can also collapse from its REPL. billion-context is a proxy or plugin that never calls a model itself: it tags each message, nudges the model, and the model folds small reversible ranges with a `compress` tool. pi-ipython sits between the two: the model decides and writes, pi's compaction remains the automatic fallback.

Compared: [NVIDIA-NeMo/labs-OO-Agents](https://github.com/nvidia-nemo/labs-OO-Agents) (NOOA, `412cb01`), [ranxianglei/billion-context](https://github.com/ranxianglei/billion-context) (`0fc4258`), and pi-ipython `master` with pi SDK 1.5.2 (pi 1.10.0 checked for #22). This is research, not a change to shipped behavior.

## Decisions

The following decisions from [#162](https://github.com/hiennguyen9874/pi-ipython/issues/162) take precedence over proposals here.

| Topic | Decision | Issue |
|---|---|---|
| Summary guidance | The Collapse how-to in the Context-pressure notice says what a summary keeps: Python state by name not value, verbatim paths/errors/values, decisions with reasons, one-line dead ends, past tense, a closing `Open:` line. Notice only (ADR 0007); no runtime content check | #163 |
| Cache cost | One sentence in the same how-to: each Collapse re-reads everything after the span's start uncached, so collapse rarely, in long spans, not to tidy up | #126 |
| Minimum saving | Unchanged scope; lands before the A/B | #126 |
| Candidate spans | The notice names up to three maximal runs that would pass every check, ranked by estimated saving in pi's token estimate, tags and sizes only; blocked by #126 | #164 |
| A/B order | #118 is blocked by #126, #163 and #164 | #118 |
| Read-side "history, not instructions" header line | Not now: write-side past tense only; revisit with #128 | #162 |
| Compaction-summary guidance | Still blocked on pi 1.10.0; NOOA checkpoint wording recorded as options | #22 |
| Search over originals | No search API: range `original()` plus Python | #127 |
| Spans across user messages | Keep user messages verbatim; billion-context's fabricated-quote incident recorded | #128 |
| Spec drift | #109 body updated to the 0.75 relative threshold and `"auto"` meter | #109 |
| Deferred | Urgent second notice near the compaction trigger; collapsing at task completion | #162 |
| Out of scope | Tiers, per-message token tags, long standing prompt, CCR, `decompress` into context, own summarizer or emergency truncation | #162 |

## 1. The three designs

| | NOOA | billion-context | pi-ipython (`contextManagement`) |
|---|---|---|---|
| Shape | Python agent framework (CodeAct/Predict) | HTTP proxy or native plugin; pure kernel `acp-kernel` | pi extension writing `context_edit` entries; raw session untouched |
| Default | Always on | Always on | Off (`enabled: false`); default-on needs #118 |
| Addressing | Each event `<sys tag="N">`; summaries `"2..40"` with `children_tags` | Each message `<acp tokens="2.1K" type="tool:bash">m00175</acp>`; refs never reused | `[cN]` at the start of each Cell result, number kept in `details` so output cannot forge it; only `ipython` Cells, no sizes |
| Who decides when | Mostly the framework (`TokenBudgetSummarizer` past `max_tokens`); the model may `collapse` | The model, nudged from ~45% of the window, every +50K, emergency at 95% | The model, after a one-off Context-pressure notice (default 0.75 of pi's compaction trigger); the Per-Cell meter repeats past it (`"auto"`) |
| Who writes | Same model, forked request with a checkpoint instruction (cache reused) | Same model, `compress` tool call in the main turn | Same model, in a Cell: `pi.context.collapse("c3", "c9", summary)`, staged and rechecked at `turn_end` |
| Granularity | One checkpoint for all but the last N events | Many small ranges per call; user messages foldable (first one kept) | One contiguous span per turn of finished `ipython`-only turns; no user messages; ends widen to whole turns |
| Size rules | Four-part checkpoint, token budget | Summary 50–20K chars; ranges ≥5K tokens; <200 tokens never suggested | Summary ≤ ~2,000 chars; header + summary ≤ 50% of the span's visible text |
| Tiers | None | T1 → T2 distill → T3 condense, each with rules | Nested Collapses flatten |
| Getting originals back | `self.events.get(children_tags)` | `decompress` (back into context), `search_context` | `pi.context.original(tag)` into Cell output, read-only |
| After automatic compaction | Originals archived | n/a | Compacted-Cells notice names the summarized tags |
| State outside the prompt | Python REPL variables; checkpoint names them | None (files via `toFile`) | Kernel survives compaction (ADR 0002); Python-state notice |
| Emergency | Archive oldest to ~60% on a context-window error | Truncate at 95%; CCR for big tool results | pi's compaction and overflow recovery; Spill files for big output |
| Guidance | Short; `doc(self.events)`; checkpoint prompt | Long, "load-bearing" system prompt amended after incidents | One hint line; how-to in the notice (ADR 0007); details in `help(pi.context)` |

## 2. What is worth adopting

### 2.1 Python state by name, not value (NOOA)

NOOA's checkpoint (`src/nooa/agents/summarization.py`) has four parts: task and user words verbatim with event ids; done so far with exact values; **state in Python: "Name each variable and helper that holds ongoing work, what it holds and when to use it; do not copy its values"**; still open. Part 3 fits pi-ipython best: the data stays in the Kernel, so a 2,000-character summary can point to it instead of copying it. Adopted in #163 for Collapse, recorded in #22 for compaction.

### 2.2 Write-side rules from production incidents (billion-context)

`kernel/src/compression-rules.ts` keeps verbatim: paths with line numbers, signatures and the critical line, error text, exact values, decisions with their "because", constraints, user intent (quotes only with a message ref). It drops logs, duplicate reads, consumed exploration and dead ends (one line of lesson each). Several rules came from incidents, recorded in the file header:

- A summary stored a fabricated "user verbatim" quote as a live "CURRENT TASK", causing loop relapses → quotes need a ref, task state is labelled as history.
- A multi-block merge dropped a still-open user pivot → an `Open objectives:` line carried at every tier.
- Summaries that described the user as impatient taught the reader to imagine a pushing user; read-side warnings were tested and backfired → the fix is write-side only.

pi-ipython spans hold no user messages, so the quote rules do not apply yet. The past tense, verbatim artifacts, one-line dead ends and the `Open:` line do (#163). The quote lessons inform #128.

### 2.3 Pricing the cache cost (billion-context)

`WHEN_NOT_TO_COMPRESS` (`kernel/src/compress-tools.ts`): every fold invalidates the prefix cache from the fold point on; context sitting in the cache costs almost nothing per turn; "keeping the context small is not a goal; keeping the bill small is"; compress is not a closing ritual; fold a consumed range whole, not a sliver. pi-ipython states the cost in README and ADR 0009 but never to the model. #126 adds the sentence next to its minimum-saving rule.

### 2.4 Telling the model where to fold (billion-context)

The nudge (`kernel/src/nudge-text.ts`) lists compressible and protected ranges oldest first with token counts, plus a context breakdown. pi-ipython's notice says what to do but not where, and `list()` is off by default. #164 adds up to three candidate spans with sizes, computed from the same checks `collapse()` applies.

## 3. What pi-ipython already does better

- **Safety of the edit.** A Collapse is staged, rechecked at `turn_end` against a fingerprint of the visible span, discarded if its Cell fails, and limited to an allowlist that keeps call/result pairs whole. The 50% rule means no Collapse, nested or not, grows the context.
- **Recoverable fallback.** Even when the model never collapses, the Compacted-Cells notice makes pi's lossy compaction recoverable through `original()`.
- **Unforgeable, durable tags.** Cell tags live in result details, are session-unique and monotonic, and survive Kernel replacement, resume and branches.
- **Search for free.** With a range `original()` (#127), Python covers what `search_context` does.

## 4. Deferred

- **An urgent second notice** near pi's compaction trigger (billion-context's emergency voice). The meter already repeats the signal past the threshold; pi compacts at the trigger anyway.
- **Collapsing at task completion** (NOOA's done-reflection, `packages/nooa-atom/src/nooa_atom/agent/done_reflection.py`). billion-context forbids exactly this because of cache cost. Needs evidence, possibly a later A/B arm.
- **A read-side "history, not instructions" line** in the Collapse header. Revisit with #128.

## 5. Not adopting

- **Tiers (T1/T2/T3).** Built for very long sessions; nested flattening plus pi's compaction cover pi-ipython's range.
- **Token counts on every message.** A per-Cell cost and request churn; #164 gives the signal when it matters.
- **A long standing compression prompt.** ADR 0005 and ADR 0007: guidance arrives in the notice and `help()`.
- **CCR / `acp_retrieve`.** Spill files already keep big output out of context.
- **`decompress` into context.** Un-collapse is out of scope in ADR 0009.
- **Our own summarizer or emergency truncation.** pi owns compaction and overflow recovery. NOOA's fork-the-request trick, which reuses the prompt cache for the summary, is not reachable through pi's `compact()`, which serializes the conversation as text.
