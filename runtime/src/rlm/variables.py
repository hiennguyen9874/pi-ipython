"""The REPL's variables as the panel shows them: one line per name, and a
bounded preview of a value on demand.

A line never runs code the value defines: sizes come from builtin containers
and from array/frame shapes only. A preview may (a `__repr__`), so it runs off
the protocol threads, under a deadline and an output cap.

A large builtin container, in a preview or as a Cell's trailing expression
(`bounded_repr`), keeps its first and last items with `… N more` between them.
"""

from __future__ import annotations

import collections
import inspect
import itertools
import pprint
import threading
import types
from typing import Any

# A list stays a small frame: the panel shows the names the agent made, not a
# dump of the namespace.
_LIST_CAP = 200
_NAME_CAP = 100
_TYPE_CAP = 60
_VALUE_CAP = 40
_SIGNATURE_CAP = 80
_PREVIEW_LINES = 40
_PREVIEW_CHARS = 6_000
# Builtin containers are copied to at most this many elements in all before
# pprint sees them, so a huge list previews in bounded time.
_PREVIEW_BUDGET = 400
_PREVIEW_DEPTH = 4
_PREVIEW_TIMEOUT = 2.0
_SHAPE_MODULES = {"numpy", "pandas", "polars", "torch", "xarray", "jax", "jaxlib"}
_SIZED: tuple[tuple[type, str], ...] = (
    (str, "chars"),
    (bytes, "bytes"),
    (bytearray, "bytes"),
    (dict, "keys"),
    (list, "items"),
    (tuple, "items"),
    (set, "items"),
    (frozenset, "items"),
    (collections.deque, "items"),
)
_SCALARS = (bool, int, float, complex, type(None))


def _listed(name: Any, value: Any, skip: set[str]) -> bool:
    if not isinstance(name, str) or name.startswith("_") or name in skip:
        return False
    # Modules and C functions are always imported, never made.
    if isinstance(value, (types.ModuleType, types.BuiltinFunctionType)):
        return False
    # Functions and classes the agent wrote, not the ones it imported.
    if isinstance(value, (types.FunctionType, type)):
        return getattr(value, "__module__", None) == "__main__"
    # The bootstrap's stand-ins for skills that failed to import.
    return not type(value).__name__.startswith("_Unharnessed")


def _signature(value: Any) -> str | None:
    try:
        text = str(inspect.signature(value))
    except (TypeError, ValueError):
        return None
    return text if len(text) <= _SIGNATURE_CAP else text[: _SIGNATURE_CAP - 1] + "…"


def _describe(name: str, value: Any) -> dict[str, Any]:
    kind = type(value)
    type_name = "class" if isinstance(value, type) else kind.__name__
    row: dict[str, Any] = {"name": name[:_NAME_CAP], "type": type_name[:_TYPE_CAP], "rev": f"{id(value):x}"}
    if isinstance(value, _SCALARS):
        # numpy's scalars subclass these: their str is the bare number.
        text = repr(value) if kind.__module__ == "builtins" else str(value)
        if len(text) <= _VALUE_CAP:
            row["value"] = text
        return row
    if isinstance(value, (types.FunctionType, type)):
        signature = _signature(value)
        if signature is not None:
            row["signature"] = signature
        return row
    for base, unit in _SIZED:
        if isinstance(value, base):
            if kind is str and len(value) <= _VALUE_CAP and "\n" not in value:
                row["value"] = repr(value)
            else:
                row["len"] = len(value)
                row["unit"] = unit
            return row
    if kind.__module__.partition(".")[0] in _SHAPE_MODULES:
        shape = getattr(value, "shape", None)
        if shape == ():
            # A numpy scalar: its value says more than its empty shape.
            text = str(value)
            if len(text) <= _VALUE_CAP:
                row["value"] = text
        elif isinstance(shape, tuple) and all(isinstance(n, int) for n in shape):
            row["shape"] = list(shape)
            dtype = getattr(value, "dtype", None)
            if dtype is not None and kind.__name__ != "DataFrame":
                row["dtype"] = str(dtype)[:_TYPE_CAP]
    return row


def describe(ns: dict[str, Any], skip: set[str]) -> list[dict[str, Any]]:
    """One line per variable the agent made, in the order it made them."""
    rows: list[dict[str, Any]] = []
    for name, value in list(ns.items()):
        if len(rows) >= _LIST_CAP:
            break
        if not _listed(name, value, skip):
            continue
        try:
            rows.append(_describe(name, value))
        except Exception:  # noqa: BLE001 - one odd value must not hide the others
            rows.append({"name": name[:_NAME_CAP], "type": type(value).__name__[:_TYPE_CAP], "rev": f"{id(value):x}"})
    return rows


def lookup(ns: dict[str, Any], skip: set[str], name: str) -> Any:
    if name not in ns or not _listed(name, ns[name], skip):
        raise KeyError("Unknown variable")
    return ns[name]


_CONTAINERS = (dict, list, tuple, set, frozenset, collections.deque)


class _More:
    """What a bounded copy leaves out, shown where it was."""

    def __init__(self, count: int | None) -> None:
        self.count = count

    def __repr__(self) -> str:
        return "…" if self.count is None else f"… {self.count} more"


class _SetView:
    """A bounded set in its kept order: rebuilding a set would scatter
    `… N more` among the hashed items."""

    def __init__(self, items: list[Any], frozen: bool) -> None:
        self.items = items
        self.frozen = frozen

    def __repr__(self) -> str:
        body = "{" + ", ".join(map(repr, self.items)) + "}"
        return f"frozenset({body})" if self.frozen else body


def _is_container(value: Any, exact: bool) -> bool:
    return type(value) in _CONTAINERS if exact else isinstance(value, _CONTAINERS)


def _from_back(items: Any, size: int, limit: int) -> Any:
    """`items` from the last one backwards, at most `limit` of them."""
    try:
        return reversed(items)
    except TypeError:
        # A set has no reverse order: walk it once, keeping only the end.
        return reversed(collections.deque(items, maxlen=min(size, limit)))


def _bounded(value: Any, budget: list[int], depth: int, exact: bool = False) -> Any:
    """A copy of builtin containers small enough to format. Each item kept
    costs one from the budget, its own items included, taken alternately
    from the front and the back, and may spend at most half of what is left
    unless it is the last; what the budget does not reach is one `… N more`
    between them. Past the depth, a container is one `…`. With
    `exact`, only the builtin types themselves are copied, so a subclass
    keeps its own `repr`."""
    if type(value) is str if exact else isinstance(value, str):
        return value if len(value) <= 300 else value[:300] + "…"
    if not _is_container(value, exact):
        return value
    if depth >= _PREVIEW_DEPTH:
        return _More(None)
    size = len(value)
    is_dict = isinstance(value, dict)
    items = value.items() if is_dict else value
    front, back = iter(items), _from_back(items, size, budget[0])
    head: list[Any] = []
    tail: list[Any] = []
    while len(head) + len(tail) < size and budget[0] > 0:
        budget[0] -= 1
        # Front first, so a cut container always opens with its first item.
        side, source = (head, front) if len(head) <= len(tail) else (tail, back)
        item = next(source)
        child = item[1] if is_dict else item
        # One item may spend at most half of what is left, unless it is the
        # last to take, so one big item cannot hide all the items after it.
        last = len(head) + len(tail) + 1 == size
        allowed = budget[0] if last else (budget[0] + 1) // 2
        share = [allowed]
        if not share[0] and depth + 1 < _PREVIEW_DEPTH and _is_container(child, exact) and len(child):
            # Nothing left to show inside it: an empty shell like `(… 2 more,)`
            # says less than counting it with the rest.
            break
        bounded = _bounded(child, share, depth + 1, exact)
        budget[0] -= allowed - share[0]
        side.append((item[0], bounded) if is_dict else bounded)
    hidden = size - len(head) - len(tail)
    tail.reverse()
    if is_dict:
        out: Any = dict(head)
        if hidden:
            out[_More(hidden)] = _More(None)
        out.update(tail)
        return out
    kept = head + ([_More(hidden)] if hidden else []) + tail
    if isinstance(value, tuple):
        return tuple(kept)
    if isinstance(value, collections.deque):
        # A cut copy holds at most `size` items, so it fits the original maxlen.
        return collections.deque(kept, value.maxlen)
    if isinstance(value, (set, frozenset)):
        if hidden or (exact and kept):
            # Kept in iteration order, as `repr` lists them.
            return _SetView(kept, isinstance(value, frozenset))
        try:
            return frozenset(kept) if isinstance(value, frozenset) else set(kept)
        except TypeError:
            # A bounded element that is no longer hashable.
            return kept
    return kept


def _children(value: Any) -> Any:
    return itertools.chain.from_iterable(value.items()) if type(value) is dict else iter(value)


def _fits(value: Any) -> bool:
    """Whether the builtin containers in `value` hold at most the preview
    budget of items in all, at any depth, counting a container each time it
    appears, as `repr` shows it. Iterative, and stops as soon as they do not."""
    budget = _PREVIEW_BUDGET - len(value)
    if budget < 0:
        return False
    path = {id(value)}
    stack = [(id(value), _children(value))]
    while stack:
        key, children = stack[-1]
        for item in children:
            # A container inside itself is a cycle: `repr` shows it as `[...]`.
            if type(item) in _CONTAINERS and id(item) not in path:
                budget -= len(item)
                if budget < 0:
                    return False
                path.add(id(item))
                stack.append((id(item), _children(item)))
                break
        else:
            stack.pop()
            path.discard(key)
    return True


def bounded_repr(value: Any) -> str:
    """`repr(value)`, except that a builtin container holding more than the
    preview budget is formatted from a bounded copy: one line, the first and
    last items, and `… N more` for the rest. Anything else, and a container
    within the budget, is exactly `repr(value)`."""
    if type(value) in _CONTAINERS and not _fits(value):
        return repr(_bounded(value, [_PREVIEW_BUDGET], 0, exact=True))
    return repr(value)


def _source_line(value: Any) -> str:
    name = getattr(value, "__name__", "?")
    if isinstance(value, type):
        bases = ", ".join(base.__name__ for base in value.__bases__ if base is not object)
        head = f"class {name}({bases}):" if bases else f"class {name}:"
    else:
        prefix = "async def" if inspect.iscoroutinefunction(value) else "def"
        head = f"{prefix} {name}{_signature(value) or '(…)'}:"
    doc = inspect.getdoc(value)
    if not doc:
        return head
    lines = f'"""{doc}"""'.splitlines()
    return head + "\n" + "\n".join("    " + line if line else "" for line in lines)


def _format(value: Any) -> tuple[str, str]:
    """The preview's text, and how it reads: `text` wraps, `code` keeps its columns."""
    if isinstance(value, str):
        return value, "text"
    if isinstance(value, (types.FunctionType, type)):
        return _source_line(value), "code"
    if isinstance(value, (dict, list, tuple, set, frozenset, collections.deque)):
        bounded = _bounded(value, [_PREVIEW_BUDGET], 0)
        return pprint.pformat(bounded, width=60, compact=True, sort_dicts=False), "code"
    return repr(value), "code"


def _cap(text: str) -> tuple[str, bool]:
    lines = text.splitlines()
    truncated = len(lines) > _PREVIEW_LINES or len(text) > _PREVIEW_CHARS
    text = "\n".join(lines[:_PREVIEW_LINES])
    if len(text) > _PREVIEW_CHARS:
        text = text[:_PREVIEW_CHARS]
    return text, truncated


def preview(value: Any) -> dict[str, Any]:
    """A bounded preview of `value`, formatted on a worker thread under a
    deadline: a slow or hanging `__repr__` gives up instead of stalling."""
    outcome: dict[str, Any] = {}

    def run() -> None:
        try:
            text, style = _format(value)
            text, truncated = _cap(text)
            outcome.update(preview=text, style=style, truncated=truncated)
        except BaseException as exc:  # noqa: BLE001 - a broken __repr__ is the preview's answer
            outcome["error"] = f"{type(exc).__name__}: {exc}"[:300]

    worker = threading.Thread(target=run, name="unharnessed-preview", daemon=True)
    worker.start()
    worker.join(_PREVIEW_TIMEOUT)
    if worker.is_alive():
        raise TimeoutError("The value took too long to show")
    if "error" in outcome:
        raise ValueError(outcome["error"])
    return outcome
