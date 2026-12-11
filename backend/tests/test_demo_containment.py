"""The containment recording: which objects can contain (the worker's rule) and the checks before writing."""
import tempfile
import unittest.mock
import unittest
from pathlib import Path

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None

TETRA = [[0, 2, 1], [0, 1, 3], [1, 2, 3], [0, 3, 2]]  # outward-wound tetrahedron over vertices 0..3
CORNERS = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]]


def write_pre(path, vertices, triangles, objects):
    from backend.demo_containment import HEADER, PRE_MAGIC, PRE_VERSION

    with open(path, "wb") as stream:
        stream.write(HEADER.pack(PRE_MAGIC, PRE_VERSION, len(vertices), len(triangles), len(objects), 0,
                                 len(triangles), 0, 0))
        stream.write(np.asarray(vertices, dtype="<f4").tobytes())
        stream.write(np.asarray(triangles, dtype="<u4").tobytes())
        stream.write(np.asarray(objects, dtype="<i4").tobytes())


@unittest.skipIf(np is None, "Install numpy for the containment tests")
class ContainerTests(unittest.TestCase):
    def test_closed_means_every_edge_used_both_ways(self):
        from backend import demo_containment as containment

        vertices, triangles, objects = [], [], []

        def add(points, faces, owner):
            base = len(vertices)
            vertices.extend(points)
            triangles.extend([[base + i for i in face] for face in faces])
            objects.extend([owner] * len(faces))

        add(CORNERS, TETRA, 0)  # closed
        add(CORNERS, TETRA[:3], 1)  # one face missing: open
        # Every face with its own three vertices: closed only once equal positions are welded (-0 equals +0).
        add([CORNERS[i] if i else [-0.0, 0, 0] for face in TETRA for i in face],
            [[3 * f, 3 * f + 1, 3 * f + 2] for f in range(4)], 2)
        add(CORNERS, TETRA[:3] + [[0, 2, 3]], 3)  # one face wound the wrong way
        add(CORNERS, TETRA + [[0, 0, 1]], 5)  # a degenerate triangle does not open it
        # Object 4 has no triangles; a slab's two coincident shells (8 faces) still balance.
        add(CORNERS, TETRA, 6)
        add(CORNERS, TETRA, 6)
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / "x.pre"
            write_pre(path, vertices, triangles, objects)
            flags = containment.container_flags(path, 7)
            # Sorted or not, the same flags.
            order = np.random.default_rng(1).permutation(len(triangles))
            write_pre(path, vertices, np.asarray(triangles)[order], np.asarray(objects)[order])
            self.assertEqual(containment.container_flags(path, 7).tolist(), flags.tolist())
            with self.assertRaises(containment.RecordingError):
                containment.container_flags(path, 6)  # object 6 beyond the count
        self.assertEqual(flags.tolist(), [3, 1, 3, 1, 0, 3, 3])
        self.assertEqual(containment.skipped(flags), 2)
        self.assertEqual(containment.skipped(flags, [False, True, False, False, False, False, False]), 1)

    def test_chunks_keep_objects_whole(self):
        from backend import demo_containment as containment

        triangles = np.asarray([[4 * o + i for i in face] for o in range(5) for face in TETRA])
        objects = np.repeat(np.arange(5), 4)
        with unittest.mock.patch.object(containment, "CHUNK_TRIANGLES", 3):
            self.assertTrue(containment._balanced(triangles, objects, 5).all())

    def test_cells_are_checked_before_writing(self):
        from backend import demo_containment as containment

        recorded = np.array([[0, 1]])
        # A: one closed slab. B: three objects, one closed. B in A: 3 containees, 1 container; A in B: 1 and 1, with
        # B's two open objects skipped.
        stats = {"containees": 3, "containers": 1, "containersSkipped": 0, "inside": 1, "ambiguous": 0, "reruns": 0,
                 "overflow": 0, "ms": 1.0}
        other = {**stats, "containees": 1, "containers": 1, "containersSkipped": 2, "inside": 0}
        both = {"pairs": [[0, 1], [0, 2]], "flags": [0, 8], "ambiguousPairs": [],
                "containment": {"overlapPairCount": 1, "bInA": stats, "aInB": other}}
        b_in_a = {"pairs": [[0, 2]], "flags": [8], "ambiguousPairs": [], "containment": {"bInA": stats}}
        a_in_b = {"pairs": [], "flags": [], "ambiguousPairs": [], "containment": {"aInB": other}}
        flags_a, flags_b = np.array([3], dtype=np.uint8), np.array([3, 1, 1], dtype=np.uint8)
        inside, ambiguous = containment.check_cell("s × v", recorded, both, b_in_a, a_in_b, flags_a, flags_b)
        self.assertEqual((inside.tolist(), ambiguous.tolist()), ([[0, 2, 8]], []))
        for broken in ({**b_in_a, "pairs": [], "flags": []}, {**b_in_a, "containment": {"bInA": {**stats, "inside": 2}}}):
            with self.assertRaises(containment.RecordingError):
                containment.check_cell("s × v", recorded, both, broken, a_in_b, flags_a, flags_b)
        with self.assertRaises(containment.RecordingError):  # the overlap pairs must be the recorded ones
            containment.check_cell("s × v", np.array([[0, 3]]), both, b_in_a, a_in_b, flags_a, flags_b)
        with self.assertRaises(containment.RecordingError):  # the worker's containers against the .pre files
            containment.check_cell("s × v", recorded, both, b_in_a, a_in_b, np.array([1], dtype=np.uint8), flags_b)


if __name__ == "__main__":
    unittest.main()
