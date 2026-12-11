"""Free-query planning (cells, swaps, masks) and the recorded direction bits."""
import tempfile
import unittest
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None

MANIFEST = {
    "elements": {"structure": [{"class": "IfcSlab"}, {"class": "IfcWall", "floor": 1}],
                 "plumbing": [{"class": "IfcFlowSegment"}, {"class": "IfcFlowFitting"}, {"class": "IfcFlowSegment"}]},
    "floors": [{"name": "0"}, {"name": "1"}],
    "cells": [{"a": "structure", "b": "plumbing", "pairCount": 3, "file": "pairs-structure-plumbing.bin"}],
}


@unittest.skipIf(np is None, "Install numpy for the demo query tests")
class DemoQueryTests(unittest.TestCase):
    def test_answers_in_either_order_with_the_bits_swapped(self):
        from backend.demo_query import answer

        pairs, flags = np.array([[0, 0], [0, 1], [1, 2]]), np.array([1, 2, 3], dtype=np.uint8)
        forward = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, pairs, flags)
        self.assertEqual(forward["pairs"], [[0, 0, 1], [0, 1, 2], [1, 2, 3]])
        self.assertEqual(forward["counts"], {"total": 3, "fromAOnly": 1, "fromBOnly": 1, "both": 1})
        backward = answer(MANIFEST, {"discipline": "plumbing", "classes": ["IfcFlowSegment"]},
                          {"discipline": "structure"}, pairs, flags)
        self.assertTrue(backward["swapped"])
        self.assertEqual(backward["pairs"], [[0, 0, 2], [2, 1, 3]])
        self.assertEqual(backward["selection"]["a"]["elements"], 2)
        self.assertIn("backend: keep the pairs inside the masks", backward["query"]["plan"][1])

    def test_without_direction_runs_the_counts_are_unknown(self):
        from backend.demo_query import answer

        result = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, np.array([[0, 0]]))
        self.assertEqual(result["counts"], {"total": 1, "fromAOnly": None, "fromBOnly": None, "both": None})
        self.assertEqual(result["pairs"], [[0, 0, 0]])

    def test_rejects_what_the_bundle_cannot_answer(self):
        from backend.demo_query import QueryError, side_mask, stored_cell

        with self.assertRaises(QueryError):
            stored_cell(MANIFEST, "structure", "structure")
        with self.assertRaises(QueryError):
            stored_cell(MANIFEST, "structure", "electrical")
        with self.assertRaises(QueryError) as missing:
            side_mask(MANIFEST, {"discipline": "structure", "floors": [1]})  # element 0 has no floor index
        self.assertEqual(missing.exception.code, "not_available")
        manifest = {**MANIFEST, "elements": {**MANIFEST["elements"], "structure": [{"class": "IfcSlab", "floor": 0},
                                                                                     {"class": "IfcWall", "floor": 1}]}}
        self.assertEqual(side_mask(manifest, {"discipline": "structure", "floors": [1]}).tolist(), [False, True])
        with self.assertRaises(QueryError):
            side_mask(manifest, {"discipline": "structure", "floors": [2]})


@unittest.skipIf(np is None, "Install numpy for the demo query tests")
class DirectionBitsTests(unittest.TestCase):
    def test_bits_follow_the_recorded_order(self):
        from backend.demo_directions import flags_for

        recorded = np.array([[0, 1], [0, 6], [2, 2]])
        flags = flags_for(recorded, [[0, 6], [2, 2]], [[0, 1], [0, 6]])
        self.assertEqual(flags.tolist(), [2, 3, 1])
        with self.assertRaises(ValueError):
            flags_for(recorded, [[0, 6]], [[0, 1]])  # (2, 2) found by neither direction

    def test_stale_or_missing_bits_are_not_used(self):
        from backend.demo_directions import FOLDER, load_flags

        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(load_flags(root, "structure", "plumbing", 2))
            (Path(root) / FOLDER).mkdir()
            (Path(root) / FOLDER / "structure-plumbing.u8").write_bytes(bytes([1, 2, 3]))
            self.assertIsNone(load_flags(root, "structure", "plumbing", 2))
            self.assertEqual(load_flags(root, "structure", "plumbing", 3).tolist(), [1, 2, 3])


if __name__ == "__main__":
    unittest.main()
