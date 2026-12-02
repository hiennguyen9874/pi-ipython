# Edit and escaping survey: three machines

Source: `scripts/edit-survey.mjs --json`, run on three machines:

- `survey-dea8d7362d48.json`
- `survey-e81582aae631.json`
- `survey-hiennx-hp-zbook.json`

The numbers below were computed by code from the aggregate rows. I did not read the files by hand.

## Scope

| machine | session files | sessions with tool results | tool results | period |
|---|---:|---:|---:|---|
| dea8d7362d48 | 1,582 | 1,342 | 47,186 | 2026-05-08 .. 2026-12-02 |
| e81582aae631 | 807 | 707 | 20,024 | 2026-09-03 .. 2026-12-02 |
| hiennx-hp-zbook | 4,654 | 3,849 | 114,726 | 2026-04-10 .. 2026-12-02 |
| **total** | 7,043 | 5,898 | 181,936 | |

The machines use the tools differently. Each cell is that family's share of all tool results on the machine:

| machine | ipython | codemode | edit | write |
|---|---:|---:|---:|---:|
| dea8d7362d48 | 11.6% | 5.0% | 9.3% | 2.5% |
| e81582aae631 | 3.7% | 32.5% | 7.5% | 2.3% |
| hiennx-hp-zbook | 1.5% | 5.3% | 10.7% | 3.5% |

## Headline numbers, by tool family (all machines)

| family | calls | err% | syntax% | miss% | writes | refix% |
|---|---:|---:|---:|---:|---:|---:|
| ipython | 7,904 | 1.59 | 0.29 | n/a* | 1,361 | 13.3 |
| codemode | 14,907 | 1.95 | 0.46 | 0.34 | 1,113 | 4.9 |
| edit | 18,150 | 5.52 | 0 | 4.20 | 18,150 | 20.5 |
| write | 5,639 | 0.53 | 0 | 0 | 5,639 | 7.8 |

\* The script does not classify ipython edit misses. They appear as `assert` or `runtime`.

The family error rates are similar on every machine. ipython: 1.4–2.0%. codemode: 1.8–2.0%. edit: 4.2–6.0%.

## Findings

### 1. ipython and codemode fail equally often when the model is the same

The aggregate edit rate of 5.5% is mostly a model-mix effect: many weaker or older models use only `edit`. Comparing the same model across families:

| model | ipython err% | codemode err% | edit err% |
|---|---:|---:|---:|
| claude-opus-5-5 | 1.39 (5,097) | 1.45 (8,354) | 1.25 (560) |
| gpt-6.1-terra | 1.46 (478) | 1.57 (1,463) | 4.21 (285) |
| gpt-6.2-sol | 1.78 (2,186) | 1.35 (1,331) | — |

- ipython and codemode are about equal.
- For Opus, the built-in `edit` tool is just as reliable as the other two.
- For GPT-6.1-terra, `edit` fails about 3× more often, mostly on misses.

### 2. Escaping: silent `SyntaxWarning` is the real problem, not hard failures

In ipython, syntax errors that stop a Cell are rare: 23 in 7,904 calls (0.29%). By cause: other 10, markdown fence 6, f-string 4, unterminated string 2, indent 1.

Silent invalid-escape warnings are about 6× more common: 141 Cells. They depend heavily on the model:

| model | ipython calls | escWarn | rate |
|---|---:|---:|---:|
| claude-opus-5-5 | 5,097 | 3 | 0.06% |
| gpt-6.2-sol | 2,186 | 104 | **4.76%** |
| gpt-6.1-terra | 478 | 32 | **6.69%** |
| claude-sonnet-5-5 | 96 | 2 | 2.1% |

GPT models write a non-raw string with a backslash (for example a `\s` regex in a shell command) about once every 15–20 Cells. The Cell still succeeds, so the error rate does not show it. The output may still be wrong.

In codemode, syntax errors are 0.46%. 26 of the 69 are unterminated strings or templates, the JS form of the same escaping problem.

### 3. Built-in `edit` misses depend strongly on the model

Miss rate (no match, several matches, or no change) for models with at least 100 edit calls:

- **Lowest:** muse-spark-1.2 0%, Opus 0.7%, Haiku 1.0%, Sonnet 1.4%, muse-spark-1.3 1.7%, gpt-6.1-sol 2.2%.
- **Middle:** most gpt-5.x / gpt-6 and deepseek models, 3–6%.
- **Highest:** gpt-5.4 7.3%, gpt-5.3-codex 7.5%, minimax-m2.7 9.4%, kimi-k2.6 9.7%, glm-5.2 13.6%, gpt-5.4-mini 14.2%, qwen3.7-max 16.2%.

Misses are 76% of all `edit` errors (763 of 1,001).

### 4. One malformed-arguments outlier

All 49 `args_json` errors come from one row: **claude-sonnet-5-5 + edit on hiennx-hp-zbook**. That row has 138 calls and a 48% error rate. Sonnet shows no such problem in ipython or codemode. This is probably one provider, version, or period problem rather than a general one. Check it on that machine before drawing conclusions.

### 5. Other error patterns

- **ipython errors:** mostly `runtime` (73 of 126). `assert` fired only 13 times, so the "assert the old text occurs once" guard seldom trips. Since misses are not classified, we cannot tell from this data how many runtime errors were edit misses.
- **codemode errors with gpt-6.1-sol:** 3.98% (102 of 2,563), about 2.7× Opus. 61 of these are runtime errors, mostly on hiennx-hp-zbook (4.69%) and e81582aae631 (3.67%).
- **codemode aborted:** 36 calls, 25 of them Opus.

### 6. The refix rate cannot be compared across families

refix% values: edit 20.5, ipython 13.3, write 7.8, codemode 4.9. They are not comparable:

- **edit:** every call counts as a write, so a normal series of edits to one file counts as refixes.
- **ipython:** `RE_PY_PATH` also matches paths that are only read (`open('x')`, `Path('x')`) in a Cell that writes something. This inflates refix.
- **codemode:** GPT models have 0 refixes in 265 detected writes, which is suspicious. They may batch all their edits in one script, or the write regex may miss their style.

Within one family, one outlier stands out: gpt-5.6-luna + edit has **55.8% refix** (729 of 1,306). Most other models are 10–27%.

## Caveats

- **Model and time are confounded.** The families were used in different periods with different models, and there is no time split in the data.
- **Model ids are not normalized.** For example, `gpt-6.2-sol` and `openai/gpt-6.2-sol` are separate rows. I merged that pair for the per-model tables.
- **Small samples.** Rows under about 100 calls (for example gpt-6.1-sol in ipython, 47 calls) are noisy.
- **Branches.** Branched sessions are read in file order, which adds some noise. One malformed line was skipped (dea8d7362d48).

## Suggested follow-ups

1. **Escape warnings (largest real signal).** Make invalid-escape `SyntaxWarning`s hard to miss in the Cell result, for example a short correction note. Alternatively, strengthen the raw-string guidance where GPT models will see it. Re-run the survey afterwards to measure escWarn per model.
2. **Fences.** 6 ipython syntax errors came from markdown fences. Stripping a single wrapping ``` fence before running the Cell would remove them.
3. **Survey script fixes**, so the next run can be compared:
   - Classify ipython edit misses: `ValueError`/`AssertionError` raised around replace helpers, and "not found" / "occurs N times" messages.
   - Count only write targets in `RE_PY_PATH`, not reads.
   - Normalize model ids by stripping the provider prefix.
   - For edit, count a refix only when a later edit touches the same region, or compare refix per session instead of per call.
   - Add a `--by-month` split to separate model effects from time effects.
4. **Sonnet edit `args_json`.** Check the sessions on hiennx-hp-zbook to find out whether it was a provider or version issue.
