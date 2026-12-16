"""Geometry, object identity and clash-matrix API checks for the IFC pilot."""
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import Mock, patch

from backend import ifc_api, prepare_ifc

try:
    import numpy as np
except ImportError:
    np = None


@unittest.skipIf(np is None, "Install requirements-ifc.txt for IFC preparation tests")
class GeometryTests(unittest.TestCase):
    def test_common_frame_and_deterministic_object_mapping(self):
        vertices = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]], dtype=float)
        faces = np.array([[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]])
        origin = np.array([500000, 5300000, 100])
        excluded = []
        structure = prepare_ifc.normalize([({"globalId": "A"}, vertices + origin, faces)], origin, excluded)
        ventilation = prepare_ifc.normalize([
            ({"globalId": "crosses"}, vertices + origin + 0.1, faces),
            ({"globalId": "box-only"}, vertices + origin + 0.65, faces),
            ({"globalId": "open"}, vertices + origin, faces[:3]),
        ], origin, excluded)
        self.assertEqual(structure[0][0]["bounds"], [[0, 0, 0], [1, 1, 1]])
        self.assertEqual(excluded, [{"globalId": "open", "reason": "open or non-manifold edge"}])
        with tempfile.TemporaryDirectory() as path:
            directory = Path(path)
            a, _ = prepare_ifc.export_side(directory, "structure", structure)
            b, chunks = prepare_ifc.export_side(directory, "ventilation", ventilation)
            self.assertEqual([e["globalId"] for e in b], ["crosses", "box-only"])
            self.assertEqual(prepare_ifc.rejected_examples([a, b], [(0, 0)]), [(0, 1)])
            for chunk in chunks:
                data = (directory / chunk["file"]).read_bytes()
                self.assertEqual(len(data), 12 * (chunk["vertices"] + chunk["triangles"]))
                self.assertEqual(chunk["ranges"][0]["first"], 0)

    def test_winding_and_degenerate_triangles(self):
        vertices = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]])
        faces = np.array([[0, 1, 2], [0, 1, 3], [0, 3, 2], [1, 2, 3]])
        self.assertEqual(prepare_ifc.audit(vertices, faces), "inconsistent winding")
        faces[0] = [0, 0, 2]
        self.assertEqual(prepare_ifc.audit(vertices, faces), "degenerate triangle")

    def test_architectural_copies_of_structure_are_dropped(self):
        def cube(low, high):
            corners = np.array([[x, y, z] for z in (low[2], high[2]) for y in (low[1], high[1]) for x in (low[0], high[0])],
                               dtype=np.float32)
            faces = np.array([[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4],
                              [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5]])
            return corners, faces
        wall = cube((0, 0, 0), (4, 0.2, 3))
        self.assertAlmostEqual(prepare_ifc.mesh_volume(*wall), 2.4, places=5)
        structure = [({"globalId": "S"}, *wall)]
        architecture = [
            ({"globalId": "copy"}, *cube((0, 0, 0), (4, 0.2, 3.02))),
            ({"globalId": "finish"}, *cube((0, 0.2, 0), (4, 0.215, 3))),
            ({"globalId": "door"}, *cube((1, -0.05, 0), (2, 0.25, 2.1))),
        ]
        excluded = []
        kept = prepare_ifc.drop_duplicates(architecture, structure, excluded)
        self.assertEqual([info["globalId"] for info, _, _ in kept], ["finish", "door"])
        self.assertEqual(excluded, [{"globalId": "copy", "reason": "duplicates structural element S"}])

    def test_open_surfaces_are_kept_when_asked(self):
        vertices = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [2, 0, 0]], dtype=float)
        tetrahedron = np.array([[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]])
        flat = np.array([[0, 1, 4]])
        origin = np.zeros(3)
        meshes = [
            ({"globalId": "closed"}, vertices, tetrahedron),
            ({"globalId": "open"}, vertices, tetrahedron[:3]),
            ({"globalId": "flipped"}, vertices, np.vstack((tetrahedron[:3], tetrahedron[3:, ::-1]))),
            ({"globalId": "with-flat"}, vertices, np.vstack((tetrahedron, flat))),
            ({"globalId": "only-flat"}, vertices, flat),
        ]
        excluded = []
        accepted = prepare_ifc.normalize(meshes, origin, excluded, include_open=True)
        info = {item["globalId"]: item for item, _, _ in accepted}
        self.assertEqual(list(info), ["closed", "open", "flipped", "with-flat"])
        self.assertEqual([(info[k]["closed"], info[k]["consistentWinding"]) for k in info],
                         [(True, True), (False, True), (True, False), (True, True)])
        self.assertEqual(info["with-flat"]["flatTrianglesRemoved"], 1)
        self.assertNotIn("flatTrianglesRemoved", info["closed"])
        # The flat triangle's only own vertex goes with it, so ids and bounds match the remaining surface.
        _, positions, faces = accepted[3]
        self.assertEqual((len(positions), len(faces)), (4, 4))
        self.assertEqual(info["with-flat"]["bounds"], [[0, 0, 0], [1, 1, 1]])
        self.assertEqual(excluded, [{"globalId": "only-flat", "reason": "no triangles with area"}])
        # The default still accepts closed, consistently wound meshes only.
        excluded = []
        self.assertEqual([item["globalId"] for item, _, _ in prepare_ifc.normalize(meshes, origin, excluded)],
                         ["closed"])
        self.assertEqual([item["reason"] for item in excluded],
                         ["open or non-manifold edge", "inconsistent winding", "degenerate triangle",
                          "degenerate triangle"])

    def test_open_copies_of_structure_compare_surface_area(self):
        def box(low, high):
            corners = np.array([[x, y, z] for z in (low[2], high[2]) for y in (low[1], high[1]) for x in (low[0], high[0])],
                               dtype=np.float32)
            faces = np.array([[0, 2, 1], [1, 2, 3], [4, 5, 6], [5, 7, 6], [0, 1, 4], [1, 5, 4],
                              [2, 6, 3], [3, 6, 7], [0, 4, 2], [2, 4, 6], [1, 3, 5], [3, 7, 5]])
            return corners, faces
        corners, faces = box((0, 0, 0), (4, 0.2, 3))
        self.assertAlmostEqual(prepare_ifc.mesh_area(corners, faces), 2 * (0.8 + 12 + 0.6), places=4)
        structure = [({"globalId": "S", "closed": False}, corners, faces[:-2])]
        architecture = [
            ({"globalId": "copy", "closed": True}, corners, faces),
            ({"globalId": "open-copy", "closed": False}, corners, faces[:-2]),
            ({"globalId": "half", "closed": False}, corners, faces[:6]),
        ]
        excluded = []
        kept = prepare_ifc.drop_duplicates(architecture, structure, excluded)
        self.assertEqual([info["globalId"] for info, _, _ in kept], ["half"])
        self.assertEqual([item["globalId"] for item in excluded], ["copy", "open-copy"])


def element(id, low, high):
    return {"id": id, "bounds": [list(low), list(high)]}


class ApiTests(unittest.TestCase):
    def client(self, path, runner=None):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        patcher = patch.object(ifc_api, "IFC_ROOT", Path(path))
        patcher.start()
        self.addCleanup(patcher.stop)
        ifc_api.read_manifest.cache_clear()
        app = FastAPI()
        app.include_router(ifc_api.router)
        app.state.pierce_runner = runner
        return TestClient(app)

    def bundle(self, path, bundle_id, elements, cells):
        directory = Path(path) / "runs" / bundle_id
        directory.mkdir(parents=True)
        manifest = {"id": bundle_id, "scope": "building", "elements": elements, "chunks": [{"file": "structure-0.bin"}],
                    "cells": [{"a": a, "b": b, "pairCount": len(pairs), "file": f"pairs-{a}-{b}.bin"} for a, b, pairs in cells]}
        (directory / "manifest.json").write_text(json.dumps(manifest))
        (Path(path) / "building.json").write_text(json.dumps({"id": bundle_id}))
        for a, b, pairs in cells:
            (directory / f"pairs-{a}-{b}.bin").write_bytes(b"".join(struct.pack("<II", *pair) for pair in pairs))
        for discipline in elements:
            (directory / f"{discipline}.pre").touch()
        return directory

    def test_cell_pagination_and_private_files(self):
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path)
            bundle_id = "a" * 32
            elements = {
                "structure": [element(0, (0, 0, 0), (2, 2, 1)), element(1, (5, 0, 0), (6, 1, 1))],
                "ventilation": [element(0, (1, 1, 0.5), (3, 1.5, 0.8)), element(1, (1.5, 3, 0), (5.5, 4, 1)),
                                element(2, (5.5, 0.5, 0.2), (7, 0.6, 0.3))],
            }
            directory = self.bundle(path, bundle_id, elements, [("structure", "ventilation", [(0, 0), (1, 2)])])
            (directory / "structure-0.bin").write_bytes(b"mesh")
            endpoint = f"/api/ifc/{bundle_id}"
            self.assertEqual(client.get("/api/ifc/building").json()["id"], bundle_id)
            self.assertEqual(client.get(endpoint + "/pairs/structure/ventilation?offset=1&limit=1").json(),
                             {"total": 2, "pairs": [[1, 2]]})
            self.assertEqual(client.get(endpoint + "/pairs/structure/ventilation?offset=2").json()["pairs"], [])
            self.assertEqual(client.get(endpoint + "/pairs/ventilation/structure").status_code, 404)
            self.assertEqual(client.get(endpoint + "/mesh/structure-0.bin").content, b"mesh")
            self.assertEqual(client.get(endpoint + "/mesh/pairs-structure-ventilation.bin").status_code, 404)

    def test_baselines_are_served_once_recorded(self):
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path)
            bundle_id = "e" * 32
            elements = {"structure": [element(0, (0, 0, 0), (1, 1, 1))], "ventilation": [element(0, (0, 0, 0), (1, 1, 1))]}
            directory = self.bundle(path, bundle_id, elements, [("structure", "ventilation", [(0, 0)])])
            endpoint = f"/api/ifc/{bundle_id}/baselines"
            self.assertIsNone(client.get(endpoint).json())
            self.assertEqual(client.get(endpoint + "/structure/ventilation").status_code, 404)
            (directory / "baselines.json").write_text(json.dumps({"cells": []}))
            (directory / "baselines").mkdir()
            (directory / "baselines" / "structure-ventilation.json").write_text(json.dumps({"treeSide": "structure"}))
            self.assertEqual(client.get(endpoint).json(), {"cells": []})
            self.assertEqual(client.get(endpoint + "/structure/ventilation").json(), {"treeSide": "structure"})
            self.assertEqual(client.get(endpoint + "/ventilation/structure").status_code, 404)

    def test_live_cell_and_matrix_use_the_runner(self):
        runner = Mock()
        runner.time_ifc_matrix.side_effect = lambda jobs, runs=5, warmup_jobs=None: (
            [{"pairs": [[0, 1]], "resultCount": 1} for _ in jobs], {"passes": 3})
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path, runner)
            bundle_id = "b" * 32
            elements = {"structure": [{}], "ventilation": [{}], "electrical": [{}, {}]}
            directory = self.bundle(path, bundle_id, elements, [
                ("structure", "ventilation", []), ("structure", "electrical", []), ("ventilation", "electrical", [])])
            result = client.post(f"/api/ifc/{bundle_id}/live/ventilation/electrical").json()
            self.assertEqual(result, {"a": "ventilation", "b": "electrical", "pairs": [[0, 1]], "resultCount": 1,
                                      "warmup": {"passes": 3}})
            self.assertEqual(runner.time_ifc_matrix.call_args.args[0], [(
                f"ifc-{bundle_id}-ventilation-electrical",
                (directory / "ventilation.pre", directory / "electrical.pre"), (1, 2), None)])
            # One join warms the GPU up with the whole matrix.
            self.assertEqual(len(runner.time_ifc_matrix.call_args.kwargs["warmup_jobs"]), 3)
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/live/electrical/ventilation").status_code, 404)
            matrix = client.post(f"/api/ifc/{bundle_id}/live/matrix").json()["cells"]
            self.assertEqual([(cell["a"], cell["b"]) for cell in matrix], [
                ("structure", "ventilation"), ("structure", "electrical"), ("ventilation", "electrical")])
            self.assertEqual(len(runner.time_ifc_matrix.call_args.args[0]), 3)

    def test_warmup_runs_in_the_background_once(self):
        import threading
        runner = Mock()
        release = threading.Event()
        runner.time_ifc_matrix.side_effect = lambda jobs, runs=5: (release.wait(5), ([], {"passes": 3}))[1]
        ifc_api.warm_job.state = {"state": "cold", "bundleId": None, "error": None}
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path, runner)
            bundle_id = "e" * 32
            self.bundle(path, bundle_id, {"structure": [{}], "plumbing": [{}]}, [("structure", "plumbing", [])])
            self.assertEqual(client.get(f"/api/ifc/{bundle_id}/live/state").json()["state"], "cold")
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/live/prepare").json()["state"], "warming")
            # A second page load while warming does not start a second warm-up.
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/live/prepare").json()["state"], "warming")
            release.set()
            for _ in range(100):
                if client.get(f"/api/ifc/{bundle_id}/live/state").json()["state"] != "warming":
                    break
                threading.Event().wait(0.02)
            self.assertEqual(client.get(f"/api/ifc/{bundle_id}/live/state").json()["state"], "ready")
            runner.time_ifc_matrix.assert_called_once()
            self.assertEqual(runner.time_ifc_matrix.call_args.kwargs, {"runs": 0})
            client.post("/api/ifc/live/reset")
            self.assertEqual(client.get(f"/api/ifc/{bundle_id}/live/state").json()["state"], "cold")

    def test_memory_measurement_runs_in_the_background_under_the_runner_lock(self):
        import threading
        from backend import ifc_memory_profile

        runner = Mock()
        runner.lock = threading.Lock()
        started, release = threading.Event(), threading.Event()

        def fake_measure(bundle_id, progress):
            progress(1, 2, "Shared · run 1 of 1")
            started.set()
            release.wait(5)
            (Path(path) / "runs" / bundle_id / "memory.json").write_text(json.dumps({"bundleId": bundle_id}))

        with tempfile.TemporaryDirectory() as path, patch.object(ifc_memory_profile, "measure", fake_measure):
            client = self.client(path, runner)
            bundle_id = "d" * 32
            self.bundle(path, bundle_id, {"structure": [{}], "ventilation": [{}]}, [("structure", "ventilation", [])])
            endpoint = f"/api/ifc/{bundle_id}/memory"
            self.assertEqual(client.get(endpoint).json()["measurement"], None)
            self.assertEqual(client.post(endpoint + "/measure").status_code, 202)
            self.assertTrue(started.wait(5))
            self.assertTrue(runner.lock.locked(), "live runs must wait for the measurement")
            self.assertEqual(client.get(endpoint).json()["job"]["step"], 1)
            self.assertEqual(client.post(endpoint + "/measure").status_code, 409)
            release.set()
            for _ in range(100):
                if not client.get(endpoint).json()["job"]["running"]:
                    break
                threading.Event().wait(.05)
            body = client.get(endpoint).json()
            self.assertEqual(body["measurement"], {"bundleId": bundle_id})
            self.assertIsNone(body["job"]["error"])
            self.assertFalse(runner.lock.locked())
            with runner.lock:
                self.assertEqual(client.post(endpoint + "/measure").status_code, 409)

    def test_pair_hits_are_served_once_recorded(self):
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path)
            bundle_id = "f" * 32
            elements = {"structure": [element(0, (0, 0, 0), (1, 1, 1))], "ventilation": [element(0, (0, 0, 0), (1, 1, 1))]}
            directory = self.bundle(path, bundle_id, elements, [("structure", "ventilation", [(0, 0)])])
            endpoint = f"/api/ifc/{bundle_id}/pair-hits"
            self.assertIsNone(client.get(endpoint).json())
            self.assertEqual(client.get(endpoint + "/structure/ventilation").status_code, 404)
            (directory / "pair-hits.json").write_text(json.dumps({"cells": []}))
            (directory / "pair-hits").mkdir()
            (directory / "pair-hits" / "structure-ventilation.json").write_text(json.dumps({"rows": [[0, 0]]}))
            self.assertEqual(client.get(endpoint).json(), {"cells": []})
            self.assertEqual(client.get(endpoint + "/structure/ventilation").json(), {"rows": [[0, 0]]})
            self.assertEqual(client.get(endpoint + "/ventilation/structure").status_code, 404)

    def test_rays_of_one_pair_keep_hits_and_misses_near_the_crossing(self):
        found = {"found": True, "hitCount": 3, "truncated": False, "limit": 10000,
                 # Two rays of a (one hits twice, one misses near the crossing), one far miss, one ray of b that hits.
                 "raysA": [[4, 0, 0.5, 0.5, 2, 0.5, 0.5], [5, 0, 0.6, 0.5, 2, 0.6, 0.5], [6, 0, 9, 9, 1, 9, 9]],
                 "raysB": [[7, 0.5, 0.5, -1, 0.5, 0.5, 2]],
                 "hits": [[0, 4, 1, 0.5] + [0] * 9, [0, 4, 2, 1.0] + [0] * 9, [1, 7, 3, 1.5] + [0] * 9]}
        runner = Mock()
        runner.pair_hits.return_value = found
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path, runner)
            bundle_id = "c" * 32
            elements = {"structure": [element(0, (0, 0, 0), (1, 1, 1))],
                        "ventilation": [element(0, (0.2, 0.2, 0.2), (2, 1, 1))]}
            self.bundle(path, bundle_id, elements, [("structure", "ventilation", [(0, 0)])])
            answer = client.post(f"/api/ifc/{bundle_id}/rays/structure/ventilation/0/0").json()
            self.assertEqual(runner.pair_hits.call_args.args[1:], (0, 0))
            self.assertIs(runner.pair_hits.call_args.kwargs["load"], False)  # rays never load the join
            self.assertEqual(answer["traced"], {"a": 3, "b": 1})
            self.assertEqual([(ray[0], ray[-1]) for ray in answer["rays"]["a"]], [(4, 2), (5, 0)])
            self.assertEqual([(ray[0], ray[-1]) for ray in answer["rays"]["b"]], [(7, 1)])
            self.assertEqual(answer["hits"][2], {"from": "b", "edge": 7, "point": [0.5, 0.5, 0.5]})
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/rays/structure/ventilation/1/0").status_code, 422)
            runner.pair_hits.side_effect = ifc_api.DemoError("Pierce is busy.", 409)
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/rays/structure/ventilation/0/0").status_code, 409)

    def test_live_joins_require_the_matrix_bundle(self):
        with tempfile.TemporaryDirectory() as path:
            client = self.client(path, Mock())
            self.assertIsNone(client.get("/api/ifc/building").json())
            bundle_id = "c" * 32
            directory = Path(path) / "runs" / bundle_id
            directory.mkdir(parents=True)
            # A version 1 bundle has no cells.
            (directory / "manifest.json").write_text(json.dumps({"id": bundle_id, "scope": "building", "elements": {}}))
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/live/matrix").status_code, 404)
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/live/structure/ventilation").status_code, 404)
            self.assertEqual(client.get(f"/api/ifc/{bundle_id}/pairs/structure/ventilation").status_code, 404)
            self.assertEqual(client.get("/api/ifc/current").status_code, 404)



class PairHitsRecordingTests(unittest.TestCase):
    """backend.ifc_pair_hits: exact duplicates and multi-hit rays from every pair's hits."""

    def hits(self, *rays):
        return [[direction, edge, 0, 0.5] + [0] * 9 for direction, edge, count in rays for _ in range(count)]

    def test_rows_and_totals_split_the_duplicates(self):
        from backend.ifc_pair_hits import cell_totals, pair_row

        # Pair (0, 0): a's ray 1 hits twice, a's ray 2 once, b's ray 9 once. Pair (0, 1): a's ray 1 again, once.
        first, rays_first = pair_row(0, 0, self.hits((0, 1, 2), (0, 2, 1), (1, 9, 1)))
        second, rays_second = pair_row(0, 1, self.hits((0, 1, 1)))
        self.assertEqual(first, [0, 0, 3, 2, 1, 1, 1, 2])
        self.assertEqual(second, [0, 1, 1, 1, 0, 0, 0, 1])
        rays = {}
        for per_ray in (rays_first, rays_second):
            for ray, count in per_ray.items():
                value = rays.setdefault(ray, [0, 0])
                value[0] += count
                value[1] += 1
        totals = cell_totals([first, second], rays, (10, 20))
        self.assertEqual((totals["hits"], totals["pairs"], totals["duplicates"]), (5, 2, 3))
        # 5 hits from 4 ray-pair combinations: 1 repeat hit along one ray, 2 further rays on the same pair.
        self.assertEqual((totals["repeatHitsOneRay"], totals["furtherRays"]), (1, 2))
        self.assertEqual((totals["raysTraced"], totals["raysHit"], totals["multiHitRays"], totals["raysOnSeveralPairs"]),
                         (30, 3, 1, 1))
        self.assertEqual(totals["hitsPerRay"], [[1, 2], [3, 1]])
        self.assertEqual([d["raysHit"] for d in totals["directions"]], [2, 1])
        self.assertEqual([d["hits"] for d in totals["directions"]], [4, 1])

    def test_recording_checks_pairs_and_raw_hits(self):
        from backend.ifc_pair_hits import RecordingError, record_cell

        hits = {(0, 0): self.hits((0, 1, 2), (1, 9, 1)), (1, 0): self.hits((0, 3, 1))}

        def pair_hits(job, a, b, limit=None):
            rows = hits[(a, b)]
            return {"found": True, "truncated": False, "hitCount": len(rows), "hits": rows}

        runner = Mock()
        runner.pair_hits.side_effect = pair_hits
        runner.run_ifc_matrix.return_value = [{"pairs": [[0, 0], [1, 0]], "rawHitCount": 4}]
        cell = {"a": "structure", "b": "ventilation"}
        totals, rows = record_cell(runner, ("job",), cell, {(0, 0), (1, 0)}, (5, 5), 4, progress=lambda line: None)
        self.assertEqual((totals["hits"], totals["duplicates"], totals["rawHitCount"]), (4, 2, 4))
        self.assertEqual(rows[0], [0, 0, 2, 1, 1, 1, 1, 2])
        with self.assertRaisesRegex(RecordingError, "baselines.json"):
            record_cell(runner, ("job",), cell, {(0, 0), (1, 0)}, (5, 5), 5, progress=lambda line: None)
        with self.assertRaisesRegex(RecordingError, "recorded pairs"):
            record_cell(runner, ("job",), cell, {(0, 0)}, (5, 5), progress=lambda line: None)
        runner.run_ifc_matrix.return_value = [{"pairs": [[0, 0], [1, 0]], "rawHitCount": 6}]
        with self.assertRaisesRegex(RecordingError, "add up"):
            record_cell(runner, ("job",), cell, {(0, 0), (1, 0)}, (5, 5), progress=lambda line: None)

    def test_a_cut_off_pair_is_asked_again_with_the_largest_limit(self):
        from backend.ifc_pair_hits import MAX_LIMIT, RecordingError, pair_hits_complete

        runner = Mock()
        runner.pair_hits.side_effect = [{"found": True, "truncated": True, "hitCount": 3, "hits": [[0] * 13] * 2},
                                        {"found": True, "truncated": False, "hitCount": 3, "hits": [[0] * 13] * 3}]
        self.assertEqual(len(pair_hits_complete(runner, ("job",), 0, 0)["hits"]), 3)
        self.assertEqual(runner.pair_hits.call_args.kwargs["limit"], MAX_LIMIT)
        runner.pair_hits.side_effect = [{"found": False, "truncated": False, "hitCount": 0, "hits": []}]
        with self.assertRaisesRegex(RecordingError, "did not find"):
            pair_hits_complete(runner, ("job",), 0, 0)

class MemorySummaryTests(unittest.TestCase):
    def run_record(self, bvh, device):
        dataset = {"discipline": "structure", "vertexBytes": 12, "indexBytes": 12, "triangleObjectBytes": 4,
                   "edgeEndpointBytes": 24, "edgeObjectBytes": 4, "bvhBytes": bvh, "bvhBuildScratchBytes": 8,
                   "allocatedBytes": 56 + bvh, "deviceBytes": device, "devicePeakBytes": device, "loadMs": 1.0}
        cell = {"a": "structure", "b": "ventilation", "pairCount": 3, "newDatasets": [1, 2],
                "estimationScratchBytes": 20, "hashTableBytes": 8200, "statsBytes": 4, "resultBufferBytes": 8200,
                "hashAttempts": 1, "deviceTransientBytes": 0, "queryMs": 1.0}
        return {"device": "GPU", "totalBytes": 8 * 2 ** 30, "datasets": [dataset], "cells": [cell],
                "residentBytes": 56 + bvh, "datasetReads": 2, "launcherBytes": 272, "runtimeDeviceBytes": 2 ** 20,
                "deviceResidentBytes": device, "devicePeakBytes": device, "peakStage": "BVH build · structure",
                "sampledPeakAboveIdleBytes": device, "hostPeakBytes": 100}

    def test_exact_sizes_must_repeat_and_device_numbers_are_summarized(self):
        from backend.ifc_memory_profile import MeasurementError, summarize

        _, _, summary = summarize([self.run_record(64, device) for device in (2 ** 21, 2 ** 22, 2 ** 21)])
        self.assertEqual(summary["residentBytes"], 120)
        self.assertEqual(summary["datasets"][0]["deviceBytes"], {"median": 2 ** 21, "min": 2 ** 21, "max": 2 ** 22})
        with self.assertRaises(MeasurementError):
            summarize([self.run_record(64, 2 ** 21), self.run_record(128, 2 ** 21)])


class BaselineRecordingTests(unittest.TestCase):
    def test_tree_goes_on_the_smaller_side_and_candidates_keep_cell_order(self):
        from backend import ifc_baselines

        manifest = {"elements": {"structure": [{}] * 2, "plumbing": [{}] * 5}}
        self.assertEqual(ifc_baselines.tree_side(manifest, "structure", "plumbing"), "structure")
        self.assertEqual(ifc_baselines.tree_side(manifest, "plumbing", "structure"), "structure")
        with tempfile.TemporaryDirectory() as path:
            candidates, objects = Path(path) / "c.csv", Path(path) / "o.csv"
            candidates.write_text("a,b,accepted,triangle_tests\n1,4,1,3\n0,2,0,12\n")
            objects.write_text("b,descent_tests,leaf_tests,object_tests\n2,5,1,3\n4,3,2,9\n")
            # TOUCH ran with its tree on structure, the cell's second discipline: pairs come back as (structure, plumbing).
            pairs, work = ifc_baselines.touch_work(candidates, objects, "structure", "plumbing", 5)
            self.assertEqual(pairs, [[2, 0, 0, 12], [4, 1, 1, 3]])
            self.assertEqual(work["descentTests"], [0, 0, 5, 0, 3])
            self.assertEqual(work["leafTests"], [0, 0, 1, 0, 2])
            objects.write_text("b,descent_tests,leaf_tests,object_tests\n5,1,1,1\n")
            with self.assertRaises(ifc_baselines.RecordingError):
                ifc_baselines.touch_work(candidates, objects, "structure", "plumbing", 5)

    def test_median_run_keeps_its_parts(self):
        from backend.ifc_baselines import median_run

        runs = [{"queryMs": 9, "filterMs": 7}, {"queryMs": 3, "filterMs": 2}, {"queryMs": 5, "filterMs": 1}]
        self.assertEqual(median_run(runs, "queryMs"), {"queryMs": 5, "filterMs": 1})
