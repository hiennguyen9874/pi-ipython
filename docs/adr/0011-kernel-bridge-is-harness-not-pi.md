# The Kernel's bridge is `harness`, not `pi`

Cells reached Harness tools, Model calls and context management through a Kernel builtin named `pi`. We rename it to `harness` and keep it a single namespace, so the model-facing surface names no product, and `from math import pi` or `pi = np.pi` no longer breaks the bridge. `harness` is bound again whenever a Cell rebinds it, and the other Kernel builtins (`bash`, `edit`, `outline`, `emit`) are also reachable as `harness.bash` and so on when they are bound (`edit` needs `editHelper`, `outline` its package). Rebinding one of those is reported once, until the name refers to the builtin again: after that it is the model's own variable, and a line per assignment would be noise. Nothing pi-ipython writes for the model says "pi" as a name (the rest of the system prompt is the host's and is kept, ADR 0005): prompt, `help()`, errors, `harness.api()` output and notices; the config key `piTools` becomes `harnessTools`. We cut `pi` with no alias, as a breaking change in 0.8.0.

## Considered Options

- **Keep `pi`**: collides with π, the most common meaning of the name in Python, and ties the model's vocabulary to one host.
- **Split by concern, as Unharnessed does** (`llm.ask`, `tools.call`, `context.usage()`): names explain themselves, but there are three names to protect, and `tools` and `context` are common variable names.
- **Flatten to globals** like `bash()` (`ask()`, `tool()`, `api()`): shortest, but `ask`, `api` and `tool` collide with variables the model writes, and nothing groups them for `help()`.
- **`host`, `agent`, `session`**: `host` collides with networking code (`host = "localhost"`), and rebinding would destroy the model's value; `agent.ask` reads as a sub-agent, which ADR 0008 rules out; `session` fits context but not tools.
- **Rebind every Kernel builtin**: `edit`, `emit` and `outline` are common variable names, so rebinding them would silently drop the model's values; a Builtin-rebind line points to `harness.<name>` instead.
- **Keep `pi` as a hidden alias for one release**: rejected, so that no model-facing name or config key keeps the product name.

## Consequences

- Prompts, skills and configs written against 0.7 break: `pi.*` raises `NameError` and `piTools` is ignored like any unknown key.
- Calling a Harness tool still takes `harness.tool(name, args)`; making Call contracts directly callable is a separate decision.
