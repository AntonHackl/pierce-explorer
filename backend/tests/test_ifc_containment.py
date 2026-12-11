import unittest

import numpy as np

from backend import ifc_containment_check as check

CUBE_POSITIONS = np.array([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0],
                           [0, 0, 1], [1, 0, 1], [1, 1, 1], [0, 1, 1]], dtype=np.float64)
# Outward-facing triangles of the unit cube.
CUBE_TRIANGLES = np.array([[0, 2, 1], [0, 3, 2], [4, 5, 6], [4, 6, 7], [0, 1, 5], [0, 5, 4],
                           [1, 2, 6], [1, 6, 5], [2, 3, 7], [2, 7, 6], [3, 0, 4], [3, 4, 7]])


class ClosedTests(unittest.TestCase):
    def test_cube_is_closed(self):
        self.assertEqual(check.open_reasons(CUBE_POSITIONS, CUBE_TRIANGLES), [])

    def test_missing_face_has_boundary_edges(self):
        self.assertEqual(check.open_reasons(CUBE_POSITIONS, CUBE_TRIANGLES[2:]), ["boundary edges"])

    def test_flipped_face_is_inconsistent(self):
        triangles = CUBE_TRIANGLES.copy()
        triangles[:2] = triangles[:2, ::-1]
        self.assertEqual(check.open_reasons(CUBE_POSITIONS, triangles), ["inconsistent winding"])

    def test_duplicate_vertices_are_welded(self):
        # Every triangle with its own three vertices: closed after welding equal positions.
        positions = CUBE_POSITIONS[CUBE_TRIANGLES.reshape(-1)]
        triangles = np.arange(len(positions)).reshape(-1, 3)
        self.assertEqual(check.open_reasons(positions, triangles), [])

    def test_no_triangles(self):
        self.assertEqual(check.open_reasons(CUBE_POSITIONS, np.zeros((0, 3), dtype=np.int64)), ["no triangles"])


class WindingTests(unittest.TestCase):
    def test_inside_outside_and_mixed(self):
        corners = CUBE_POSITIONS[CUBE_TRIANGLES]
        numbers = check.winding([[0.5, 0.5, 0.5], [0.1, 0.9, 0.2], [2, 0.5, 0.5], [0.5, -1, 0.5]], corners)
        np.testing.assert_allclose(numbers, [1, 1, 0, 0], atol=1e-9)
        self.assertEqual(check.classify(numbers[:2]), "inside")
        self.assertEqual(check.classify(numbers[2:]), "outside")
        self.assertEqual(check.classify(numbers[1:3]), "mixed")

    def test_small_budget_gives_the_same_numbers(self):
        corners = CUBE_POSITIONS[CUBE_TRIANGLES]
        points = [[0.5, 0.5, 0.5], [3, 3, 3]]
        np.testing.assert_allclose(check.winding(points, corners, budget=1), check.winding(points, corners))


class CandidateTests(unittest.TestCase):
    def test_nested_boxes_without_overlap_pairs(self):
        hosts = np.array([[[0, 0, 0], [10, 10, 10]], [[20, 0, 0], [30, 10, 10]]], dtype=np.float64)
        services = np.array([[[1, 1, 1], [2, 2, 2]],          # in host 0
                             [[9, 9, 9], [11, 11, 11]],       # sticks out of host 0
                             [[21, 1, 1], [22, 2, 2]],        # in host 1, but an overlap pair
                             [[np.nan] * 3, [np.nan] * 3]])   # no triangles
        self.assertEqual(check.box_candidates(hosts, services, {(1, 2)}), [(0, 0)])


if __name__ == "__main__":
    unittest.main()
