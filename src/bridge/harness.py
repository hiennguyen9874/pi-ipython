"""The harness, from Python: Harness tools (Bridged calls), Model calls, and your context.

Call a Harness tool by its path: ``await harness.tools.<name>(param=value)``. ``print(await harness.api())`` lists the
tools and ``print(await harness.api("<name>"))`` shows one's Call contract.

The functions defined here are async. The other Kernel builtins (``bash``, ``emit``, and
``edit`` and ``outline`` when available) are also attributes, such as ``harness.edit``, so they stay reachable
after a Cell reuses their names.
"""

# Repo-owned, not part of the vendored Kernel runtime; the Kernel bootstrap loads this file and binds it as `harness`.
# The docstrings are model-facing (`help(harness)`): they name no product (ADR 0011). Async only: a synchronous
# wrapper would block the event loop the Cell runs on, so the host's reply could never be received.

from __future__ import annotations

import base64
import io
import json
import keyword
import os
import sys
from typing import Any

from rlm import repl as _repl

__all__ = [
    "ApiText", "ContextError", "ModelCallError", "ToolError", "api", "ask", "classify", "context", "describe",
    "describe_namespace", "search", "tools",
]


class ToolError(RuntimeError):
    """A Bridged call failed: unknown or excluded tool, invalid arguments, a blocking hook, or the tool's own error.

    ``result`` is the error result's structuredContent dict when the tool declares an
    output schema and supplies one, otherwise None (including hook blocks, invalid
    arguments, unknown tools, and calls after the Cell finished).
    """

    def __init__(self, message: str, result: dict[str, Any] | None = None) -> None:
        super().__init__(message)
        self.result = result


class ModelCallError(RuntimeError):
    """A Model call failed: turned off, classifier unset, model or classifier not found or without credentials,
    per-Cell limit reached, provider error, aborted, or called after its Cell ended. Carries the provider's error text when there is one.
    """


class ContextError(RuntimeError):
    """A ``harness.context`` call failed: the feature is turned off (``contextManagement.enabled: false``, or
    ``collapse: false`` for ``collapse`` and ``original``), an unknown Cell tag, a Collapse that does not qualify, or
    the call was made after its originating Cell ended."""


async def ask(prompt: str, *, system: str | None = None, images: list | None = None) -> str:
    """Ask a model with no tools and no Kernel of its own (a Model call); returns its answer text.

    ``system`` is an optional system prompt. ``images`` accepts the same values as ``classify``'s and is
    sent before ``prompt`` in one user message; the model must accept image input. Each call is one request
    without history. The host runs at most 8 Model calls of a Cell at once and queues the rest, up to the
    per-Cell budget. Raises ModelCallError when the call fails, including an answer cut off at its output limit.
    """
    if not isinstance(prompt, str) or not prompt:
        raise TypeError("prompt must be a non-empty str")
    if system is not None and not isinstance(system, str):
        raise TypeError(f"system must be a str or None, got {type(system).__name__}")
    encoded_images = _encode_images(images)
    return await _model_call({"type": "harness.ask", "prompt": prompt, "system": system, "images": encoded_images})


async def classify(
    state: dict[str, Any], questions: dict[str, Any], *, images: list | None = None
) -> dict[str, Any]:
    """Ask the configured classifier typed questions about ``state`` (a Model call); returns the answers by question ID.

    ``questions`` maps question IDs to classifier questions (``bool``, ``choice``, or ``score``); the
    answers are the classifier's, unchanged. Shares the 8-in-flight cap and the per-Cell limit with
    ``ask``. ``images`` accepts paths (relative to the Kernel cwd), bytes-like values, and Pillow
    images (encoded as PNG). PNG, JPEG, WebP, and GIF are detected by the host.
    Raises ModelCallError when the call fails.
    """
    if not isinstance(state, dict):
        raise TypeError(f"state must be a dict, got {type(state).__name__}")
    try:
        json.dumps(state, allow_nan=False)
    except (TypeError, ValueError) as e:
        raise type(e)(f"state must be JSON-serializable: {e}") from None
    if not isinstance(questions, dict):
        raise TypeError(f"questions must be a dict, got {type(questions).__name__}")
    if not questions:
        raise ValueError("questions must not be empty")
    encoded_images = _encode_images(images)
    try:
        return await _model_call({
            "type": "harness.classify", "state": state, "questions": questions, "images": encoded_images
        })
    except (TypeError, ValueError) as e:
        raise ModelCallError(str(e)) from None


def _encode_images(images: list | None) -> list[dict[str, str]]:
    """Encode ``images`` for the host: paths resolved against the Kernel cwd, bytes and Pillow images as base64."""
    encoded_images: list[dict[str, str]] = []
    if images is None:
        return encoded_images
    if not isinstance(images, list):
        raise TypeError("images must be a list or None")
    pillow_image_type = getattr(sys.modules.get("PIL.Image"), "Image", ())
    for image in images:
        if isinstance(image, (str, os.PathLike)):
            path = os.fsdecode(os.fspath(image))
            if os.name == "nt":
                path = os.path.abspath(path)
            elif not os.path.isabs(path):
                # Leave ".." for the filesystem to resolve after following symlinks.
                path = os.path.join(os.getcwd(), path)
            encoded_images.append({"path": path})
        elif isinstance(image, (bytes, bytearray, memoryview)):
            data = image.tobytes() if isinstance(image, memoryview) else image
            encoded_images.append({"data": base64.b64encode(data).decode("ascii")})
        elif isinstance(image, pillow_image_type):
            encoded_images.append({"data": _pillow_png(image)})
        else:
            raise TypeError(f"images items must be paths, bytes, or PIL.Image, got {type(image).__name__}")
    return encoded_images


def _pillow_png(image: Any) -> str:
    transparency = image.info.get("transparency")
    if image.mode == "I" and isinstance(transparency, int):
        # Compare the original samples before RGB conversion clips them to 8 bits.
        pixels = image.load()
        width, height = image.size
        alpha = bytes(0 if pixels[x, y] == transparency else 255 for y in range(height) for x in range(width))
        image = image.convert("RGB")
        image.info.pop("transparency", None)
        image.putalpha(sys.modules["PIL.Image"].frombytes("L", image.size, alpha))
    elif image.mode not in {"1", "L", "LA", "P", "RGB", "RGBA", "I;16", "I;16B"}:
        # Pillow needs to unpremultiply grayscale alpha before converting to RGBA.
        if image.mode == "La":
            image = image.convert("LA")
        image = image.convert("RGBA" if {"A", "a"}.intersection(image.getbands()) else "RGB")
    with io.BytesIO() as buffer:
        image.save(buffer, format="PNG")
        return base64.b64encode(buffer.getbuffer()).decode("ascii")


async def _model_call(data: dict[str, Any]) -> Any:
    reply = await _send(data, ModelCallError("Model calls are only allowed while their originating Cell runs"))
    if reply.get("status") == "ok":
        return reply.get("result")
    raise ModelCallError(str(reply.get("error") or "Model call failed"))


def _shown(path: tuple[str, ...]) -> str:
    """``path`` as the model writes it: attributes, and a subscript for a part that cannot be one."""
    return "harness.tools" + "".join(
        f".{part}" if part.isidentifier() and not keyword.iskeyword(part) and not part.startswith("__")
        else f"[{json.dumps(part, ensure_ascii=False)}]"
        for part in path
    )


def _step(path: tuple[str, ...], name: str) -> _ToolPath:
    # Python and libraries probe objects for dunder attributes; answering would make every probe look supported.
    if name.startswith("__") and name.endswith("__"):
        raise AttributeError(f"{_shown(path)} has no attribute {name!r}; for a tool of that name, use {_shown((*path, name))}")
    return _ToolPath((*path, name))


def _item(path: tuple[str, ...], name: Any) -> _ToolPath:
    if not isinstance(name, str) or not name:
        raise TypeError(
            f"{_shown(path)}[...] takes a tool name (a non-empty str), got {name!r}; `await harness.tools()` lists the tools"
        )
    return _ToolPath((*path, name))


# These two classes have only dunder methods: any other attribute would hide a tool or namespace of that name.
class _ToolPath:
    """A Harness tool, or a namespace of tools, named by its path; nothing is looked up until the call is awaited.

    Call it with the tool's parameters as keywords, or with one dict holding all the arguments:
    ``await harness.tools.<name>(param=value)`` or ``await harness.tools.<name>({"param": value})``. Leave out optional
    parameters you do not set. ``print(await harness.api("<name>"))`` shows a tool's Call contract, and
    ``print(await harness.api())`` lists the tools.

    Returns structuredContent when the tool declares an output schema and supplies it, otherwise its text content as
    one str. Raises harness.ToolError when the call fails.
    """

    # A dunder name, which no attribute path reaches: a mangled `__path` would hide a tool named `_ToolPath__path`.
    __slots__ = ("__tool_path__",)

    def __init__(self, path: tuple[str, ...]) -> None:
        self.__tool_path__ = path

    def __reduce__(self) -> tuple[Any, ...]:
        # A copy made the default way reads the path before setting it, which ends in __getattr__.
        return _ToolPath, (self.__tool_path__,)

    def __getattr__(self, name: str) -> _ToolPath:
        return _step(self.__tool_path__, name)

    def __getitem__(self, name: str) -> _ToolPath:
        return _item(self.__tool_path__, name)

    def __repr__(self) -> str:
        return f'<{_shown(self.__tool_path__)}: not called; await harness.api("<name>") shows a tool\'s Call contract>'

    # Positional-only and variadic, so a parameter of any name, `self` included, can be a keyword.
    async def __call__(self, /, *args: Any, **kwargs: Any) -> Any:
        shown = _shown(self.__tool_path__)
        if args and (kwargs or len(args) > 1 or not isinstance(args[0], dict)):
            raise TypeError(
                f"{shown} takes its parameters as keywords, `await {shown}(param=value)`, "
                f'or as one dict with all the arguments, `await {shown}({{"param": value}})`'
            )
        arguments = args[0] if args else kwargs
        unset = [str(name) for name, value in arguments.items() if value is ...]
        if unset:
            raise TypeError(
                f"{shown} got `...` for {', '.join(unset)}: in a stub it marks an optional parameter; leave the parameter out"
            )
        return await _request({"type": "harness.call", "name": ".".join(self.__tool_path__), "args": arguments})


class _Tools:
    """The Harness tools a Cell can call. ``await harness.tools.<name>(param=value)`` calls one.

    ``await harness.tools()`` lists them, read live from the session, as dicts ``{"name", "description", "namespace"}``:
    the first line of the description, and the namespace name or None. ``print(await harness.api("<name>"))`` shows a
    tool's Call contract, and ``print(await harness.api())`` names every tool.

    - Arguments are keywords, or one dict holding them all, as in ``await harness.tools.<name>({"param": value})``.
    - A tool in a namespace can also be called through it: ``harness.tools.github.get_me`` for ``mcp__github__get_me``.
    - ``harness.tools["<name>"](...)`` takes names that are not identifiers or are computed.
    - A name may be written loosely when exactly one tool fits; the call runs under the tool's real name.

    A call returns structuredContent when the tool declares an output schema and supplies it, otherwise its text content
    as one str. It raises ToolError when it fails; its ``result`` is the error result's structuredContent dict when the
    tool declares an output schema and supplies one, otherwise None.
    """

    __slots__ = ()

    def __getattr__(self, name: str) -> _ToolPath:
        return _step((), name)

    def __getitem__(self, name: str) -> _ToolPath:
        return _item((), name)

    def __repr__(self) -> str:
        # Starts with the lookup: `help(harness)` cuts it to one line.
        return "<harness.tools: await harness.api() lists them; await harness.tools.<name>(param=value) calls one>"

    async def __call__(self, /, *args: Any, **kwargs: Any) -> list[dict[str, Any]]:
        if args or kwargs:
            raise TypeError(
                "harness.tools() takes no arguments and lists the tools; call one with `await harness.tools.<name>(param=value)`"
            )
        return await _request({"type": "harness.tools"})


tools = _Tools()


async def search(query: str, limit: int = 8, namespace: str | None = None) -> list[dict[str, Any]]:
    """Rank the Harness tools a Cell can call against ``query`` (BM25 over names, descriptions, schemas, and namespaces).

    With ``namespace`` (a name or alias, as in ``describe_namespace``), only that namespace's tools
    are ranked. Returns at most ``limit`` entries shaped like ``tools()``, best match first. Raises
    ToolError when search is turned off (``harnessTools.search: false``) or no callable tool is in ``namespace``.
    """
    if not isinstance(query, str) or not query.strip():
        raise TypeError("query must be a non-empty str")
    if isinstance(limit, bool) or not isinstance(limit, int):
        raise TypeError(f"limit must be an int, got {type(limit).__name__}")
    if limit <= 0:
        raise ValueError("limit must be positive")
    if namespace is not None and not isinstance(namespace, str):
        raise TypeError(f"namespace must be a non-empty str or None, got {type(namespace).__name__}")
    if namespace == "":
        raise TypeError("namespace must be a non-empty str or None")
    return await _request({"type": "harness.search", "query": query, "limit": limit, "namespace": namespace})


async def describe(name: str) -> dict[str, Any]:
    """Describe the Harness tool ``name``: ``{"name", "description", "namespace", "parameters", "guidelines", "returns"}``.

    ``description`` is the full text, ``parameters`` the arguments' JSON schema, ``guidelines``
    the tool's prompt guidelines (a list of str), and ``returns`` its output schema, or ``"str"``
    when it has none. ``name`` may be written loosely, as in a call; ``"name"`` is the real one.
    Raises ToolError when ``name`` is not a tool a Cell can call.
    """
    if not isinstance(name, str) or not name:
        raise TypeError("name must be a non-empty str")
    return await _request({"type": "harness.describe", "name": name})


async def describe_namespace(name: str) -> dict[str, Any]:
    """Describe the namespace ``name`` of callable Harness tools, such as an MCP server.

    Returns ``{"name", "description", "instructions"}``; absent fields are None.
    Raises ToolError when no callable tool is in that namespace.
    """
    if not isinstance(name, str) or not name:
        raise TypeError("name must be a non-empty str")
    return await _request({"type": "harness.describe_namespace", "name": name})


class ApiText(str):
    """What ``harness.api()`` returns: a str whose repr is the text itself, so a Cell's last expression shows it readably."""

    def __repr__(self) -> str:
        return str(self)


_API_KEYS = frozenset({"query", "namespace", "limit"})


async def api(*items: Any) -> ApiText:
    """Call contracts of Harness tools in one lookup, as compact Python stubs; returns printable text.

    Each item is one of:

    - a tool name: the tool's whole Call contract (description, parameters, guidelines, and return type);
    - a namespace name (or alias), such as an MCP server: its description and instructions, and its tools' stubs, or
      only their names when the namespace is large;
    - ``{"query": str, "namespace": str | None, "limit": int}``: a search (best matches first; the first two as
      stubs). Needs ``harnessTools.search``; with it off a ``namespace`` is shown instead.

    Names may be written loosely (``"docs.lookup"`` for ``"mcp__docs__lookup"``); a name that matches nothing is
    searched for. With no items, every callable tool by name, grouped by namespace. Answers follow the order of
    ``items`` (a list or tuple item counts as its elements). Text cut short ends with "…".

    A stub reads ``async def harness.tools.<name>(param: type, opt: type = ...) -> returns``: the path to call, as in
    ``await harness.tools.<name>(param=value)``. ``= ...`` marks an optional parameter without a default; leave it out if
    unset. A tool shown with ``args, /`` takes its arguments as one dict.
    """
    flat: list[Any] = []
    for item in items:
        flat.extend(item if isinstance(item, (list, tuple)) else [item])
    for item in flat:
        if isinstance(item, str):
            if not item.strip():
                raise TypeError("api() items must be non-empty str")
        elif isinstance(item, dict):
            unknown = set(item) - _API_KEYS
            if unknown:
                raise TypeError(f"api() dict items take query, namespace and limit, got {sorted(map(str, unknown))}")
            query, namespace, limit = item.get("query"), item.get("namespace"), item.get("limit")
            if query is not None and not isinstance(query, str):
                raise TypeError(f"query must be a str or None, got {type(query).__name__}")
            if namespace is not None and not isinstance(namespace, str):
                raise TypeError(f"namespace must be a str or None, got {type(namespace).__name__}")
            if limit is not None and (isinstance(limit, bool) or not isinstance(limit, int) or limit <= 0):
                raise TypeError(f"limit must be a positive int, got {limit!r}")
            if not (query or "").strip() and not (namespace or "").strip():
                raise TypeError("api() dict items need a non-empty query or namespace")
        else:
            raise TypeError(f"api() items must be str or dict, got {type(item).__name__}")
    return ApiText(await _request({"type": "harness.api", "items": flat}))


async def _request(data: dict[str, Any]) -> Any:
    reply = await _send(data, ToolError("Bridged calls are only allowed while their originating Cell runs"))
    if reply.get("status") == "ok":
        return reply.get("result")
    raise ToolError(str(reply.get("error") or f"{data['type']} failed"), reply.get("result"))


async def _send(data: dict[str, Any], ended: Exception) -> dict[str, Any]:
    """Send a host request for the running Cell; raise ``ended``, sending nothing, once that Cell has ended."""
    # Detached tasks retain their originating Cell context, even while another Cell runs.
    context = _repl.current_cell_completion_context()
    if context is None or context[0].is_set():
        raise ended
    return await _repl.host_request(data)


class ContextRows(list):
    """The rows ``harness.context.list()`` returns: a list of dicts; ``omitted`` counts newer units the cap left out."""

    def __init__(self, rows: Any = (), omitted: int = 0) -> None:
        super().__init__(rows)
        self.omitted = omitted

    def __repr__(self) -> str:
        text = super().__repr__()
        return f"{text}  # {self.omitted} newer units not listed" if self.omitted else text


class _Context:
    """Your context: how full it is, listing its Cells, collapsing finished ones into a summary, and reading their
    originals back.
    Async only; every call raises ContextError when the feature is turned off, except ``original`` while the branch
    carries a committed Collapse or a Compacted-Cells notice."""

    async def usage(self) -> dict[str, Any]:
        """The context's size now, as ``{"tokens", "context_window", "compaction_trigger", "notice_threshold"}``.

        ``tokens`` is the harness's estimate of the context, or None while it is unknown (for example right after
        compaction); the estimate does not yet count the running Cell's own output. ``compaction_trigger`` is the
        token count above which the harness compacts automatically, or None when auto-compaction is off.
        ``notice_threshold`` is the token count from which the one-off Context-pressure notice is due, or None while
        it is a fraction of a context window that is unknown. The notice is best-effort: it can arrive late or not at
        all (a Cell that jumps past the compaction trigger is compacted first), so check this yourself before
        printing large output.
        """
        return await _context_call({"type": "harness.context.usage"})

    async def original(self, tag: str | int) -> str:
        """The original code and result text of the Cell tagged ``tag`` (``"c12"``, ``12``, or the tag as shown, ``'<cell id="c12"/>'``), as one str.

        Read from the session history of the current branch, including Cells that compaction or a Collapse has
        summarized; tags from other branches are unknown. Image blocks are reported, not re-sent. Read-only: your
        context does not change. Printing it follows the normal output limits and Spill files. Raises ContextError
        for an unknown or malformed tag, and when Collapse is turned off unless the branch carries a committed Collapse
        or a Compacted-Cells notice.
        """
        return await _context_call({"type": "harness.context.original", "tag": _tag_arg(tag)})

    async def collapse(self, start_tag: str | int, end_tag: str | int, summary: str) -> str:
        """Stage a Collapse: from the next request on, the turns of the Cells ``start_tag`` through ``end_tag``
        (``"c3"`` or ``3``) are replaced by a header naming their tags plus your ``summary``.

        It applies only once this turn ends, and only if this Cell succeeds; your current context is unchanged.
        One turn may stage several Collapses, from one Cell or several, as long as their spans, after widening, share no
        turn; adjacent spans are fine. An uncaught error, a ContextError from a later ``collapse()`` included, fails the
        Cell and discards every Collapse it staged; the Cell's result then says so.
        Returns a receipt naming the span actually used and about how many tokens it saves: an end inside a turn
        with several Cells widens to the whole turn, and an end inside an earlier Collapsed span widens to that whole
        span (the spans are flattened).
        The originals stay in the session; ``original(tag)`` reads one back. Python state is unaffected.

        A span may hold only your finished turns that call ``ipython``, their Cell results, Background-command,
        Context-pressure and Collapse-failure notices, and earlier Collapse headers. Raises ContextError, staging
        nothing, for an unknown tag, a tag that compaction already summarized, a start after the end, a span holding anything else (a user message, a
        State-loss, Python-state or Compacted-Cells notice, another tool's call, the current turn), header plus
        summary longer than half of the span's text as now visible, a saving (the span as now visible minus header plus
        summary, in the harness's token estimate) under 4,000 tokens or under 5% of the current context estimate when
        that is more, or a span overlapping one already staged in the same turn. The
        checks run again for each Collapse when the turn ends; one that no longer passes is not applied, a notice says
        why, and the others still apply.
        """
        return await _context_call({
            "type": "harness.context.collapse",
            "start": _tag_arg(start_tag),
            "end": _tag_arg(end_tag),
            "summary": summary if isinstance(summary, str) else None,
        })


    async def list(self) -> ContextRows:
        """One row per visible unit of your context, oldest first, as dicts
        ``{"tag", "start", "end", "collapsed", "chars", "preview"}``: a tagged Cell still visible (``tag`` such as
        ``"c12"``) or a visible Collapsed span (``tag`` such as ``"c3-c5"``, ``collapsed`` True; its Cells get no rows).
        User messages, notices and untagged Cells get no rows.

        ``start`` and ``end`` are the unit's first and last tags: candidate endpoints for ``collapse()``, which may
        still refuse a span (see ``help(harness.context.collapse)`` for what a span may hold). ``chars`` is the text the
        unit shows you now: a span's header plus summary, or a Cell's result plus its call; other Cells and text of
        the same turn also count toward a Collapse's half-size check. ``preview`` is at most 120 characters: the
        Cell's code and result, or the span's header tag line and summary.
        At most the oldest 200 units are returned; ``.omitted`` counts the newer units left out, and the repr
        says so. Filter the rows in Python and print only what you need.
        Raises ContextError unless ``contextManagement.list`` (which needs ``collapse``) is on.
        """
        reply = await _context_call({"type": "harness.context.list"})
        return ContextRows(reply["rows"], reply["omitted"])


context = _Context()


def _tag_arg(tag: Any) -> Any:
    """A Cell tag as sent to the host. The host checks the switches before the tag; repr() keeps any argument
    JSON-serializable for that."""
    return tag if isinstance(tag, (str, int)) and not isinstance(tag, bool) else repr(tag)


async def _context_call(data: dict[str, Any]) -> Any:
    reply = await _send(data, ContextError("harness.context calls are only allowed while their originating Cell runs"))
    if reply.get("status") == "ok":
        return reply.get("result")
    raise ContextError(str(reply.get("error") or f"{data['type']} failed"))
