# Extend pi's system prompt instead of replacing it

pi-ipython no longer builds its own system prompt. In `before_agent_start` it takes the prompt pi and earlier handlers have rendered (`event.systemPrompt`), inserts an `<ipython>` section before `<docs>` and a `<skills>` section before `<cwd>`, and returns the result as `systemPrompt`. Replacing the prompt silently dropped `SYSTEM.md`, `APPEND_SYSTEM.md`, and every other extension's prompt changes. Inserting at pi's own section markers keeps them and puts the REPL instructions where pi's tool guidance belongs.

## Considered Options

- **Tool `promptSnippet` and `promptGuidelines` only**: pi's own mechanism, but rules are flat bullets that cannot hold the `bash()` API reference, and `SYSTEM.md` (`customPrompt`) replaces the whole `<tools>`/`<rules>` block, so the model would lose the REPL instructions.
- **`systemPromptOptions.sections`**: no forcing, and pi patches only changed sections. But pi appends extension sections after `<cwd>`, and any handler that forces the prompt before or after us drops them, which the user's own extensions do.
- **Insert per request in `context_with_system`**: always current, but `ctx.getSystemPrompt()` and prompt dumps never show the REPL instructions.

## Consequences

- The prompt is forced, so it stays fixed for the whole run and pi's per-section patching is off. Everything that can change within a run (whether any Harness tool is callable, and the `harness` API) is in the `ipython` tool description, which `prepareLoadout` refreshes when pi applies the loadout.
- Later edits to `sections` or `promptGuidelines` do not change the forced text. A later handler can replace it by returning a prompt that ignores `event.systemPrompt`, or restore structured rendering by clearing `forceSystemPrompt`. Extensions that edit `event.systemPrompt` compose in either order.
- The session transcript records pi's structured prompt without the inserted sections. `ctx.getSystemPrompt()` during a run returns the forced text.
- The insertion point is configurable (`systemPrompt.ipythonAfter`, then `systemPrompt.ipythonBefore`). The default stays "before `<docs>`". An extension that inserts at the same marker lands before or after `<ipython>` depending on load order. `ipythonAfter: ["rules"]` anchors `<ipython>` to the end of `<rules>` instead, ahead of extensions that insert before `<docs>`. A later handler can still insert directly after `</rules>`. Pi 1.5.2 reapplies the forced prompt after `context_with_system`, so that hook cannot correct the final order.

## Pi 1.9

Pi still reapplies a forced prompt after `context_with_system`; changing that hook cannot reorder the final text. Its `prepareLoadout` hooks receive the same initial loadout, and their hidden declarations are combined for provider requests. They run when the loadout is applied, not as a guaranteed per-turn callback. Codemode now writes its inventory to a `codemode` prompt section in `before_agent_start` when active. pi-ipython deactivates codemode when enforcing its exclusive loadout and removes its structured section before freezing the prompt. Provider-facing tests re-enable codemode after startup and verify that neither extension order delivers its inventory alongside the `ipython` description.

## Pi 1.11

Pi's prompt now has a `<model>` section naming the model the next request goes to. The forced prompt freezes it with the rest, so after a model switch during a run, requests name the previous model until the next prompt.
