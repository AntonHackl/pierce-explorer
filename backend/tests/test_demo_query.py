"""Free-query planning (cells, swaps, masks) and the recorded direction bits."""
import tempfile
import unittest
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None

MANIFEST = {
    "elements": {"structure": [{"class": "IfcSlab"}, {"class": "IfcWall"}],
                 "plumbing": [{"class": "IfcFlowSegment"}, {"class": "IfcFlowFitting"}, {"class": "IfcFlowSegment"}]},
    "floors": [{"name": "0"}, {"name": "1"}],
    "cells": [{"a": "structure", "b": "plumbing", "pairCount": 3, "file": "pairs-structure-plumbing.bin"}],
}
# The counts only containment and intersection fill in.
NOT_TESTED = {"insideAInB": None, "insideBInA": None, "ambiguous": None}


@unittest.skipIf(np is None, "Install numpy for the demo query tests")
class DemoQueryTests(unittest.TestCase):
    def test_answers_in_either_order_with_the_bits_swapped(self):
        from backend.demo_query import answer

        pairs, flags = np.array([[0, 0], [0, 1], [1, 2]]), np.array([1, 2, 3], dtype=np.uint8)
        forward = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, pairs, flags)
        self.assertEqual(forward["pairs"], [[0, 0, 1], [0, 1, 2], [1, 2, 3]])
        self.assertEqual(forward["counts"], {"total": 3, "fromAOnly": 1, "fromBOnly": 1, "both": 1, **NOT_TESTED})
        backward = answer(MANIFEST, {"discipline": "plumbing", "classes": ["IfcFlowSegment"]},
                          {"discipline": "structure"}, pairs, flags)
        self.assertTrue(backward["swapped"])
        self.assertEqual(backward["pairs"], [[0, 0, 2], [2, 1, 3]])
        self.assertEqual(backward["selection"]["a"]["elements"], 2)
        self.assertEqual("backend: keep the recorded pairs inside the masks", backward["query"]["plan"][1])

    def test_masks_in_the_worker_encoding(self):
        from backend.demo_query import BACKEND, WORKER, answer, inside, mask_text, stored_masks, worker_masks

        # Object o is bit o % 8 of byte o // 8: objects 0 and 8 set -> bytes 01 01.
        self.assertEqual(mask_text(np.array([1, 0, 0, 0, 0, 0, 0, 0, 1], dtype=bool)), "AQE=")
        self.assertIsNone(mask_text(np.ones(9, dtype=bool)))  # every object: no mask, the plain program
        self.assertIsNone(mask_text(None))
        self.assertEqual(mask_text(np.zeros(3, dtype=bool)), "AA==")
        segments = {"discipline": "plumbing", "classes": ["IfcFlowSegment"]}
        # Asked in the other order, the plumbing mask belongs to the stored cell's B side.
        mask_a, mask_b = stored_masks(MANIFEST, segments, {"discipline": "structure"})
        self.assertIsNone(mask_a)
        self.assertEqual(mask_b.tolist(), [True, False, True])
        self.assertEqual(worker_masks(mask_a, mask_b), {"maskB": "BQ=="})
        self.assertEqual(inside(np.array([[0, 0], [0, 1], [1, 2]]), mask_a, mask_b).tolist(), [[0, 0], [1, 2]])
        live = answer(MANIFEST, segments, {"discipline": "structure"}, np.array([[0, 0], [1, 2]]),
                      masked_by=WORKER, active_edges=[7, 30])
        self.assertEqual(live["query"]["plan"], ["Pierce: overlap join of the stored cell structure × plumbing with "
                                                 "query-time masks (answered in the other order)"])
        self.assertEqual((live["selection"]["a"]["edges"], live["selection"]["b"]["edges"]), (30, 7))
        whole = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, np.array([[0, 0]]),
                       masked_by=None)
        self.assertEqual(len(whole["query"]["plan"]), 1)
        self.assertEqual(answer(MANIFEST, segments, {"discipline": "structure"}, np.array([[0, 0]]),
                                masked_by=BACKEND)["selection"]["a"]["edges"], None)

    def test_moves_go_to_the_stored_a_side(self):
        from backend.demo_query import QueryError, answer, moves_stored_a, stored_offset, sweep_offsets

        structure, plumbing = {"discipline": "structure"}, {"discipline": "plumbing"}
        self.assertTrue(moves_stored_a(MANIFEST, structure, plumbing, "a"))
        self.assertFalse(moves_stored_a(MANIFEST, plumbing, structure, "a"))
        # Moving the stored B side by v is the stored A side moved by -v.
        self.assertEqual(stored_offset(MANIFEST, structure, plumbing, {"side": "b", "vector": [0, 0.5, 0]}),
                         [-0.0, -0.5, -0.0])
        self.assertEqual(stored_offset(MANIFEST, plumbing, structure, {"side": "b", "vector": [1, 0, 0]}),
                         [1.0, 0.0, 0.0])
        with self.assertRaises(QueryError):
            stored_offset(MANIFEST, structure, plumbing, {"side": "a", "vector": [0, 0, 6]})
        displacements, offsets = sweep_offsets(MANIFEST, structure, plumbing, "b", "x", -1, 1, 41)
        self.assertEqual((len(offsets), displacements[20], offsets[0], offsets[-1]),
                         (41, 0.0, [1.0, 0.0, 0.0], [-1.0, 0.0, 0.0]))
        for bad in (("w", -1, 1), ("x", 1, -1), ("x", -6, 1)):
            with self.assertRaises(QueryError):
                sweep_offsets(MANIFEST, structure, plumbing, "b", bad[0], bad[1], bad[2], 5)
        moved = answer(MANIFEST, structure, plumbing, np.array([[0, 0]]), masked_by=None,
                       move={"side": "b", "vector": [0, 0, -0.25]})
        self.assertIn("OVERLAPS(a.geom, TRANSLATE(b.geom, 0, 0, -0.25))", moved["query"]["sql"])
        self.assertEqual(moved["query"]["plan"], ["Pierce: overlap join of the stored cell structure × plumbing, "
                                                  "B moved by ray offsets (nothing rebuilt)"])

    def test_without_direction_runs_the_counts_are_unknown(self):
        from backend.demo_query import answer

        result = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, np.array([[0, 0]]))
        self.assertEqual(result["counts"], {"total": 1, "fromAOnly": None, "fromBOnly": None, "both": None, **NOT_TESTED})
        self.assertEqual(result["pairs"], [[0, 0, 0]])

    def test_rejects_what_the_bundle_cannot_answer(self):
        from backend.demo_query import QueryError, side_mask, stored_cell

        with self.assertRaises(QueryError):
            stored_cell(MANIFEST, "structure", "structure")
        with self.assertRaises(QueryError):
            stored_cell(MANIFEST, "structure", "electrical")
        with self.assertRaises(QueryError) as missing:
            side_mask(MANIFEST, {"discipline": "structure", "floors": [1]})  # no floors.json
        self.assertEqual(missing.exception.code, "not_available")
        index = {"elements": {"structure": [0, 1], "plumbing": [1, 1, 0]}}
        self.assertEqual(side_mask(MANIFEST, {"discipline": "structure", "floors": [1]}, index).tolist(), [False, True])
        with self.assertRaises(QueryError):
            side_mask(MANIFEST, {"discipline": "structure", "floors": [2]}, index)

    def test_element_ids_mask_one_side(self):
        from backend.demo_query import QueryError, answer, side_mask, stored_masks, worker_masks

        one = {"discipline": "plumbing", "ids": [2]}
        self.assertEqual(side_mask(MANIFEST, one).tolist(), [False, False, True])
        # With classes (or floors) the mask is the intersection: element 1 is a fitting, not a segment.
        self.assertEqual(side_mask(MANIFEST, {**one, "ids": [1, 2], "classes": ["IfcFlowSegment"]}).tolist(),
                         [False, False, True])
        index = {"elements": {"structure": [0, 1], "plumbing": [1, 1, 0]}}
        self.assertEqual(side_mask(MANIFEST, {**one, "ids": [0, 2], "floors": [1]}, index).tolist(),
                         [True, False, False])
        for bad in ([], [3], [-1]):
            with self.assertRaises(QueryError):
                side_mask(MANIFEST, {**one, "ids": bad})
        # Asked in the other order, the element's mask goes to the stored B side.
        mask_a, mask_b = stored_masks(MANIFEST, one, {"discipline": "structure"})
        self.assertEqual((mask_a, mask_b.tolist()), (None, [False, False, True]))
        self.assertEqual(worker_masks(mask_a, mask_b), {"maskB": "BA=="})
        moved = answer(MANIFEST, {"discipline": "structure"}, one, np.array([[0, 0], [0, 2], [1, 2]]),
                       move={"side": "b", "vector": [0, 0, 0.1]})
        self.assertEqual(moved["pairs"], [[0, 2, 0], [1, 2, 0]])
        self.assertIn("WHERE b.id IN (2)", moved["query"]["sql"])
        self.assertEqual(moved["selection"]["b"], {"elements": 1, "of": 3, "edges": None})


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


    def test_containment_reads_in_either_order(self):
        from backend.demo_query import QueryError, answer, stored_containment

        self.assertEqual((stored_containment("bInA", False), stored_containment("bInA", True)), ("bInA", "aInB"))
        with self.assertRaises(QueryError):
            stored_containment("inside", False)
        # Stored: plumbing 2 inside slab 0 (flag 8: B inside A), wall 1 inside pipe 1 (4), and one ambiguous pair.
        pairs, flags = np.array([[0, 2], [1, 1]]), np.array([8, 4], dtype=np.uint8)
        ambiguous = np.array([[0, 0, 8]])
        forward = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, pairs, flags,
                         predicate="intersection", ambiguous=ambiguous, containers_skipped=[1, 0])
        self.assertEqual(forward["counts"], {"total": 2, "fromAOnly": None, "fromBOnly": None, "both": None,
                                             "insideAInB": 1, "insideBInA": 1, "ambiguous": 1})
        self.assertEqual((forward["ambiguous"], forward["selection"]["containersSkipped"]),
                         ([[0, 0, 8]], {"a": 1, "b": 0}))
        self.assertIn("INTERSECTS(a.geom, b.geom)", forward["query"]["sql"])
        self.assertIn("point-in-solid", forward["query"]["plan"][1])
        backward = answer(MANIFEST, {"discipline": "plumbing", "classes": ["IfcFlowSegment"]},
                          {"discipline": "structure"}, pairs, flags, predicate="containment", containment="aInB",
                          ambiguous=ambiguous, containers_skipped=[1, None])
        # The pipe inside the slab is now A inside B; the fitting (plumbing 1) is masked out.
        self.assertEqual(backward["pairs"], [[2, 0, 4]])
        self.assertEqual(backward["ambiguous"], [[0, 0, 4]])
        self.assertEqual(backward["selection"]["containersSkipped"], {"a": None, "b": 1})
        self.assertIn("CONTAINS(b.geom, a.geom)", backward["query"]["sql"])
        self.assertIn("plumbing elements inside closed structure elements", backward["query"]["plan"][1])
        # Direction runs on an intersection: bits 1 and 2 on its overlap pairs.
        mixed = answer(MANIFEST, {"discipline": "structure"}, {"discipline": "plumbing"}, pairs,
                       np.array([2, 4], dtype=np.uint8), predicate="intersection", ambiguous=np.zeros((0, 3)),
                       directions_known=True)
        self.assertEqual((mixed["counts"]["fromBOnly"], mixed["counts"]["insideAInB"], mixed["counts"]["ambiguous"]),
                         (1, 1, 0))


if __name__ == "__main__":
    unittest.main()
