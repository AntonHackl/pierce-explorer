"""Crossing vs. touching surfaces (plan B5): the exact edge-through-triangle test."""
import unittest

try:
    import numpy as np
except ImportError:
    np = None

from backend import ifc_baselines_touch as touch

FACES = [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4],
         [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5]]


def box(low, high):
    corners = np.array([[x, y, z] for z in (low[2], high[2]) for y in (low[1], high[1]) for x in (low[0], high[0])],
                       dtype=np.float32).astype(np.float64)
    return corners, np.array(FACES)


@unittest.skipIf(np is None, "Install numpy for the touch tests")
class TouchTests(unittest.TestCase):
    def setUp(self):
        self.slab = box((0, 0, 0), (4, 4, 0.2))

    def test_a_pipe_through_a_slab_crosses(self):
        self.assertEqual(touch.classify(box((1, 1, -1), (1.1, 1.1, 1)), self.slab), "crossing")

    def test_a_pipe_dipping_into_a_slab_crosses(self):
        self.assertEqual(touch.classify(box((1, 1, 0.1), (1.1, 1.1, 1)), self.slab), "crossing")

    def test_a_box_resting_on_a_slab_only_touches(self):
        self.assertEqual(touch.classify(box((1, 1, 0.2), (2, 2, 1)), self.slab), "touch")

    def test_a_box_flush_against_the_side_only_touches(self):
        self.assertEqual(touch.classify(box((4, 1, 0), (5, 2, 0.2)), self.slab), "touch")

    def test_a_tilted_edge_resting_on_a_face_only_touches(self):
        # A triangular prism lying on one of its edges on the slab's top face.
        positions = np.array([[1, 1, 0.2], [1, 3, 0.2], [0.5, 1, 1], [0.5, 3, 1], [1.5, 1, 1], [1.5, 3, 1]],
                             dtype=np.float32).astype(np.float64)
        faces = np.array([[0, 2, 4], [1, 5, 3], [0, 1, 3], [0, 3, 2], [0, 4, 5], [0, 5, 1], [2, 3, 5], [2, 5, 4]])
        self.assertEqual(touch.classify((positions, faces), self.slab), "touch")

    def test_near_zero_orientation_falls_back_to_exact_arithmetic(self):
        a = np.array([[0.1, 0.2, 0.3]])
        b = np.array([[0.4, 0.5, 0.6]])
        c = np.array([[0.7, 0.8, 0.9]])
        d = (a + c) / 2  # nearly coplanar with a, b, c: float64 alone cannot be trusted with the sign
        self.assertEqual(touch.orient_sign(a, b, c, d)[0], touch._exact_sign(a[0], b[0], c[0], d[0]))

    def test_separate_boxes_have_no_crossing(self):
        p0, p1 = touch.unique_edges(*box((5, 5, 5), (6, 6, 6)))
        self.assertEqual(touch.crossings(p0, p1, *self.slab), 0)


class BaselinePairTests(unittest.TestCase):
    CELL = {"a": "architecture", "b": "electrical"}

    def test_extra_pairs_that_only_touch_are_returned(self):
        from backend.ifc_baselines import check_baseline_pairs

        touching = lambda pairs: {"touch": [list(p) for p in pairs], "crossing": []}
        self.assertEqual(check_baseline_pairs("Face", {(1, 2), (3, 4)}, {(1, 2)}, self.CELL, touching), [[3, 4]])
        self.assertEqual(check_baseline_pairs("Face", {(1, 2)}, {(1, 2)}, self.CELL, touching), [])

    def test_a_missing_pair_or_an_extra_crossing_fails(self):
        from backend.ifc_baselines import RecordingError, check_baseline_pairs

        crossing = lambda pairs: {"touch": [], "crossing": [list(p) for p in pairs]}
        with self.assertRaises(RecordingError):
            check_baseline_pairs("Face", {(1, 2)}, {(1, 2), (3, 4)}, self.CELL, crossing)
        with self.assertRaises(RecordingError):
            check_baseline_pairs("TOUCH", {(1, 2), (3, 4)}, {(1, 2)}, self.CELL, crossing)


if __name__ == "__main__":
    unittest.main()
