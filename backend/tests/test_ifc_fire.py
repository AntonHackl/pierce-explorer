"""Geometric tests of the fire-rating penetration check on small meshes."""
import unittest

from backend import ifc_fire_check as fire

try:
    import numpy as np
except ImportError:
    np = None

FACES = [[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4],
         [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5]]


def box(low, high):
    corners = np.array([[x, y, z] for z in (low[2], high[2]) for y in (low[1], high[1]) for x in (low[0], high[0])],
                       dtype=np.float64)
    return corners, np.array(FACES)


def merge(*meshes):
    positions, triangles, offset = [], [], 0
    for vertices, faces in meshes:
        positions.append(vertices)
        triangles.append(faces + offset)
        offset += len(vertices)
    return np.vstack(positions), np.vstack(triangles)


def edges(mesh):
    positions, triangles = mesh
    pairs = triangles[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2)
    return positions[pairs[:, 0]], positions[pairs[:, 1]]


@unittest.skipIf(np is None, "Install numpy for the fire check tests")
class FireCheckTests(unittest.TestCase):
    def setUp(self):
        self.slab = box((0, 0, 0), (4, 4, 0.2))
        # The same slab with a 1 m square hole in the middle, built from four boxes around it.
        self.holed = merge(box((0, 0, 0), (1.5, 4, 0.2)), box((2.5, 0, 0), (4, 4, 0.2)),
                           box((1.5, 0, 0), (2.5, 1.5, 0.2)), box((1.5, 2.5, 0), (2.5, 4, 0.2)))
        self.frame = fire.plate_frame(self.slab[0])

    def test_ratings_are_minutes(self):
        self.assertEqual([fire.minutes(v) for v in ("120min", "30 minuten brandwerend en zelfsluitend", "60", 20,
                                                    "Zelfsluitend", "")],
                         [120, 30, 60, 20, None, None])

    def test_plates_and_their_thin_axis(self):
        self.assertTrue(self.frame["plate"])
        self.assertAlmostEqual(self.frame["thickness"], 0.2)
        np.testing.assert_allclose(np.abs(self.frame["frame"][0]), [0, 0, 1])
        wall = fire.plate_frame(box((0, 0, 0), (5, 0.2, 3))[0])
        self.assertTrue(wall["plate"])
        np.testing.assert_allclose(np.abs(wall["frame"][0]), [0, 1, 0], atol=1e-9)
        self.assertFalse(fire.plate_frame(box((0, 0, 0), (0.3, 0.3, 3))[0])["plate"])

    def test_how_a_service_meets_a_plate(self):
        cases = {
            "passes through": box((1.9, 1.9, -1), (2.1, 2.1, 1)),
            "inside thickness": box((0.5, 1.9, 0.05), (3.5, 2.1, 0.15)),
            "one face": box((1.9, 1.9, 0.2), (2.1, 2.1, 1)),
        }
        for kind, pipe in cases.items():
            self.assertEqual(fire.classify(self.frame, pipe[0]), kind)
        # Touching the slab's edge from outside its outline is not a passage.
        self.assertEqual(fire.classify(self.frame, box((4, 1, -1), (4.5, 1.5, 1))[0]), "one face")

    def test_material_at_the_passage(self):
        holed_frame = fire.plate_frame(self.holed[0])
        centre, edge = box((1.9, 1.9, -1), (2.1, 2.1, 1)), box((1.4, 1.9, -1), (1.6, 2.1, 1))
        label = lambda mesh, frame, pipe: fire.passage(*mesh, frame, True, *edges(pipe))[0]
        self.assertEqual(label(self.slab, self.frame, centre), "through solid material")
        self.assertEqual(label(self.holed, holed_frame, centre), "through a hole")
        self.assertEqual(label(self.holed, holed_frame, edge), "partly in material")

    def test_open_plates_use_faces_on_both_sides(self):
        top_and_bottom = (self.slab[0], self.slab[1][:4])
        points = fire.cut_points(self.frame, *edges(box((1.9, 1.9, -1), (2.1, 2.1, 1))))
        self.assertTrue(len(points))
        # On a closed plate both tests agree; without side faces only the two-sided test still works.
        np.testing.assert_array_equal(fire.in_material(*self.slab, self.frame, points, True),
                                      fire.in_material(*self.slab, self.frame, points, False))
        self.assertTrue(fire.in_material(*top_and_bottom, self.frame, points, False).all())
        outside = points + [0, 0, 1]
        self.assertFalse(fire.in_material(*top_and_bottom, self.frame, outside, False).any())

    def test_axis_angle_tells_crossing_from_running_along(self):
        normal = np.array([0.0, 1.0, 0.0])
        self.assertAlmostEqual(fire.axis_angle(box((1, -1, 1), (1.2, 1, 1.2))[0], normal), 0, places=6)
        self.assertAlmostEqual(fire.axis_angle(box((0, -0.1, 1), (3, 0.3, 1.2))[0], normal), 90, places=6)
        self.assertTrue(fire.is_damper("VE_Fire Damper_Rectangular_MEPcontent:Solid"))
        self.assertFalse(fire.is_damper("Rectangular Duct:Luka rechthoekig"))

    def test_openings_and_damper_gaps(self):
        planes = fire.halfspaces(*box((1.5, 1.5, -0.1), (2.5, 2.5, 0.3)), 0.001)
        self.assertIsNotNone(planes)
        self.assertTrue(fire.segments_enter(planes, *edges(box((1.9, 1.9, -1), (2.1, 2.1, 1)))).any())
        self.assertFalse(fire.segments_enter(planes, *edges(box((0.5, 0.5, -1), (0.7, 0.7, 1)))).any())
        gaps = fire.box_gap(np.array([[0, 0, 0], [1, 1, 1]]),
                            np.array([[[1, 0, 0], [2, 1, 1]], [[1.06, 0, 0], [2, 1, 1]], [[4, 5, 1], [5, 6, 2]]]))
        np.testing.assert_allclose(gaps, [0, 0.06, 5])

    def test_non_convex_openings_are_tested_exactly(self):
        opening = l_prism(-0.1, 0.3)
        self.assertIsNone(fire.halfspaces(*opening, 0.001))
        enters = lambda pipe: bool(fire.segments_enter_mesh(*opening, *edges(pipe)).any())
        # In the L's bounding box but outside the L itself.
        self.assertFalse(enters(box((1.4, 1.4, -1), (1.6, 1.6, 1))))
        self.assertTrue(enters(box((0.4, 0.4, -1), (0.6, 0.6, 1))))
        # Entirely inside: no edge crosses the surface, but its ends lie inside.
        self.assertTrue(enters(box((0.4, 0.4, 0), (0.6, 0.6, 0.2))))

    def test_outer_skins_hold_the_outer_faces_only(self):
        from backend.prepare_ifc_fire import outer_skins

        # Two layers: a 0.2 m slab and a 0.05 m topping; only the topping's top and the slab's bottom are outer.
        layered = merge(self.slab, box((0, 0, 0.2), (4, 4, 0.25)))
        frame = fire.plate_frame(layered[0])
        top, bottom = outer_skins(*layered, frame)
        corners = layered[0][layered[1]]
        np.testing.assert_allclose(corners[top][:, :, 2], 0.25)
        np.testing.assert_allclose(corners[bottom][:, :, 2], 0.0)
        self.assertEqual((top.sum(), bottom.sum()), (2, 2))
        # A face wound the wrong way still belongs to its skin.
        flipped = (layered[0], layered[1].copy())
        flipped[1][top] = flipped[1][top][:, ::-1]
        np.testing.assert_array_equal(outer_skins(*flipped, frame)[0], top)


def l_prism(z0, z1):
    """A closed L-shaped prism: the square (0..2)^2 without its (1..2)^2 quarter."""
    outline = [(0, 0), (2, 0), (2, 1), (1, 1), (1, 2), (0, 2)]
    vertices = np.array([(x, y, z) for z in (z0, z1) for x, y in outline], dtype=np.float64)
    fan = [(3, 4, 5), (3, 5, 0), (3, 0, 1), (3, 1, 2)]  # from the reflex corner (1, 1)
    faces = [f for f in fan] + [(a + 6, c + 6, b + 6) for a, b, c in fan]
    for i in range(6):
        j = (i + 1) % 6
        faces += [(i, j, j + 6), (i, j + 6, i + 6)]
    return vertices, np.array(faces)


if __name__ == "__main__":
    unittest.main()
