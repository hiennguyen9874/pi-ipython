# REPL mode runs each response as a hidden `ipython` tool call

_Pending a spike on pi 1.5.2: hidden tool → one Bridged call → `finish()` → the Final answer, and only it, on stdout from a real `pi -p`. If the spike fails, delete or rewrite this ADR._

In REPL mode the model sees no tools and each response it writes is a Cell. At `message_end` the extension replaces the response's text with an `ipython` tool call that carries a REPL marker, the code, and the original text. pi then runs that call like any other tool call. `prepareLoadout` hides the tool's own declaration, and the extension removes pi's `<tools>` section. We chose this because pi 1.5.2 gives `executeTool` only to a tool's `execute()`, and Bridged calls (`pi.tool()`, MCP) need it. Running Cells as tool calls also keeps live output, abort, confirmEachCell, nested-call records, and the Cell renderer without rebuilding them.

## Considered Options

- **Run Cells in a `turn_end` loop** (return the output as entries with `continue: true`): the most direct way to build the idea, but event handlers get a plain `ExtensionContext` without `executeTool`, so Bridged calls and MCP would be lost. Live output, abort, and confirmation would also need rebuilding.
- **Keep a hidden tool only for Bridged work**: brings back the tool-call format that REPL mode exists to remove.

## Consequences

- **Context.** The `context` hook rebuilds the original text only for marked call/result pairs, and turns each result into a user message wrapped in `<python_output>`, keeping its images. Unmarked `ipython` pairs from Tool mode are rewritten the same way under a different marker. Other tool calls in the transcript are not supported, because the request declares no tools. Byte-identical request prefixes are a goal checked with the faux provider, not a guarantee. Compaction and branch summaries read the transcript by their own path, so "the model sees only Python and its output" holds for the main conversation requests only.
- **Stale tool list.** The tool description is never sent, so the `pi` API and Listed Pi tools go in the `<ipython>` system-prompt section, worked out at the start of each run. Unlike Tool mode, which refreshes them every turn (ADRs 0005–0007), a tool registered mid-run shows up on the next run.
- **`finish()` and the run.** The Kernel accepts the Final answer when `finish()` is first called; later calls fail. A `BaseException` subclass then stops the Cell, but `finally` blocks still run, and catching the exception is forbidden by the prompt, not prevented. The tool result's `terminate` only stops the tool-call loop. pi still handles queued steering and follow-up messages afterwards, and REPL mode keeps that behaviour.
- **Showing the text.** Progress messages and the Final answer are always echoed into the Cell's output with their actual text, so the model knows what the user saw. Each is also shown to the user as a custom entry; the Final answer's entry is `ipython_final_answer`, which `--mode json` clients read.
- **Print mode.** In non-interactive modes pi sends `process.stdout.write` to stderr and prints only a final assistant message, while a finished run here ends with a tool result. So in print mode the extension writes the Final answer to fd 1 itself. A print run that ends without a Final answer sets exit code 1.
- **Limits.** A run allows a limited number of consecutive responses that cannot run (empty, or cut off by the token limit), in every mode. Print and JSON runs also cap the total number of Cells. Both limits are configurable. Exceeding one ends the run with an error, and with exit code 1 in print mode.
- **Starting REPL mode.** pi loads every extension of an installed package, so REPL mode starts with `pi -ne -e builtin:mcp -e <other extensions> -e …/src/repl/index.ts`, which keeps MCP without loading Tool mode.
- **Fragility.** REPL mode depends on three pi behaviours: `message_end` replacement happens before the agent loop reads tool calls, hidden declarations stay callable, and fd 1 is still the real stdout after pi takes over `process.stdout`. A pi upgrade that changes any of them breaks REPL mode.
