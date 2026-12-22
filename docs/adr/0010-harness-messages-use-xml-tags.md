# Harness messages use XML-style tags; markers inside Cell output keep square brackets

The harness writes to the model in two places: whole messages and headers of its own (Cell tags, Background-command, User-stop, Context-pressure, Compacted-Cells, Python-state notices, the Kernel summary note, Collapse headers, Collapse failures, and `original()` output), and markers inside a Cell's output (`[stderr]`, `[… elided]`, Command-status lines, `[background output]`, the Per-Cell meter). The whole messages used square-bracket headers such as `[c12]` and `[bash-done pid:1 exit:0]`. They now use XML-style elements, like pi's `<summary>` and `<file>`, the system prompt's `<ipython>` section, the State-loss notice's `<ipython_state_lost>`, NOOA's `<tool_call_event tag="…">` and billion-context's `<acp …>`. Models are trained to read such elements as harness text rather than as user or program text.

- A Cell tag is a self-closing element on its own line: `<cell id="c12"/>`. It names the Cell and wraps nothing, so truncation and Collapse never have to close it.
- A notice is one element with its metadata in attributes and its text inside, closed: `<bash-done pid="123" exit="0">…</bash-done>`. The names stay as they were (kebab-case).
- `original()` returns `<cell id="c12" part="code">…</cell>` then `<cell id="c12" part="result">…</cell>` (`error="true"` for a failed Cell). A Collapse is `<collapsed cells="c3-c5">…</collapsed>`.
- A closing tag of the same name inside an element (Cell output, a command, a summary) is escaped as `<\/name`, so text the harness does not control cannot end the element early.

## Considered Options

- **Keep square brackets everywhere**: no change, but harness messages look like program output, and an unclosed `[bash-done …]` header gives no end to the notice.
- **XML for everything, inline markers included**: a marker such as `[stderr]` sits between lines of program output, and a cut result would leave an element unclosed. Square brackets mark a span of output; elements mark a message.
- **A bare opening tag (`<c12>`) or an element wrapping the whole result (`<cell id="c12">…</cell>`)**: the first reads as an element that never closes and invites the model to echo or close it (billion-context strips such echoes); the second costs tokens on every result and has to survive output cuts and Collapse.

## Consequences

- Sessions written before this keep their `[c12]` tags and old notices, because the harness does not rewrite context it has sent (ADR 0006). Readers accept both forms: `original()` and Collapse take `12`, `"c12"`, `"[c12]"` or `'<cell id="c12"/>'`, and the old tag line is stripped from stored results as the new one is.
- The State-loss notice keeps its earlier `<ipython_state_lost>` name.
- Every Cell result carries about a dozen more characters while Collapse is on.
- The Builtin-rebind line (ADR 0011) is an element on one line, `<builtin-rebind name="edit">…</builtin-rebind>`, although it sits with the Command-status lines: it is a message to the model about its own code, not a marker of program output, and it comes after the output, so a cut never leaves it unclosed.
