from __future__ import annotations

import sys
import unittest

from rlm.escapes import escape_note, find_suspicious_escapes


def flagged(code: str) -> list[tuple[int, str, list[str]]]:
    return [(line, literal, escapes) for line, literal, escapes, _is_bytes in find_suspicious_escapes(code)]


class FindSuspiciousEscapesTest(unittest.TestCase):
    def test_invalid_escapes_are_flagged_once_per_literal(self) -> None:
        self.assertEqual(flagged(r"re.sub('\s+\.\s+', '\d', s)"), [(1, r"'\s+\.\s+'", [r"\s", r"\."]), (1, r"'\d'", [r"\d"])])

    def test_backspace_and_octal_escapes_are_flagged(self) -> None:
        self.assertEqual(flagged(r"re.search('\bword\b', s)"), [(1, r"'\bword\b'", [r"\b"])])
        # An octal escape takes up to three digits; \8 and \9 are invalid, not octal.
        self.assertEqual(flagged(r"x = '\0 \12 \1234 \8'"), [(1, r"'\0 \12 \1234 \8'", [r"\0", r"\12", r"\123", r"\8"])])

    def test_intended_escapes_are_not_flagged(self) -> None:
        code = "x = 'a\\n\\t\\r\\\\ \\' \\\" \\a\\f\\v \\x41 \\N{BULLET} \\u00e9 \\U0001F600'\ny = 'one \\\ntwo'\n"
        self.assertEqual(flagged(code), [])

    def test_raw_strings_are_skipped(self) -> None:
        code = "\n".join([r"r'\s'", r"R'\b'", r"rb'\d'", r"Br'\1'", r"rf'\s{x}'", r"fR'\b{x}'", r'r"""\s"""', r"r'''\b'''"])
        self.assertEqual(flagged(code), [])

    def test_bytes_flag_str_only_escapes(self) -> None:
        found = find_suspicious_escapes(r"b'\N \u \x41 \d \1'")
        self.assertEqual(found, [(1, r"b'\N \u \x41 \d \1'", [r"\N", r"\u", r"\d", r"\1"], True)])

    def test_f_strings_are_scanned_outside_replacement_fields(self) -> None:
        self.assertEqual(flagged(r"f'\s{x}\d{{y}}'"), [(1, r"f'\s{x}\d{{y}}'", [r"\s", r"\d"])])
        self.assertEqual(flagged(r"f'{x:>10}\n{y!r}'"), [])

    @unittest.skipIf(sys.version_info < (3, 12), "nested same-quote f-strings need Python 3.12")
    def test_strings_nested_in_f_strings_are_reported_on_their_own(self) -> None:
        code = r'''f"{d['\s']} {f'\b{x}'} {r'\d'}\."'''
        self.assertEqual(flagged(code), [(1, code, [r"\."]), (1, r"'\s'", [r"\s"]), (1, r"f'\b{x}'", [r"\b"])])

    def test_quotes_inside_literals(self) -> None:
        code = "\n".join([
            r'''a = "it's \s"''',
            r'''b = 'say "\d"' ''',
            r'''c = """quote ' " \b"""''',
            r"d = 'esc \' \s'",
        ])
        literals = [line.split(" = ", 1)[1].strip() for line in code.splitlines()]
        self.assertEqual(
            flagged(code),
            [(1, literals[0], [r"\s"]), (2, literals[1], [r"\d"]), (3, literals[2], [r"\b"]), (4, literals[3], [r"\s"])],
        )

    def test_comments_are_skipped(self) -> None:
        self.assertEqual(flagged(r'''x = 1  # '\s' and "\b"''' + "\n" + r"# r'\d' '\1'"), [])

    def test_multiline_literal_reports_its_first_line(self) -> None:
        self.assertEqual(flagged('x = 1\ns = """\nfirst\n\\s"""\n'), [(2, '"""\nfirst\n\\s"""', [r"\s"])])

    def test_code_that_does_not_tokenize_yields_nothing(self) -> None:
        self.assertEqual(flagged("x = '\\s' + (\n"), [])


class EscapeNoteTest(unittest.TestCase):
    def test_no_note_without_suspicious_escapes(self) -> None:
        self.assertIsNone(escape_note(r"print(r'\s', '\n')"))

    def test_note_names_each_literal_and_suggests_raw_strings(self) -> None:
        note = escape_note("import re\nre.findall('\\s+', s)\nprint('\\b', b'\\1')\n")
        self.assertEqual(
            note,
            "[escape note] Non-raw strings with backslash escapes. If a backslash is meant literally, add an r prefix: r'...' or rf'...'.\n"
            "- line 2: '\\s+' (\\s is invalid, kept as backslash + s)\n"
            "- line 3: '\\b' (\\b is a backspace)\n"
            "- line 3: b'\\1' (\\1 is byte 1)",
        )

    def test_note_shortens_long_literals_and_caps_its_lines(self) -> None:
        long = "'" + "x" * 80 + "\\s'"
        multiline = '"""\\d\nmore"""'
        code = "\n".join([long, multiline] + ["'\\1'"] * 5)
        lines = escape_note(code).splitlines()
        self.assertEqual(lines[1], f"- line 1: '{'x' * 59}… (\\s is invalid, kept as backslash + s)")
        self.assertEqual(lines[2], '- line 2: """\\d… (\\d is invalid, kept as backslash + d)')
        self.assertEqual(lines[3], "- line 4: '\\1' (\\1 is chr(1))")
        self.assertEqual(lines[-1], "- and 2 more")
        self.assertEqual(len(lines), 7)


if __name__ == "__main__":
    unittest.main()
