"""The asyncio tasks and threads that cells started, for the host's out-of-band
`task_activity` request, and cancelling one of those tasks.

Runs on the request-reader thread beside a running cell, so nothing here may
call user code: only interpreter objects and types are inspected. A subclass of
`Thread` or `Task` may override any attribute or method, so their state is read
through the base classes, never through the instance. Only `asyncio.all_tasks()`
itself hashes each task and calls its `get_loop()` and `done()`.
"""

from __future__ import annotations

import asyncio
import concurrent.futures.thread as _executor
import contextvars
import functools
import inspect
import linecache
import secrets
import sys
import threading
import types
import weakref
from collections.abc import Iterator
from typing import Any

# Rows per kind in one answer; the counts stay exact.
_MAX_ROWS = 50
_MAX_TEXT = 200
_MAX_AWAIT_DEPTH = 100
CANCEL_MESSAGE = "Cancelled by the user"

# Opaque ids: a task is only ever resolved among the listed ones.
_task_ids: weakref.WeakKeyDictionary[asyncio.Task[Any], str] = weakref.WeakKeyDictionary()

# The instance dict through the base class, past any override of `__dict__` or `__getattribute__`.
_thread_dict = threading.Thread.__dict__["__dict__"].__get__
_type_qualname = type.__dict__["__qualname__"].__get__
# Base classes whose methods read a task's state: C and pure-Python tasks.
_TASK_BASES = tuple(dict.fromkeys(
    base for base in (asyncio.Task, getattr(asyncio.tasks, "_PyTask", asyncio.Task)) if isinstance(base, type)
))

# Objects alive when a cell started, by id: whatever is not in it started during the cell.
Snapshot = dict[int, "weakref.ref[Any]"]


def snapshot() -> Snapshot:
    """The work that is already running as a cell starts. Threads do not inherit
    the cell's context, and Python 3.11 does not expose a task's."""
    from . import repl

    alive: list[Any] = [work for work, *_ in _user_threads()]
    if not hasattr(asyncio.Task, "get_context") and repl._loop is not None:
        alive.extend(asyncio.all_tasks(repl._loop))
    return {id(work): weakref.ref(work) for work in alive}


def _in_snapshot(work: Any, known: Snapshot) -> bool:
    ref = known.get(id(work))
    return ref is not None and ref() is work


def _unwrap(fn: Any) -> tuple[str, Any, str | None]:
    """(name, code or None, cell id its context carries) of a callable."""
    from . import repl

    cell: str | None = None
    while True:
        # type(), never isinstance(): isinstance() falls back to a `__class__` an object may define.
        kind = type(fn)
        if issubclass(kind, functools.partial):
            func = functools.partial.func.__get__(fn)
            owner = func.__self__ if type(func) is types.BuiltinMethodType else None
            args = functools.partial.args.__get__(fn)
            if type(owner) is contextvars.Context and args:
                # asyncio.to_thread: partial(context.run, function, ...)
                cell = owner.get(repl._current_cell)
                fn = args[0]
            else:
                fn = func
        elif kind is types.MethodType:
            fn = fn.__func__
        else:
            break
    kind = type(fn)
    if kind is types.FunctionType:
        return fn.__qualname__, fn.__code__, cell
    if kind is types.BuiltinFunctionType:
        return fn.__qualname__, None, cell
    if issubclass(kind, type):
        return _type_qualname(fn), None, cell
    call = inspect.getattr_static(kind, "__call__", None)
    return _type_qualname(kind), call.__code__ if type(call) is types.FunctionType else None, cell


def _running_work_item(frame: types.FrameType | None) -> Any:
    """The item an executor worker is running, or None while it is idle."""
    run_code = _executor._WorkItem.run.__code__
    item = None
    while frame is not None:
        if frame.f_code is run_code:
            item = frame.f_locals.get("self")
        frame = frame.f_back
    return item


def _user_threads() -> Iterator[tuple[Any, str, str, str | None]]:
    """(identity, thread name, function, cell id if known) of each live thread
    that runs code which is not the runtime's own."""
    from . import repl

    frames: dict[int, types.FrameType] | None = None
    for thread in threading.enumerate():
        kind = type(thread)
        if issubclass(kind, (threading._MainThread, threading._DummyThread)):
            continue
        state = _thread_dict(thread)
        work: Any = thread
        fn = state.get("_target")
        if fn is _executor._worker:
            frames = sys._current_frames() if frames is None else frames
            work = _running_work_item(frames.get(state.get("_ident") or -1))
            if work is None:
                continue
            # 3.14 keeps (fn, args, kwargs) in `task`.
            fn = work.fn if hasattr(work, "fn") else work.task[0]
        elif fn is None:
            run = inspect.getattr_static(kind, "run")
            if run is threading.Thread.run:
                continue  # Finishing, or it had nothing to run.
            fn = state.get("function") if run is threading.Timer.run else run
        name, code, cell = _unwrap(fn)
        thread_name = state.get("_name")
        if code is None or repl._foreign_code(code):
            yield work, thread_name if type(thread_name) is str else "?", name, cell


def _coroutine_frame(coro: Any) -> tuple[Any, Any, Any]:
    """(code, frame, what it awaits) of a coroutine or generator."""
    if type(coro) is types.CoroutineType:
        return coro.cr_code, coro.cr_frame, coro.cr_await
    if type(coro) is types.GeneratorType:
        return coro.gi_code, coro.gi_frame, coro.gi_yieldfrom
    return None, None, None


def _waiting_at(coro: Any) -> tuple[str, str] | None:
    """Where a task waits: the innermost line of cell code, else its own line."""
    found: tuple[str, int] | None = None
    for depth in range(_MAX_AWAIT_DEPTH):
        _, frame, awaited = _coroutine_frame(coro)
        if frame is None:
            break
        filename, line = frame.f_code.co_filename, frame.f_lineno
        if line is not None and (depth == 0 or filename.startswith("<cell-")):
            found = filename, line
        coro = awaited
    if found is None:
        return None
    return f"{found[0]}:{found[1]}", linecache.getline(*found).strip()


def _user_tasks() -> Iterator[tuple[asyncio.Task[Any], Any, type]]:
    """(task, coroutine, the base class to read it through) of each pending task
    running code which is not the runtime's own."""
    from . import repl

    if repl._loop is None:
        return
    for task in asyncio.all_tasks(repl._loop):
        base = next((base for base in _TASK_BASES if issubclass(type(task), base)), None)
        if base is None:
            continue  # Not a Task: nothing to read it through.
        coro = base.get_coro(task)
        if not base.done(task) and repl._foreign_code(_coroutine_frame(coro)[0]):
            yield task, coro, base


def _coroutine_name(coro: Any) -> str:
    if type(coro) in (types.CoroutineType, types.GeneratorType):
        return coro.__qualname__
    return _type_qualname(type(coro))


def _scope(work: Any, cell: str | None, executing: tuple[str, Snapshot] | None) -> str:
    if executing is None:
        return "background"
    current = cell == executing[0] if cell is not None else not _in_snapshot(work, executing[1])
    return "cell" if current else "background"


def _list() -> dict[str, Any]:
    from . import repl

    executing = repl._executing
    tasks: list[dict[str, Any]] = []
    for task, coro, base in _user_tasks():
        get_context = getattr(base, "get_context", None)
        if get_context is None:
            scope = _scope(task, None, executing)
        else:
            cell = get_context(task).get(repl._current_cell)
            scope = "cell" if executing is not None and cell == executing[0] else "background"
        at = _waiting_at(coro)
        name = base.get_name(task)
        tasks.append(
            {
                "id": _task_ids.setdefault(task, secrets.token_hex(16)),
                "name": (name if type(name) is str else "?")[:_MAX_TEXT],
                "function": _coroutine_name(coro)[:_MAX_TEXT],
                **({"location": at[0][:_MAX_TEXT], "line": at[1][:_MAX_TEXT]} if at else {}),
                "scope": scope,
                "cancelling": base.cancelling(task) > 0,
            }
        )
    threads = [
        {"name": name[:_MAX_TEXT], "function": function[:_MAX_TEXT], "scope": _scope(work, cell, executing)}
        for work, name, function, cell in _user_threads()
    ]
    # all_tasks() is a set: keep the rows still between two refreshes.
    tasks.sort(key=lambda row: (len(row["name"]), row["name"], row["id"]))
    threads.sort(key=lambda row: row["name"])
    return {
        "tasks": tasks[:_MAX_ROWS],
        "threads": threads[:_MAX_ROWS],
        "omitted": max(0, len(tasks) - _MAX_ROWS) + max(0, len(threads) - _MAX_ROWS),
        "backgroundTasks": sum(row["scope"] == "background" for row in tasks),
        "backgroundThreads": sum(row["scope"] == "background" for row in threads),
    }


def task_activity(action: str, task_id: str | None = None) -> dict[str, Any]:
    """List the work, or ask one listed task to stop. A cancel is a request: it
    runs when the event loop is free, and the task may ignore it."""
    from . import repl

    if action == "list":
        return _list()
    if action != "cancel":
        raise ValueError("Unknown task activity action")
    for task, _, _ in _user_tasks():
        if _task_ids.get(task) == task_id:
            assert repl._loop is not None
            repl._loop.call_soon_threadsafe(task.cancel, CANCEL_MESSAGE)
            return {"taskId": task_id, "cancelled": True}
    return {"taskId": task_id, "cancelled": False}
