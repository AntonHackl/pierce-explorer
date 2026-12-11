"""The demo API's rule route on a small synthetic bundle, replayed and live (with a stand-in worker)."""
import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from backend.tests.test_demo_rules import FIRE, joins, np

BUNDLE = "b" * 32


def element(name="x", cls="IfcFlowSegment"):
    return {"name": name, "class": cls, "storey": 0.0}


def write_bundle(root):
    directory = Path(root) / "runs" / BUNDLE
    (directory / "fire").mkdir(parents=True)
    (Path(root) / "demo-building.json").write_text(json.dumps({"id": BUNDLE}))
    elements = {"structure": [element("slab", "IfcSlab")], "architecture": [element(cls="IfcWall")] * 6,
                "ventilation": [element()] * 9, "plumbing": [element()] * 4, "electrical": [element()]}
    (directory / "manifest.json").write_text(json.dumps({"elements": elements, "floors": []}))
    cells = []
    for (a, b), pairs in joins().items():
        name = f"pairs-{a}-{b}.bin"
        (directory / "fire" / name).write_bytes(b"".join(struct.pack("<II", *p) for p in pairs.tolist()))
        cells.append({"a": a, "b": b, "pairCount": len(pairs), "file": name})
    fire = {**FIRE, "ratings": {"structure": {"0": 120}, "architecture": {"5": 30}}, "cells": cells,
            "skinRule": {"face": 0.005, "cos": 0.9}}
    (directory / "fire" / "manifest.json").write_text(json.dumps(fire))
    (directory / "fire-check.json").write_text(json.dumps({"rows": [
        {"kind": "passes through", "service": "plumbing", "serviceId": 1, "host": "structure", "hostId": 0,
         "rating": 120, "group": "slab"}]}))
    return directory


@unittest.skipIf(np is None, "Install numpy for the demo API tests")
class DemoApiTests(unittest.TestCase):
    def client(self, root, runner=None):
        from fastapi import FastAPI
        from fastapi.testclient import TestClient
        from backend import demo_api

        patcher = patch.object(demo_api, "IFC_ROOT", Path(root))
        patcher.start()
        self.addCleanup(patcher.stop)
        app = FastAPI()
        app.include_router(demo_api.router)
        app.state.pierce_runner = runner
        return TestClient(app)

    def test_replayed_rules(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            client = self.client(root)
            info = client.get("/api/demo/building").json()
            self.assertEqual((info["bundleId"], info["fire"]["skins"], info["fire"]["fireDampers"]), (BUNDLE, 4, 1))
            self.assertIn("original authors", info["attribution"])
            r1 = client.post("/api/demo/rule", json={"rule": "through-rated-no-opening", "minRating": 20}).json()
            self.assertEqual(sorted((r["service"]["discipline"], r["service"]["id"]) for r in r1["rows"]),
                             [("plumbing", 1), ("ventilation", 8)])
            self.assertEqual(r1["verifier"]["matched"], 1)
            self.assertEqual(r1["verifier"]["onlyPierce"], [["ventilation", 8, "architecture", 5]])
            self.assertEqual(r1["source"], "replay")
            self.assertIsNone(r1["steps"][0]["ms"])
            r3 = client.post("/api/demo/rule", json={"rule": "openings-use", "services": ["plumbing"]}).json()
            self.assertEqual([(r["opening"], r["used"]) for r in r3["rows"]], [(0, True), (1, False)])
            self.assertEqual(client.post("/api/demo/rule", json={"rule": "nope"}).status_code, 422)

    def test_live_rule_times_the_pierce_steps(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            recorded = joins()

            def time_matrix(jobs, runs):
                results = []
                for key, paths, counts, expected in jobs:
                    a, b = key.split("-")[-2:]
                    results.append({"pairs": recorded[(a, b)].tolist(), "queryExecutionMs": 2.0,
                                    "queryRunsMs": [2.0] * runs, "resultCount": len(recorded[(a, b)]),
                                    "hashAttempts": 1, "datasetReads": 0, "residentGpuBytes": 1})
                return results, {"passes": 3}

            runner = Mock(time_ifc_matrix=Mock(side_effect=time_matrix))
            client = self.client(root, runner)
            body = client.post("/api/demo/rule", json={"rule": "through-rated-no-opening", "minRating": 20,
                                                       "source": "live"}).json()
            self.assertTrue(body["livePairsEqualRecorded"])
            pierce = [s for s in body["steps"] if s["kind"] == "pierce"]
            self.assertEqual([s["ms"] for s in pierce], [6.0, 6.0])
            self.assertEqual(len(runner.time_ifc_matrix.call_args.args[0]), 6)


if __name__ == "__main__":
    unittest.main()
