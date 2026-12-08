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
            objects.write_text("b,level,descent_tests,leaf_tests,object_tests,first_leaf\n2,1,5,1,3,1\n4,0,3,2,9,0\n")
            # TOUCH ran with its tree on structure, the cell's second discipline: pairs come back as (structure, plumbing).
            pairs, work = ifc_baselines.touch_work(candidates, objects, "structure", "plumbing", 5)
            self.assertEqual(pairs, [[2, 0, 0, 12], [4, 1, 1, 3]])
            self.assertEqual(work["level"], [-1, -1, 1, -1, 0])
            self.assertEqual(work["leafTests"], [0, 0, 1, 0, 2])
            self.assertEqual(work["firstLeaf"], [-1, -1, 1, -1, 0])
            leaves, members = Path(path) / "l.csv", Path(path) / "m.csv"
            leaves.write_text("leaf,min_x,min_y,min_z,max_x,max_y,max_z\n0,0,0,0,1,1,1\n1,1,0,0,2,1,1\n")
            members.write_text("a,leaf\n0,1\n1,0\n")
            tree = ifc_baselines.touch_tree(leaves, members, 2)
            self.assertEqual(tree["leafOf"], [1, 0])
            # Plumbing 2 scans leaf 1, which holds structure 0; plumbing 4 scans leaves 0-1, which hold structure 1.
            ifc_baselines.check_scans(pairs, work, tree, tree_is_a=False)
            tree["leafOf"] = [0, 0]
            with self.assertRaises(ifc_baselines.RecordingError):
                ifc_baselines.check_scans(pairs, work, tree, tree_is_a=False)
            objects.write_text("b,level,descent_tests,leaf_tests,object_tests,first_leaf\n5,0,1,1,1,0\n")
            with self.assertRaises(ifc_baselines.RecordingError):
                ifc_baselines.touch_work(candidates, objects, "structure", "plumbing", 5)

    def test_median_run_keeps_its_parts(self):
        from backend.ifc_baselines import median_run

        runs = [{"queryMs": 9, "filterMs": 7}, {"queryMs": 3, "filterMs": 2}, {"queryMs": 5, "filterMs": 1}]
        self.assertEqual(median_run(runs, "queryMs"), {"queryMs": 5, "filterMs": 1})
