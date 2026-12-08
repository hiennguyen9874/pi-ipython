# Outline: a compact view of a source file's structure (imports, constants, types, functions,
# and their 1-based line ranges), so the model can read only the lines it needs.
#
# Opt-in experiment (#69): the Kernel bootstrap binds `outline` only when the optional Kernel
# package `tree-sitter-language-pack` imports. The output format follows maki's `index` tool
# (references/maki/plugins/index), built on the language pack's `process()` instead of
# per-language extractors.

from __future__ import annotations

import os
import re
import stat
from typing import Any

import tree_sitter_language_pack as _tslp

__all__ = ["outline"]

MAX_FILE_BYTES = 2 * 1024 * 1024
DOWNLOAD_TIMEOUT_SECONDS = 30.0
MAX_SIGNATURE_CHARS = 160
MAX_LINE_CHARS = 120

# Section order and the structure kinds each section holds.
_SECTIONS = (
    ("mod", ("module", "namespace")),
    ("types", ("struct", "enum", "interface")),
    ("traits", ("trait",)),
    ("impls", ("impl",)),
    ("classes", ("class",)),
    ("fns", ("function", "method")),
    ("other", ("other",)),
)
# Kinds whose named children (methods, nested types) are listed under them.
_CONTAINERS = {"module", "namespace", "struct", "enum", "interface", "trait", "impl", "class"}
# Leading signature lines that are doc comments or attributes, not the declaration.
_PREAMBLE = re.compile(r"^\s*(//|/\*|\*|#\[|#!\[|--|;;|\(\*)")


def outline(path: str | os.PathLike[str]) -> str:
    """Return the Outline of a source file: line count, then imports, constants, types, and
    functions with signatures and 1-based inclusive ``[a-b]`` line ranges."""
    path = os.fspath(path)
    info = os.stat(path)
    mode = info.st_mode
    if stat.S_ISDIR(mode):
        raise IsADirectoryError(f"outline() takes a file, not a directory: {path}. Pass one of its source files.")
    # A FIFO or device would block or never end the read.
    if not stat.S_ISREG(mode):
        raise ValueError(f"outline() takes a regular file: {path}")
    if info.st_size > MAX_FILE_BYTES:
        raise _too_large(path)
    language = _tslp.detect_language_from_path(path)
    if not language:
        raise ValueError(f"outline() does not support {path}: unknown language. Read the file instead.")
    # In 2.x the deadline API moved onto Pack, and ProcessConfig takes a feature list.
    legacy_load = getattr(_tslp, "get_language_with_deadline", None)
    try:
        if legacy_load is None:
            grammar = _tslp.Pack.default().language_with_deadline(language, DOWNLOAD_TIMEOUT_SECONDS)
        else:
            grammar = legacy_load(language, DOWNLOAD_TIMEOUT_SECONDS)
    except Exception as error:
        if isinstance(error, getattr(_tslp, "AcquisitionTimeoutError", ())):
            raise RuntimeError(
                f"outline() timed out after {DOWNLOAD_TIMEOUT_SECONDS:g}s loading the {language} parser. "
                "Retry or download it ahead of time in the Kernel with "
                f"`from tree_sitter_language_pack import get_language; get_language({language!r})`. "
                "If offline, read the file instead."
            ) from None
        raise RuntimeError(
            f"outline() could not load the {language} parser ({type(error).__name__}: {error}). Read the file instead."
        ) from None
    with open(path, "rb") as file:
        # Bounded: the file may have grown since the stat.
        data = file.read(MAX_FILE_BYTES + 1)
    if len(data) > MAX_FILE_BYTES:
        raise _too_large(path)
    source = data.decode("utf-8", errors="replace")
    if legacy_load is None:
        config = _tslp.ProcessConfig(language=language, features=["structure", "imports", "symbols", "diagnostics"])
    else:
        config = _tslp.ProcessConfig(
            language=language, structure=True, imports=True, exports=False, symbols=True, diagnostics=True,
        )
    source_bytes = source.encode("utf-8")
    result = _tslp.process(source, config)
    # C entries may have neither a signature nor a body span. Use the grammar's
    # body field rather than guessing where a multiline declaration ends.
    c_root = None
    if language == "c" and any(
        _kind(item.kind) == "function" and not item.signature and item.body_span is None
        for item in result.structure
    ):
        from tree_sitter import Parser

        c_root = Parser(grammar).parse(source_bytes).root_node
    return _render(source_bytes, _line_count(source), result, c_root)


def _too_large(path: str) -> ValueError:
    return ValueError(f"{path} is too large to outline (over {MAX_FILE_BYTES} bytes); read the lines you need instead.")


def _line_count(source: str) -> int:
    return len(source.splitlines())


def _kind(value: Any) -> str:
    """Normalise a StructureKind / SymbolKind / severity to a lowercase name (``class_`` -> ``class``)."""
    text = getattr(value, "name", None) or str(value)
    return text.rsplit(".", 1)[-1].lower().rstrip("_")


def _first(span: Any) -> int:
    return span.start_line + 1


def _last(span: Any) -> int:
    # A span ending at column 0 ends on the previous line.
    end = span.end_line + 1
    if span.end_column == 0 and span.end_line > span.start_line:
        end -= 1
    return end


def _range(first: int, last: int) -> str:
    return f"[{first}]" if first == last else f"[{first}-{last}]"


def _compact(text: str) -> str:
    """One line: collapse whitespace and drop the padding a multi-line bracket leaves."""
    text = " ".join(text.split())
    text = re.sub(r"([(\[{]) ", r"\1", text)
    return re.sub(r",? ([)\]}])", r"\1", text)


def _clip(text: str, limit: int) -> str:
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _c_signature_end(root: Any, span: Any) -> int | None:
    node = root.named_descendant_for_byte_range(span.start_byte, span.end_byte)
    if node is None or node.byte_range != (span.start_byte, span.end_byte):
        return None
    if node.type == "declaration":
        return node.end_byte  # Prototype: no body to trim.
    if node.type == "function_definition":
        body = node.child_by_field_name("body")
        if body is not None:
            return body.start_byte
    return None


def _signature(item: Any, source: bytes, c_root: Any) -> str:
    """The declaration up to its body: the parser's signature, else the source before the body."""
    text = item.signature
    if not text and item.span is not None:
        end = item.body_span.start_byte if item.body_span is not None else None
        if end is None and c_root is not None and _kind(item.kind) == "function":
            end = _c_signature_end(c_root, item.span)
        text = source[item.span.start_byte : item.span.end_byte if end is None else end].decode("utf-8", errors="replace")
        if end is None:
            text = text.split("\n", 1)[0]
    lines = [line for line in (text or "").split("\n")]
    while len(lines) > 1 and (_PREAMBLE.match(lines[0]) or not lines[0].strip()):
        lines.pop(0)
    text = _compact(" ".join(lines)).rstrip("{:").rstrip()
    name = item.name
    if name and name not in text:
        text = f"{name} = {text}" if text else name
    return _clip(text or name or "", MAX_SIGNATURE_CHARS)


def _item_lines(item: Any, source: bytes, indent: str, c_root: Any) -> list[str]:
    if not item.name or item.span is None:
        return []
    decorators = [f"{indent}{_clip(_compact(d), MAX_LINE_CHARS)}" for d in item.decorators or []]
    lines = [*decorators, f"{indent}{_signature(item, source, c_root)} {_range(_first(item.span), _last(item.span))}"]
    if _kind(item.kind) in _CONTAINERS:
        for child in item.children or []:
            lines.extend(_item_lines(child, source, indent + "  ", c_root))
    return lines


def _inside(span: Any, items: list[Any]) -> bool:
    return any(
        item.span is not None and item.span.start_byte <= span.start_byte and span.end_byte <= item.span.end_byte
        for item in items
    )


def _render(source: bytes, line_count: int, result: Any, c_root: Any) -> str:
    out = [f"{line_count} lines"]
    errors = [d for d in result.diagnostics if _kind(d.severity) == "error"]
    if errors:
        first = min(_first(d.span) for d in errors if d.span is not None) if any(d.span for d in errors) else None
        where = f" (first at line {first})" if first else ""
        out.append(f"note: the file has syntax errors{where}; entries may be missing or wrong.")

    structure = [item for item in result.structure if item.name and item.span is not None]
    # Imports inside a function or module (such as a Rust test module's) are not the file's.
    imports = [i for i in result.imports if i.span is not None and not _inside(i.span, structure)]
    if imports:
        lo = min(_first(i.span) for i in imports)
        hi = max(_last(i.span) for i in imports)
        out += ["", f"imports: {_range(lo, hi)}"]
        seen: set[str] = set()
        for item in imports:
            text = _clip(_compact(item.source).rstrip(";"), MAX_LINE_CHARS)
            if text not in seen:
                seen.add(text)
                out.append(f"  {text}")

    consts = [
        s for s in result.symbols
        if _kind(s.kind) == "constant" and s.span is not None and not _inside(s.span, structure)
    ]
    if consts:
        out += ["", "consts:"]
        out += [f"  {s.name} {_range(_first(s.span), _last(s.span))}" for s in consts]

    for header, kinds in _SECTIONS:
        items = [item for item in structure if _kind(item.kind) in kinds]
        if items:
            out += ["", f"{header}:"]
            for item in items:
                out.extend(_item_lines(item, source, "  ", c_root))
    known = {kind for _, kinds in _SECTIONS for kind in kinds}
    rest = [item for item in structure if _kind(item.kind) not in known]
    if rest:
        out += ["", "other:"]
        for item in rest:
            out.extend(_item_lines(item, source, "  ", c_root))

    if len(out) == (2 if errors else 1):
        out.append("No imports, constants, types, or functions found; read the file instead.")
    return "\n".join(out)
