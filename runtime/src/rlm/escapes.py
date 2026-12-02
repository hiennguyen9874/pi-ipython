r"""Find backslash escapes in a Cell's non-raw string literals that likely do not mean what the model meant.

Python keeps an invalid escape such as ``'\s'`` as a backslash and the letter,
with only a ``SyntaxWarning``, and silently turns valid ones such as ``'\b'``
(backspace) or ``'\1'`` (``chr(1)``) into other characters. The Cell still
runs; ``escape_note`` names each flagged literal so the model can fix it.
"""

from __future__ import annotations

import io
import tokenize

# Escapes that mean what they say. \b and octal escapes are valid but usually a
# regex word boundary or backreference written without the r prefix.
_VALID = frozenset("\n\r\\'\"afnrtvx")
_STR_ONLY = frozenset("NuU")
_OCTAL = frozenset("01234567")
_STARTS = {getattr(tokenize, name) for name in ("FSTRING_START", "TSTRING_START") if hasattr(tokenize, name)}
_MIDDLES = {getattr(tokenize, name) for name in ("FSTRING_MIDDLE", "TSTRING_MIDDLE") if hasattr(tokenize, name)}
_ENDS = {getattr(tokenize, name) for name in ("FSTRING_END", "TSTRING_END") if hasattr(tokenize, name)}

_MAX_LITERALS = 5
_MAX_LITERAL_CHARS = 60


def _escapes(body: str, is_bytes: bool) -> list[str]:
    """The flagged escapes in a literal's body, each once, in order of appearance."""
    found: list[str] = []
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
        if flagged and body[i:end] not in found:
            found.append(body[i:end])
        i = body.find("\\", end)
    return found


def _meaning(escape: str, is_bytes: bool) -> str:
    if escape == "\\b":
        return "\\b is a backspace"
    if escape[1] in _OCTAL:
        value = int(escape[1:], 8)
        return f"{escape} is byte {value}" if is_bytes else f"{escape} is chr({value})"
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


def find_suspicious_escapes(code: str) -> list[tuple[int, str, list[str], bool]]:
    """Each non-raw string literal with flagged escapes: (line, literal source, escapes, is_bytes).

    Comments and raw literals are skipped. Code that does not tokenize yields nothing.
    """
    lines = code.splitlines(keepends=True)
    found: list[tuple[tuple[int, int], str, list[str], bool]] = []
    # One entry per open f-string (3.12+ tokenizes them in parts): start, raw, escapes.
    open_fstrings: list[tuple[tuple[int, int], bool, list[str]]] = []
    try:
        for tok in tokenize.generate_tokens(io.StringIO(code).readline):
            if tok.type == tokenize.STRING:
                prefix_len = len(tok.string) - len(tok.string.lstrip("bBrRuUfFtT"))
                prefix = tok.string[:prefix_len].lower()
                if "r" in prefix:
                    continue
                quote = 3 if tok.string[prefix_len:prefix_len + 3] in ('"""', "'''") else 1
                escapes = _escapes(tok.string[prefix_len + quote:-quote], "b" in prefix)
                if escapes:
                    found.append((tok.start, tok.string, escapes, "b" in prefix))
            elif tok.type in _STARTS:
                open_fstrings.append((tok.start, "r" in tok.string.lower(), []))
            elif tok.type in _MIDDLES and open_fstrings and not open_fstrings[-1][1]:
                escapes = open_fstrings[-1][2]
                escapes.extend(e for e in _escapes(tok.string, False) if e not in escapes)
            elif tok.type in _ENDS and open_fstrings:
                start, _raw, escapes = open_fstrings.pop()
                if escapes:
                    found.append((start, _source_span(lines, start, tok.end), escapes, False))
    except (tokenize.TokenError, SyntaxError):
        return []
    # f-strings close after the literals nested in them: report in source order.
    found.sort(key=lambda item: item[0])
    return [(start[0], literal, escapes, is_bytes) for start, literal, escapes, is_bytes in found]


def escape_note(code: str) -> str | None:
    """A short note naming each suspicious literal in ``code``, or None when there is none."""
    found = find_suspicious_escapes(code)
    if not found:
        return None
    lines = ["[escape note] Non-raw strings with backslash escapes. If a backslash is meant literally, add an r prefix: r'...' or rf'...'."]
    for line, literal, escapes, is_bytes in found[:_MAX_LITERALS]:
        meanings = "; ".join(_meaning(e, is_bytes) for e in escapes)
        lines.append(f"- line {line}: {_shorten(literal)} ({meanings})")
    if len(found) > _MAX_LITERALS:
        lines.append(f"- and {len(found) - _MAX_LITERALS} more")
    return "\n".join(lines)
