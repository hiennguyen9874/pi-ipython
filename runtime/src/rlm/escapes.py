r"""Find backslash escapes in a Cell's non-raw string literals that likely do not mean what the model meant.

Python keeps an invalid escape such as ``'\s'`` as a backslash and the letter,
with only a ``SyntaxWarning``, and silently turns valid ones such as ``'\b'``
(backspace) or ``'\1'`` (``chr(1)``) into other characters. The Cell still
runs; ``escape_note`` names each flagged literal so the model can fix it.
"""

from __future__ import annotations

import io
import tokenize
from dataclasses import dataclass

# Escapes that mean what they say. \b and octal escapes are valid but usually a
# regex word boundary or backreference written without the r prefix.
_VALID = frozenset("\n\r\\'\"afnrtvx")
_STR_ONLY = frozenset("NuU")
_OCTAL = frozenset("01234567")
_STARTS = {getattr(tokenize, name) for name in ("FSTRING_START", "TSTRING_START") if hasattr(tokenize, name)}
_MIDDLES = {getattr(tokenize, name) for name in ("FSTRING_MIDDLE", "TSTRING_MIDDLE") if hasattr(tokenize, name)}
_ENDS = {getattr(tokenize, name) for name in ("FSTRING_END", "TSTRING_END") if hasattr(tokenize, name)}

_MAX_LITERAL_EXCERPTS = 5
_MAX_LITERAL_CHARS = 60
_MAX_ESCAPE_DETAILS = 3


@dataclass(frozen=True)
class _Finding:
    start: tuple[int, int]
    literal: str
    escapes: list[str]
    is_bytes: bool = False


def _escapes(body: str, is_bytes: bool) -> dict[str, None]:
    """The flagged escapes in a literal's body, each once, in order of appearance."""
    found: dict[str, None] = {}
    i = body.find("\\")
    while i != -1 and i + 1 < len(body):
        nxt = body[i + 1]
        end = i + 2
        if nxt in _OCTAL:
            while end < min(i + 4, len(body)) and body[end] in _OCTAL:
                end += 1
            flagged = True
        else:
            flagged = nxt == "b" or not (nxt in _VALID or (nxt in _STR_ONLY and not is_bytes))
        if flagged:
            found[body[i:end]] = None
        i = body.find("\\", end)
    return found


def _meaning(escape: str, is_bytes: bool) -> str:
    if escape == "\\b":
        return "\\b is a backspace"
    if escape[1] in _OCTAL:
        value = int(escape[1:], 8)
        return f"{escape} is byte {value % 256}" if is_bytes else f"{escape} is chr({value})"
    if escape[1] in "{}":
        return f"{escape} is an invalid escape"
    return f"{escape} is invalid, kept as backslash + {escape[1]}"


def _shorten(literal: str) -> str:
    first = literal.split("\n", 1)[0]
    if first != literal or len(first) > _MAX_LITERAL_CHARS:
        return first[:_MAX_LITERAL_CHARS] + "…"
    return first


def _source_span(lines: list[str], start: tuple[int, int], end: tuple[int, int]) -> str:
    (srow, scol), (erow, ecol) = start, end
    if srow == erow:
        return lines[srow - 1][scol:ecol]
    return lines[srow - 1][scol:] + "".join(lines[srow:erow - 1]) + lines[erow - 1][:ecol]


def find_suspicious_escapes(code: str) -> list[_Finding]:
    """Find non-raw literals with flagged escapes; skip comments and untokenizable code."""
    # Use the same universal newlines for tokenization and source coordinates.
    source = io.StringIO(code, newline=None)
    lines = source.readlines()
    source.seek(0)
    found: list[_Finding] = []
    # One entry per open f-string (3.12+ tokenizes them in parts): start, raw, escapes.
    open_fstrings: list[tuple[tuple[int, int], bool, dict[str, None]]] = []
    try:
        for tok in tokenize.generate_tokens(source.readline):
            if tok.type == tokenize.STRING:
                prefix_len = len(tok.string) - len(tok.string.lstrip("bBrRuUfFtT"))
                prefix = tok.string[:prefix_len].lower()
                if "r" in prefix:
                    continue
                quote = 3 if tok.string[prefix_len:prefix_len + 3] in ('"""', "'''") else 1
                escapes = _escapes(tok.string[prefix_len + quote:-quote], "b" in prefix)
                if escapes:
                    found.append(_Finding(tok.start, tok.string, list(escapes), "b" in prefix))
            elif tok.type in _STARTS:
                open_fstrings.append((tok.start, "r" in tok.string.lower(), {}))
            elif tok.type in _MIDDLES and open_fstrings and not open_fstrings[-1][1]:
                body = tok.string
                if body.endswith("\\"):
                    # A field brace can be split off into its own token.
                    row, col = tok.end
                    following = lines[row - 1][col:col + 1]
                    if following in ("{", "}"):
                        body += following
                escapes = open_fstrings[-1][2]
                escapes.update(_escapes(body, False))
            elif tok.type in _ENDS and open_fstrings:
                start, _raw, escapes = open_fstrings.pop()
                if escapes:
                    found.append(_Finding(start, _source_span(lines, start, tok.end), list(escapes)))
    except (tokenize.TokenError, SyntaxError):
        return []
    # f-strings close after the literals nested in them: report in source order.
    found.sort(key=lambda item: item.start)
    return found


def escape_note(code: str) -> str | None:
    """A short note naming each suspicious literal in ``code``, or None when there is none."""
    found = find_suspicious_escapes(code)
    if not found:
        return None
    lines = ["[escape note] Non-raw strings with backslash escapes. If a backslash is meant literally, add an r prefix: r'...' or rf'...'."]
    for item in found[:_MAX_LITERAL_EXCERPTS]:
        meanings = [_meaning(e, item.is_bytes) for e in item.escapes[:_MAX_ESCAPE_DETAILS]]
        extra = len(item.escapes) - _MAX_ESCAPE_DETAILS
        if extra > 0:
            meanings.append(f"{extra} more escape{'s' if extra != 1 else ''}")
        lines.append(f"- line {item.start[0]}: {_shorten(item.literal)} ({'; '.join(meanings)})")
    if len(found) > _MAX_LITERAL_EXCERPTS:
        locations = ", ".join(f"{item.start[0]}:{item.start[1] + 1}" for item in found[_MAX_LITERAL_EXCERPTS:])
        lines.append(f"- More literals (line:column): {locations}")
    return "\n".join(lines)
