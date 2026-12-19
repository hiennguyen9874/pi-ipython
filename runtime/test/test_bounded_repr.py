"""Bounded repr of a Cell's large trailing-expression containers (pi-ipython #120)."""

from __future__ import annotations

import collections
import os
import pprint
import re
import sys
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
sys.path.insert(0, os.path.dirname(__file__))

from rlm import variables  # noqa: E402
from rlm.variables import _PREVIEW_BUDGET, _PREVIEW_DEPTH, bounded_repr  # noqa: E402
from test_repl import ReplProcess, one  # noqa: E402


class TrailingExpressionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.repl = ReplProcess()
        self.addCleanup(self.repl.close)
        self.repl.ready()

    def test_huge_list_is_bounded_quickly_and_underscore_is_the_full_list(self):
        started = time.monotonic()
        events = self.repl.execute("big", "list(range(10**6))")
        elapsed = time.monotonic() - started
        self.assertEqual(one(events, "done")["status"], "ok")
        text = one(events, "result")["text"]
        self.assertLess(elapsed, 5)
        self.assertLess(len(text), 10_000)
        self.assertNotIn("\n", text)
        self.assertTrue(text.startswith("[0, 1, 2, "), text[:40])
        self.assertTrue(text.endswith(", 999998, 999999]"), text[-40:])
        self.assertIn(f", … {10**6 - _PREVIEW_BUDGET} more, ", text)
        events = self.repl.execute("full", "(type(_).__name__, len(_), _[500_000])")
        self.assertEqual(one(events, "result")["text"], "('list', 1000000, 500000)")

    def test_small_container_matches_repr(self):
        code = "{'a': [1, 2, (3, 4)], 'b': {5}, 'c': 'x' * 1000}"
        events = self.repl.execute("small", code)
        self.assertEqual(one(events, "result")["text"], repr(eval(code)))


class BoundedReprTest(unittest.TestCase):
    def assertCount(self, text: str, hidden: int) -> None:
        self.assertIn(f"… {hidden} more", text)

    def test_first_and_last_items_with_the_count_between(self):
        n = 10_000
        text = bounded_repr(list(range(n)))
        head = (_PREVIEW_BUDGET + 1) // 2
        tail = _PREVIEW_BUDGET - head
        expected = "[" + ", ".join([*map(str, range(head)), f"… {n - _PREVIEW_BUDGET} more", *map(str, range(n - tail, n))]) + "]"
        self.assertEqual(text, expected)

    def test_each_container_type_keeps_its_form(self):
        n = 1000
        hidden = n - _PREVIEW_BUDGET
        cases = {
            "tuple": (tuple(range(n)), "(0, 1, ", ", 999)"),
            "dict": ({i: i for i in range(n)}, "{0: 0, 1: 1, ", ", 999: 999}"),
            "set": (set(range(n)), "{0, 1, ", ", 999}"),
            "frozenset": (frozenset(range(n)), "frozenset({0, 1, ", ", 999})"),
            "deque": (collections.deque(range(n)), "deque([0, 1, ", ", 999])"),
            "maxlen deque": (collections.deque(range(n), maxlen=n), "deque([0, 1, ", ", 999], maxlen=1000)"),
        }
        for name, (value, start, end) in cases.items():
            with self.subTest(name):
                text = bounded_repr(value)
                self.assertTrue(text.startswith(start), text[:40])
                self.assertTrue(text.endswith(end), text[-40:])
                self.assertCount(text, hidden)
                self.assertNotIn("\n", text)

    def test_nested_containers_are_bounded_at_each_level_within_one_budget(self):
        value = [list(range(1000)) for _ in range(1000)]
        text = bounded_repr(value)
        self.assertLess(len(text), 5_000)
        # Each row may spend half of what is left, so rows from both ends show,
        # each cut in its own middle.
        self.assertTrue(text.startswith("[[0, 1, 2, "), text[:40])
        self.assertTrue(text.endswith(", 998, 999]]"), text[-40:])
        hidden_rows = [int(n) for n in re.findall(r"\], … (\d+) more, \[", text)]
        self.assertEqual(len(hidden_rows), 1)
        self.assertGreater(hidden_rows[0], 900)

        value = {"rows": [list(range(1000)), list(range(1000))]}
        text = bounded_repr(value)
        # 'rows' and its two lists cost three; the first list may spend half of
        # the rest, and the last list what remains.
        first = (_PREVIEW_BUDGET - 2 + 1) // 2
        second = _PREVIEW_BUDGET - 3 - first
        self.assertEqual(text.count("…"), 2)
        self.assertCount(text, 1000 - first)
        self.assertCount(text, 1000 - second)

    def test_records_show_whole_rows_from_both_ends(self):
        n = 1000
        text = bounded_repr([(i, -i) for i in range(n)])
        kept = _PREVIEW_BUDGET // 3
        self.assertTrue(text.startswith("[(0, 0), (1, -1), "), text[:40])
        self.assertTrue(text.endswith(", (999, -999)]"), text[-40:])
        self.assertIn(f", … {n - kept} more, ", text)
        self.assertEqual(text.count("…"), 1)

        text = bounded_repr([{"id": i, "ok": True} for i in range(n)])
        self.assertTrue(text.startswith("[{'id': 0, 'ok': True}, "), text[:40])
        self.assertTrue(text.endswith(", {'id': 999, 'ok': True}]"), text[-40:])
        self.assertEqual(text.count("…"), 1)

    def test_deep_and_cyclic_nesting_over_budget_never_recurses_unbounded(self):
        deep: list = list(range(1000))
        for _ in range(10_000):
            deep = [deep]
        self.assertEqual(bounded_repr(deep), "[" * _PREVIEW_DEPTH + "…" + "]" * _PREVIEW_DEPTH)
        cyclic: list = list(range(1000))
        cyclic.append(cyclic)
        text = bounded_repr(cyclic)
        self.assertLess(len(text), 5_000)
        self.assertTrue(text.startswith("[0, 1, 2, "), text[:40])
        self.assertTrue(text.endswith(", 999, …]]]]"), text[-40:])

    def test_sets_inside_a_large_container_keep_repr_form(self):
        text = bounded_repr([set(), {1, 2}, frozenset({3})] + list(range(1000)))
        self.assertTrue(text.startswith("[set(), {1, 2}, frozenset({3}), 0, 1, "), text[:60])

    def test_nesting_past_the_depth_limit_is_elided_when_bounded(self):
        deep: list = list(range(1000))
        for _ in range(_PREVIEW_DEPTH + 2):
            deep = [deep]
        self.assertEqual(bounded_repr(deep), "[" * _PREVIEW_DEPTH + "…" + "]" * _PREVIEW_DEPTH)

    def test_within_budget_is_byte_identical_to_repr(self):
        cyclic: list = [1]
        cyclic.append(cyclic)
        deep: list = [1]
        for _ in range(_PREVIEW_DEPTH + 5):
            deep = [deep]
        values = [
            list(range(_PREVIEW_BUDGET)),
            {"a": [1, 2], "b": (3, {4, 5}), "c": "x" * 10_000},
            collections.deque(range(10), maxlen=20),
            frozenset({1, 2}),
            cyclic,
            deep,
            [],
            {},
        ]
        for value in values:
            with self.subTest(type(value).__name__):
                self.assertEqual(bounded_repr(value), repr(value))

    def test_non_builtin_types_are_byte_identical_to_repr(self):
        class MyList(list):
            pass

        class Opaque:
            def __repr__(self) -> str:
                return "<opaque>"

        point = collections.namedtuple("Point", "x y")
        values = [
            MyList(range(1000)),
            collections.OrderedDict((i, i) for i in range(1000)),
            collections.Counter(range(1000)),
            collections.defaultdict(int, {i: i for i in range(1000)}),
            point(list(range(1000)), 2),
            Opaque(),
            range(10**6),
            "y" * 10_000,
            12,
        ]
        for value in values:
            with self.subTest(type(value).__name__):
                self.assertEqual(bounded_repr(value), repr(value))

    def test_subclasses_nested_in_a_large_builtin_keep_their_repr(self):
        point = collections.namedtuple("Point", "x y")
        value = [point(1, 2)] * 1000
        text = bounded_repr(value)
        self.assertTrue(text.startswith("[Point(x=1, y=2), "), text[:40])
        self.assertCount(text, 1000 - _PREVIEW_BUDGET)

    @unittest.skipUnless(__import__("importlib").util.find_spec("pandas"), "pandas not installed")
    def test_dataframe_is_byte_identical_to_repr(self):
        import pandas as pd

        frame = pd.DataFrame({"a": range(10_000), "b": range(10_000)})
        self.assertEqual(bounded_repr(frame), repr(frame))


class VariablePreviewTest(unittest.TestCase):
    """The preview shares `_bounded`, so its large containers also keep their last items."""

    def test_small_preview_is_unchanged(self):
        value = {"a": list(range(50)), "b": {1, 2, 3}}
        self.assertEqual(variables.preview(value)["preview"], pprint.pformat(value, width=60, compact=True, sort_dicts=False))

    def test_large_preview_keeps_first_and_last_items(self):
        text = variables.preview(list(range(10_000)))["preview"]
        self.assertTrue(text.startswith("[0, 1, 2,"), text[:40])
        self.assertIn(f"… {10_000 - _PREVIEW_BUDGET} more", text)


if __name__ == "__main__":
    unittest.main()
