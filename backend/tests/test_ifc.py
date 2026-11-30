"""Geometry and object identity checks for the IFC pilot."""
import json
from pathlib import Path
import struct
import tempfile
import unittest
from unittest.mock import patch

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


class ApiTests(unittest.TestCase):
    def test_building_query_uses_complete_prepared_layers(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from unittest.mock import Mock

        with tempfile.TemporaryDirectory() as path, patch.object(ifc_api, "IFC_ROOT", Path(path)):
            app = FastAPI()
            app.include_router(ifc_api.router)
            runner = Mock()
            runner.run_ifc.return_value = {"pairs": [[0, 1]], "resultCount": 1}
            app.state.pierce_runner = runner
            client = TestClient(app)
            self.assertIsNone(client.get("/api/ifc/building").json())
            bundle_id = "b" * 32
            directory = Path(path) / "runs" / bundle_id
            directory.mkdir(parents=True)
            elements = {"structure": [{}], "ventilation": [{}], "electrical": [{}, {}]}
            (directory / "manifest.json").write_text(json.dumps({
                "id": bundle_id, "scope": "building", "elements": elements,
            }))
            (Path(path) / "building.json").write_text(json.dumps({"id": bundle_id}))
            for discipline in elements:
                (directory / f"{discipline}.pre").touch()
            self.assertEqual(client.get("/api/ifc/building").json()["id"], bundle_id)
            result = client.post(f"/api/ifc/{bundle_id}/live/electrical")
            self.assertEqual(result.json()["pairs"], [[0, 1]])
            runner.run_ifc.assert_called_once_with(
                f"ifc-{bundle_id}-electrical", f"ifc-{bundle_id}-",
                (directory / "structure.pre", directory / "electrical.pre"), (1, 2), collect_all_hits=True)

    def test_bundle_pagination_and_private_file_exclusion(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        with tempfile.TemporaryDirectory() as path, patch.object(ifc_api, "IFC_ROOT", Path(path)):
            app = FastAPI()
            app.include_router(ifc_api.router)
            client = TestClient(app)
            bundle_id = "a" * 32
            directory = Path(path) / "runs" / bundle_id
            directory.mkdir(parents=True)
            (Path(path) / "building.json").write_text(json.dumps({"id": bundle_id}))
            (directory / "manifest.json").write_text(json.dumps({
                "id": bundle_id, "scope": "building", "chunks": [{"file": "structure-0.bin"}], "pairCount": 2,
            }))
            (directory / "pairs.bin").write_bytes(struct.pack("<4I", 0, 3, 1, 4))
            (directory / "structure-0.bin").write_bytes(b"mesh")
            endpoint = f"/api/ifc/{bundle_id}"
            self.assertEqual(client.get("/api/ifc/building").json()["id"], bundle_id)
            self.assertEqual(client.get(endpoint + "/pairs?offset=1&limit=1").json(),
                             {"total": 2, "pairs": [[1, 4]]})
            self.assertEqual(client.get(endpoint + "/pairs?offset=2").json()["pairs"], [])
            self.assertEqual(client.get(endpoint + "/mesh/structure-0.bin").content, b"mesh")
            self.assertEqual(client.get(endpoint + "/mesh/pairs.bin").status_code, 404)

    def test_live_joins_require_the_whole_building_bundle(self):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        with tempfile.TemporaryDirectory() as path, patch.object(ifc_api, "IFC_ROOT", Path(path)):
            app = FastAPI()
            app.include_router(ifc_api.router)
            client = TestClient(app)
            bundle_id = "c" * 32
            directory = Path(path) / "runs" / bundle_id
            directory.mkdir(parents=True)
            (directory / "manifest.json").write_text(json.dumps({"id": bundle_id, "elements": {}}))
            self.assertEqual(client.post(f"/api/ifc/{bundle_id}/live/ventilation").status_code, 404)
            self.assertEqual(client.get("/api/ifc/current").status_code, 404)
