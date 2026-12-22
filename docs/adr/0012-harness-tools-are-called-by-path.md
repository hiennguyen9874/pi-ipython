# Harness tools are called as `harness.tools.<name>(...)`

A Cell called a Harness tool with `harness.tool(name, args)`, so the model had to translate each Call contract, shown as a Python stub, into a name string and a dict. We make every Harness tool callable by its path, as in `await harness.tools.github.create_issue(title="...")`, and remove `harness.tool` in 0.8.0 with no alias, so there is one call form. Tools live under `harness.tools`, not on `harness` itself, so a tool named `search` or `context` never collides with a `harness` member, now or when we add one. `harness.tools` is a lazy path: the Kernel holds no list of tools, and the host resolves the name when the call is made.

## Considered Options

- **`harness.<tool>`** (#167's first idea): shorter, but `harness.search`, `harness.ask` or `harness.context` would hide tools of the same name, and every new member could break someone's tool.
- **Keep `harness.tool(name, args)` as the generic path**: two call forms to teach. `harness.tools[name](...)` covers names computed at run time and names that are not identifiers.
- **Positional arguments matched to parameters**: the order of properties in a JSON schema is not a contract, so a server update could silently swap two values. A call takes keywords, or one dict with all the arguments.
- **Validate against the schema in Python first**: a second validator could disagree with the host's, and schemas would have to be kept in sync in the Kernel.
- **Send the tool names to the Kernel for `dir()`**: a second inventory that can go stale; `harness.api()` and `harness.describe()` remain the lookups.

## Consequences

- A misspelled tool name is an error only when the call is awaited, not on attribute access.
- A dotted path prefers the tool in that namespace. When several tools still fit, none runs and the error lists them.
- Stubs show the whole path (`async def harness.tools.github.create_issue(...)`), which is not valid Python: they are for reading.
- The default prompt changes before the discovery eval (#132) has run, so 0.8.0 needs a real-model smoke run first, and that eval uses this call form as its baseline.
