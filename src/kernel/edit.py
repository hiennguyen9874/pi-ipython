# edit(path, old, new): replace exactly one occurrence of `old` in a text file and return the change
# as a short diff with line numbers (#106). The Kernel bootstrap binds `edit` unless the
# `editHelper` config is off. The diff is the return value's repr, not printed, so a Cell shows it
# only when `edit(...)` is its trailing expression.

from __future__ import annotations

import difflib
import os

__all__ = ["EditError", "EditResult", "edit"]

MAX_DIFF_CHARS = 3000
MAX_LISTED_LINES = 20
# Past this many changed lines on either side, list old then new lines instead of matching them up: the diff is
# capped anyway, and difflib's matching grows quadratically.
MAX_MATCHED_LINES = 400


class EditError(ValueError):
    """`old` did not occur exactly once, or the arguments cannot make a change; nothing was written."""


class EditResult:
    """What `edit()` changed: `path`, the first changed `line` (1-based), and the `diff` its repr shows."""

    __slots__ = ("path", "line", "diff")

    def __init__(self, path: str, line: int, diff: str) -> None:
        self.path = path
        self.line = line
        self.diff = diff

    def __repr__(self) -> str:
        return self.diff

    __str__ = __repr__


def edit(path: str | os.PathLike[str], old: str, new: str) -> EditResult:
    """Replace the one occurrence of `old` in the file at `path` with `new`, keeping the file's
    mode and newline style, and return an `EditResult` whose repr is the diff (capped at 3,000
    characters). Raise `EditError` and write nothing unless `old` occurs exactly once."""
    path = os.fspath(path)
    if not isinstance(old, str) or not isinstance(new, str):
        raise TypeError("edit() takes old and new as str")
    if not old:
        raise EditError("edit(): old is empty; pass the exact text to replace")
    with open(path, "rb") as f:
        raw = f.read()
    # surrogateescape round-trips bytes that are not UTF-8, so the rest of the file is written back unchanged.
    text = raw.decode("utf-8", "surrogateescape")
    old, new = _match_newlines(text, old, new)
    if old == new:
        raise EditError("edit(): old and new are the same; nothing to change")
    starts = _find_all(text, old)
    if len(starts) != 1:
        raise EditError(_count_message(path, text, starts))
    start = starts[0]
    updated = text[:start] + new + text[start + len(old):]
    with open(path, "wb") as f:
        f.write(updated.encode("utf-8", "surrogateescape"))
    return EditResult(path, *_diff(path, text, updated, start, len(old), len(new)))


def _match_newlines(text: str, old: str, new: str) -> tuple[str, str]:
    """In a file whose every line ends in CRLF, match and write `old` and `new` with CRLF too."""
    crlf = text.count("\r\n")
    if crlf == 0 or crlf != text.count("\n"):
        return old, new
    to_crlf = lambda s: s.replace("\r\n", "\n").replace("\n", "\r\n")  # noqa: E731
    return to_crlf(old), to_crlf(new)


def _find_all(text: str, old: str) -> list[int]:
    """Every start of `old`, overlapping ones included: "aa" in "aaa" is ambiguous."""
    starts = []
    i = text.find(old)
    while i != -1:
        starts.append(i)
        i = text.find(old, i + 1)
    return starts


def _count_message(path: str, text: str, starts: list[int]) -> str:
    if not starts:
        # A pure-CRLF file was handled by _match_newlines; this one mixes line endings.
        crlf = " The file has some CRLF line endings: include the \\r in old where it has one." if "\r\n" in text else ""
        return f"edit(): found 0 matches of old in {path}; nothing written. Read the current text and copy old from it exactly.{crlf}"
    lines = sorted({text.count("\n", 0, i) + 1 for i in starts[:MAX_LISTED_LINES]})
    listed = ", ".join(map(str, lines)) + (", …" if len(starts) > MAX_LISTED_LINES else "")
    where = "line" if len(lines) == 1 and len(starts) <= MAX_LISTED_LINES else "lines"
    return f"edit(): found {len(starts)} matches of old in {path}, at {where} {listed}; nothing written. Include more surrounding text so old occurs once."


def _lines(text: str) -> list[str]:
    lines = text.split("\n")
    if len(lines) > 1 and lines[-1] == "":
        lines.pop()
    return lines


def _shown(line: str) -> str:
    line = line[:-1] if line.endswith("\r") else line
    return line.encode("utf-8", "surrogateescape").decode("utf-8", "replace")


def _diff(path: str, before: str, after: str, start: int, old_len: int, new_len: int) -> tuple[int, str]:
    """The first changed line, and the changed lines with one line of context: `- n` old line n, `+ n` new line n."""
    first = before.count("\n", 0, start)
    old_last = before.count("\n", 0, start + old_len)
    new_last = after.count("\n", 0, start + new_len)
    a, b = _lines(before), _lines(after)
    lo = max(0, first - 1)
    a_hi, b_hi = min(len(a), old_last + 2), min(len(b), new_last + 2)
    width = len(str(max(a_hi, b_hi)))
    body: list[str] = []
    changed: int | None = None

    def row(mark: str, n: int, line: str) -> str:
        shown = _shown(line)
        return f"{mark} {n:>{width}} {shown}" if shown else f"{mark} {n:>{width}}"

    old_rows, new_rows = a[lo:a_hi], b[lo:b_hi]
    if max(len(old_rows), len(new_rows)) > MAX_MATCHED_LINES + 2:
        # Unchanged lines at either end are cheap to trim; whatever is left is listed whole.
        head = 0
        while head < min(len(old_rows), len(new_rows)) and old_rows[head] == new_rows[head]:
            head += 1
        tail = 0
        while tail < min(len(old_rows), len(new_rows)) - head and old_rows[-1 - tail] == new_rows[-1 - tail]:
            tail += 1
        ctx_head, ctx_tail = max(0, head - 1), max(0, tail - 1)
        groups = [[
            ("equal", ctx_head, head, ctx_head, head),
            ("replace", head, len(old_rows) - tail, head, len(new_rows) - tail),
            ("equal", len(old_rows) - tail, len(old_rows) - ctx_tail, len(new_rows) - tail, len(new_rows) - ctx_tail),
        ]]
    else:
        groups = difflib.SequenceMatcher(None, old_rows, new_rows, autojunk=False).get_grouped_opcodes(1)
    for n, group in enumerate(groups):
        if n:
            body.append("  " + " " * width + " …")
        for tag, i1, i2, j1, j2 in group:
            if tag == "equal":
                body += [row(" ", lo + i + 1, a[lo + i]) for i in range(i1, i2)]
                continue
            if i1 == i2 and j1 == j2:
                continue
            if changed is None:
                changed = lo + (i1 if i1 < i2 else j1) + 1
            body += [row("-", lo + i + 1, a[lo + i]) for i in range(i1, i2)]
            body += [row("+", lo + j + 1, b[lo + j]) for j in range(j1, j2)]
    if not body:
        body = ["(only line endings or the final newline changed)"]
    line = changed or first + 1
    return line, _cap(f"Edited {path}:{line}", body)


def _cap(header: str, body: list[str]) -> str:
    text = "\n".join([header, *body])
    if len(text) <= MAX_DIFF_CHARS:
        return text
    kept = [header]
    size = len(header)
    for i, line in enumerate(body):
        note = f"… diff cut at {MAX_DIFF_CHARS} characters; {len(body) - i} more lines. Read the file for the rest."
        if size + 1 + len(line) + 1 + len(note) > MAX_DIFF_CHARS:
            room = MAX_DIFF_CHARS - size - 2 - len(note)
            # A line too long for the room is cut, so a minified file still shows the start of the change.
            if room > 20:
                kept.append(line[:room - 1] + "…")
            kept.append(note)
            break
        kept.append(line)
        size += 1 + len(line)
    return "\n".join(kept)
