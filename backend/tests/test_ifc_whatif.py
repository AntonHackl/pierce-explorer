"""What-if costs (plan E3): translated .pre files, the offset sign, and the pair-set checks."""
from pathlib import Path
import struct
import tempfile
import unittest

try:
    import numpy as np
except ImportError:
    np = None

from backend import ifc_baselines_whatif as whatif
from backend.ifc_baselines import RecordingError


def write_pre(path, vertices, indices, mappings, starts, ends, ids, grid=b"GRIDDATA"):
    with open(path, "wb") as stream:
        stream.write(whatif.HEADER.pack(whatif.PRE_MAGIC, whatif.PRE_VERSION, len(vertices), len(indices),
                                        len(mappings), len(starts), len(indices), 1, 1))
        stream.write(np.asarray(vertices, dtype="<f4").tobytes())
        stream.write(np.asarray(indices, dtype="<u4").tobytes())
        stream.write(np.asarray(mappings, dtype="<i4").tobytes())
        stream.write(np.asarray(starts, dtype="<f4").tobytes())
        stream.write(np.asarray(ends, dtype="<f4").tobytes())
        stream.write(np.asarray(ids, dtype="<i4").tobytes())
        stream.write(grid)


@unittest.skipIf(np is None, "Install numpy for the what-if tests")
class TranslateTests(unittest.TestCase):
    def test_vertices_and_edges_move_and_nothing_else_changes(self):
        vertices = [[0.1, 0.2, 0.3], [1.0, 2.0, 3.0], [4.0, 5.0, 6.0]]
        starts, ends = [[0.1, 0.2, 0.3], [1.0, 2.0, 3.0]], [[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]]
        with tempfile.TemporaryDirectory() as temporary:
            source, target = Path(temporary) / "a.pre", Path(temporary) / "b.pre"
            write_pre(source, vertices, [[0, 1, 2]], [7], starts, ends, [7, 7])
            whatif.translate_pre(source, target, [0.0, 0.0, -0.731])
            raw, original = target.read_bytes(), source.read_bytes()
        size = whatif.HEADER.size
        delta = np.float32(-0.731)
        moved = np.frombuffer(raw[size:size + 36], "<f4").reshape(-1, 3)
        expected = np.asarray(vertices, dtype=np.float32)
        expected[:, 2] += delta
        np.testing.assert_array_equal(moved, expected)
        edges = size + 36 + 12 + 4
        np.testing.assert_array_equal(np.frombuffer(raw[edges:edges + 24], "<f4").reshape(-1, 3)[:, 2],
                                      (np.asarray(starts, dtype=np.float32)[:, 2] + delta))
        # Header, indices, mappings, object ids and grid stay byte for byte.
        self.assertEqual(raw[:size], original[:size])
        self.assertEqual(raw[size + 36:edges], original[size + 36:edges])
        self.assertEqual(raw[edges + 48:], original[edges + 48:])

    def test_a_move_of_b_is_sent_as_the_opposite_move_of_a(self):
        self.assertEqual(whatif.worker_offset({"moved": "b", "axis": "y"}, 0.389), [-0.0, -0.389, -0.0])
        self.assertEqual(whatif.worker_offset({"moved": "a", "axis": "x"}, 0.117), [0.117, 0.0, 0.0])


class CompareTests(unittest.TestCase):
    @staticmethod
    def classes(kind):
        return lambda pairs: {"touch": [list(p) for p in pairs] if kind == "touch" else [],
                              "crossing": [list(p) for p in pairs] if kind == "crossing" else []}

    def test_identical_sets_are_the_same_pairs(self):
        found = {(1, 2), (3, 4)}
        result = whatif.compare({k: set(found) for k in ("pierce", "pierceTranslated", "touch", "face")},
                                self.classes("crossing"))
        self.assertTrue(result["samePairs"])

    def test_a_baseline_may_add_only_touching_pairs(self):
        sets = {"pierce": {(1, 2)}, "pierceTranslated": {(1, 2)}, "touch": {(1, 2)}, "face": {(1, 2), (5, 6)}}
        result = whatif.compare(sets, self.classes("touch"))
        self.assertFalse(result["samePairs"])
        self.assertEqual(result["differences"]["face"]["extra"], [[5, 6]])
        with self.assertRaises(RecordingError):
            whatif.compare(sets, self.classes("crossing"))

    def test_the_offset_query_may_differ_from_the_copy_and_is_listed(self):
        sets = {"pierce": {(1, 2), (7, 8)}, "pierceTranslated": {(1, 2)}, "touch": {(1, 2)}, "face": {(1, 2)}}
        result = whatif.compare(sets, self.classes("crossing"))
        self.assertEqual(result["differences"]["pierce"]["crossing"], [[7, 8]])


if __name__ == "__main__":
    unittest.main()
