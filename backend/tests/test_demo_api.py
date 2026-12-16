"""The demo API on a small synthetic bundle, replayed and live (with a stand-in worker)."""
import os
import json
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from backend.tests.test_demo_query import NOT_TESTED
from backend.tests.test_demo_rules import FIRE, joins, np

BUNDLE = "b" * 32


def masked(pairs, options):
    """What the worker returns for a masked query: the whole join's pairs inside maskA and maskB (RUNTIME.md)."""
    import base64

    pairs = np.asarray(pairs, dtype=np.int64).reshape(-1, 2)
    for column, name in ((0, "maskA"), (1, "maskB")):
        if name in options:
            bits = np.unpackbits(np.frombuffer(base64.b64decode(options[name]), dtype=np.uint8), bitorder="little")
            pairs = pairs[bits[pairs[:, column]].astype(bool)]
    return pairs.tolist()


def element(name="x", cls="IfcFlowSegment"):
    return {"name": name, "class": cls, "storey": 0.0}


def write_bundle(root):
    directory = Path(root) / "runs" / BUNDLE
    (directory / "fire").mkdir(parents=True)
    (Path(root) / "demo-building.json").write_text(json.dumps({"id": BUNDLE}))
    elements = {"structure": [element("slab", "IfcSlab")], "architecture": [element(cls="IfcWall")] * 6,
                "ventilation": [element()] * 5 + [element(cls="IfcFlowFitting")] * 4, "plumbing": [element()] * 4,
                "electrical": [element()]}
    # One bundle cell, structure x ventilation: pair (0, 1) found from ventilation's edges only, (0, 6) from both.
    (directory / "pairs-structure-ventilation.bin").write_bytes(struct.pack("<IIII", 0, 1, 0, 6))
    (directory / "directions").mkdir()
    (directory / "directions" / "structure-ventilation.u8").write_bytes(bytes([2, 3]))
    (directory / "manifest.json").write_text(json.dumps({"elements": elements, "floors": [], "cells": [
        {"a": "structure", "b": "ventilation", "pairCount": 2, "file": "pairs-structure-ventilation.bin"}]}))
    cells = []
    for (a, b), pairs in joins().items():
        name = f"pairs-{a}-{b}.bin"
        (directory / "fire" / name).write_bytes(b"".join(struct.pack("<II", *p) for p in pairs.tolist()))
        cells.append({"a": a, "b": b, "pairCount": len(pairs), "file": name})
    (directory / "fire" / "skins-0.bin").write_bytes(b"mesh")
    fire = {**FIRE, "ratings": {"structure": {"0": 120}, "architecture": {"5": 30}}, "cells": cells,
            "preparedAt": "2026-12-11T10:00:00+00:00",
            "skinRule": {"face": 0.005, "cos": 0.9}, "chunks": [{"file": "skins-0.bin", "discipline": "skins"}]}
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
            self.assertEqual((r1["source"], r1["recordedAt"]), ("replay", "2026-12-11T10:00:00+00:00"))
            self.assertIsNone(r1["steps"][0]["ms"])
            r3 = client.post("/api/demo/rule", json={"rule": "openings-use", "services": ["plumbing"]}).json()
            self.assertEqual([(r["opening"], r["used"]) for r in r3["rows"]], [(0, True), (1, False)])
            # No clean passages and no opening GlobalIds in this check: the CPU check saw no opening used.
            self.assertEqual((r3["verifier"]["kind"], r3["verifier"]["matched"], r3["verifier"]["onlyPierce"]),
                             ("openings", 1, [0]))
            self.assertEqual(client.post("/api/demo/rule", json={"rule": "nope"}).status_code, 422)

    def test_live_rule_times_the_pierce_steps(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            recorded = joins()

            def time_matrix(jobs, runs, **options):
                results = []
                for key, paths, counts, expected, query_options in jobs:
                    a, b = key.split("-")[-2:]
                    pairs = masked(recorded[(a, b)], query_options)
                    results.append({"pairs": pairs, "queryExecutionMs": 2.0, "queryRunsMs": [2.0] * runs,
                                    "resultCount": len(pairs), "hashAttempts": 1, "datasetReads": 0,
                                    "residentGpuBytes": 1, "activeEdges": [10, 20],
                                    "program": "extended" if query_options else "plain"})
                return results, {"passes": 3}

            runner = Mock(time_ifc_matrix=Mock(side_effect=time_matrix))
            client = self.client(root, runner)
            body = client.post("/api/demo/rule", json={"rule": "through-rated-no-opening", "minRating": 20,
                                                       "source": "live"}).json()
            self.assertTrue(body["livePairsEqualRecorded"])
            pierce = [s for s in body["steps"] if s["kind"] == "pierce"]
            self.assertEqual([s["ms"] for s in pierce], [6.0, 6.0])
            jobs = {job[0].split("-", 2)[2]: job[4] for job in runner.time_ifc_matrix.call_args.args[0]}
            self.assertEqual(len(jobs), 6)
            # At >= 20 every skin and opening counts, so only ventilation is masked: its fire damper (7) is left out.
            self.assertEqual({name: sorted(options) for name, options in jobs.items() if options},
                             {"skins-ventilation": ["maskB"]})
            self.assertEqual(masked([[0, 6], [0, 7], [0, 8]], jobs["skins-ventilation"]), [[0, 6], [0, 8]])
            self.assertEqual((pierce[0]["masksAppliedBy"], pierce[0]["fireDampersExcluded"]),
                             ("worker (query-time masks)", 1))
            self.assertEqual(pierce[0]["cells"][0]["metrics"]["source"], "live")
            self.assertEqual(pierce[0]["cells"][0]["metrics"]["activeEdges"], [10, 20])
            self.assertEqual(body["query"]["plan"][0], "Pierce: overlap(services, skins of rated plates)")
            # At >= 60 only slab 0's skins count: the skins side is masked too, and the rows match replay.
            body = client.post("/api/demo/rule", json={"rule": "through-rated-no-opening", "minRating": 60,
                                                       "source": "live"}).json()
            jobs = {job[0].split("-", 2)[2]: job[4] for job in runner.time_ifc_matrix.call_args.args[0]}
            self.assertEqual(sorted(jobs["skins-plumbing"]), ["maskA"])
            self.assertTrue(body["livePairsEqualRecorded"])
            replay = client.post("/api/demo/rule", json={"rule": "through-rated-no-opening", "minRating": 60}).json()
            self.assertEqual(body["rows"], replay["rows"])
            self.assertEqual([s["pairs"] for s in body["steps"]], [s["pairs"] for s in replay["steps"]])
            self.assertEqual(replay["steps"][0]["masksAppliedBy"], "backend filter of the recorded pairs")

    def test_assets(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            client = self.client(root)
            self.assertEqual(client.get("/api/demo/manifest").json()["cells"][0]["pairCount"], 2)
            self.assertEqual(client.get("/api/demo/fire").json()["fireDampers"], FIRE["fireDampers"])
            self.assertEqual(client.get("/api/demo/fire/mesh/skins-0.bin").content, b"mesh")
            missing = client.get("/api/demo/fire/mesh/manifest.json")
            self.assertEqual((missing.status_code, missing.json()["code"]), (404, None))

    def test_replayed_query_with_masks_swaps_and_directions(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            client = self.client(root)
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"},
                                                        "b": {"discipline": "ventilation"}}).json()
            self.assertEqual(body["pairs"], [[0, 1, 2], [0, 6, 3]])
            self.assertEqual(body["counts"], {"total": 2, "fromAOnly": 0, "fromBOnly": 1, "both": 1, **NOT_TESTED})
            self.assertEqual((body["source"], body["cell"]["swapped"]), ("replay", False))
            self.assertIsNone(body["recordedAt"])  # no direction recording manifest in this bundle
            (Path(root) / "runs" / BUNDLE / "directions" / "manifest.json").write_text(
                json.dumps({"recordedAt": "2026-12-11T14:58:57+00:00"}))
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"},
                                                        "b": {"discipline": "ventilation"}}).json()
            self.assertEqual(body["recordedAt"], "2026-12-11T14:58:57+00:00")
            # The other order: sides and direction bits swap.
            body = client.post("/api/demo/query", json={"a": {"discipline": "ventilation", "classes": ["IfcFlowFitting"]},
                                                        "b": {"discipline": "structure"}}).json()
            self.assertEqual(body["pairs"], [[6, 0, 3]])
            self.assertEqual(body["selection"]["a"], {"elements": 4, "of": 9, "edges": None})
            self.assertEqual(body["metrics"]["masksAppliedBy"], "backend filter of the recorded pairs")
            self.assertEqual(body["query"]["plan"][1], "backend: keep the recorded pairs inside the masks")
            self.assertIn("a.class IN ('IfcFlowFitting')", body["query"]["sql"])
            for request, status, code in [
                ({"a": {"discipline": "structure", "floors": [0]}, "b": {"discipline": "ventilation"}}, 503, "not_available"),
                ({"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}, "predicate": "containment"}, 422, "not_recorded"),
                ({"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}, "offset": {"side": "a", "vector": [0, 0, 1]}}, 422, "not_recorded"),
                ({"a": {"discipline": "structure"}, "b": {"discipline": "structure"}}, 422, None),
                ({"a": {"discipline": "structure"}, "b": {"discipline": "plumbing"}}, 422, None),
                ({"a": {"discipline": "structure", "classes": ["IfcDoor"]}, "b": {"discipline": "ventilation"}}, 422, None),
                ({"bundleId": "c" * 32, "a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}}, 409, "stale_bundle"),
            ]:
                response = client.post("/api/demo/query", json=request)
                self.assertEqual((response.status_code, response.json()["code"]), (status, code), request)

    def test_floor_filters_use_the_floor_index(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            manifest = json.loads((directory / "manifest.json").read_text())
            manifest["floors"] = [{"name": "0"}, {"name": "1"}]
            (directory / "manifest.json").write_text(json.dumps(manifest))
            elements = {d: [0] * len(items) for d, items in manifest["elements"].items()}
            elements["ventilation"][6] = 1
            fire = json.loads((directory / "fire" / "manifest.json").read_text())
            datasets = {name: [0] * len(d["elements"]) for name, d in fire["datasets"].items()}
            (directory / "floors.json").write_text(json.dumps({"elements": elements, "datasets": datasets}))
            client = self.client(root)
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"},
                                                        "b": {"discipline": "ventilation", "floors": [1]}}).json()
            self.assertEqual(body["pairs"], [[0, 6, 3]])
            self.assertIn("b.floor IN (1)", body["query"]["sql"])
            # Every skin and opening is on floor 0: floor 1 keeps no host, floor 0 all of them.
            rule = {"rule": "through-rated-no-opening", "minRating": 20}
            self.assertEqual(client.post("/api/demo/rule", json={**rule, "floors": [1]}).json()["rows"], [])
            self.assertEqual(len(client.post("/api/demo/rule", json={**rule, "floors": [0]}).json()["rows"]), 2)
            # Each row carries the floor the filter selects by.
            self.assertEqual([row["floor"] for row in client.post("/api/demo/rule", json=rule).json()["rows"]], [0, 0])
            openings = client.post("/api/demo/rule", json={"rule": "openings-use", "minRating": 20}).json()["rows"]
            self.assertTrue(openings and all(row["floor"] == 0 for row in openings))
            self.assertEqual(client.post("/api/demo/rule", json={**rule, "floors": [5]}).status_code, 422)

    def test_live_query_attributes_directions_without_timing_them(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            result = {"pairs": [[0, 1], [0, 6]], "queryExecutionMs": 3.0, "queryRunsMs": [3.0] * 5, "resultCount": 2,
                      "hashTableBytes": 64, "sizedPairCount": 2, "estimatedPairCount": 1}
            runner = Mock(time_ifc_matrix=Mock(return_value=([result], {"passes": 3})),
                          ifc_directions=Mock(side_effect=lambda jobs: {jobs[0][0]: ([[0, 6]], [[0, 1], [0, 6]])}),
                          memory={"totalBytes": 8, "freeBytes": 4, "reservedBytes": 1})
            client = self.client(root, runner)
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"},
                                                        "source": "live"}).json()
            self.assertEqual(body["pairs"], [[0, 1, 2], [0, 6, 3]])
            self.assertTrue(body["livePairsEqualRecorded"])
            self.assertEqual((body["metrics"]["queryMs"], body["metrics"]["slots"]), (3.0, 8))
            self.assertEqual(body["metrics"]["device"]["freeBytes"], 4)
            # The timed run is the plain query; the direction runs come separately.
            self.assertEqual(len(runner.time_ifc_matrix.call_args.args[0]), 1)
            self.assertEqual(len(runner.ifc_directions.call_args.args[0]), 1)
            self.assertEqual(runner.time_ifc_matrix.call_args.args[0][0][4], {})
            self.assertIsNone(body["metrics"]["masksAppliedBy"])

    @staticmethod
    def write_containment(directory):
        """A containment recording of structure × ventilation: ventilation 2 inside the slab, ventilation 4 ambiguous;
        ventilation 2, 7 and 8 cannot contain."""
        folder = directory / "containment"
        folder.mkdir()
        (folder / "manifest.json").write_text(json.dumps({"recordedAt": "2026-12-12T09:00:00+00:00",
                                                          "cells": {"structure-ventilation": {}}}))
        np.array([[0, 2, 8]], dtype="<i4").tofile(folder / "structure-ventilation.bin")
        np.array([[0, 4, 8]], dtype="<i4").tofile(folder / "structure-ventilation.ambiguous.bin")
        np.array([3], dtype=np.uint8).tofile(folder / "structure.closed.u8")
        np.array([3, 3, 1, 3, 3, 3, 3, 1, 1], dtype=np.uint8).tofile(folder / "ventilation.closed.u8")

    def test_paper_scale_runs_live_and_sizes_from_the_recorded_race(self):
        from backend import demo_api

        with tempfile.TemporaryDirectory() as root:
            paper, recorded = Path(root) / "paper-scale", Path(root) / "paper-scale.json"
            for name, value in (("PAPER_SCALE_ROOT", paper), ("PAPER_SCALE_RECORDED", recorded)):
                patcher = patch.object(demo_api, name, value)
                patcher.start()
                self.addCleanup(patcher.stop)
            loop = {"completedMs": [10.0, 20.5, 30.25], "nativeMs": [10.0, 10.5, 9.75], "resultCount": 4242,
                    "warmupQueries": 90, "loadMs": 812.0, "hashAttempts": 1, "sizedPairCount": 4242,
                    "estimatedPairCount": 3900}
            runner = Mock(repeat_query=Mock(return_value=loop))
            client = self.client(root, runner)
            ask = lambda **body: client.post("/api/demo/paper-scale/pierce", json=body)
            self.assertEqual(ask().json()["code"], "not_available")  # not prepared
            self.assertEqual(ask(block="5x5x5").status_code, 422)  # recorded only
            (paper / "3x3x3").mkdir(parents=True)
            for name in ("a.pre", "b.pre"):
                (paper / "3x3x3" / name).touch()
            (paper / "blocks.json").write_text(json.dumps({"blocks": {"3x3x3": {
                "vessels": {"objects": 27}, "nuclei": {"objects": 21600}}}}))
            body = ask(windowMs=500).json()
            args, kwargs = runner.repeat_query.call_args
            self.assertEqual((args[0], args[2], args[3], kwargs), ("paper-3x3x3", (27, 21600), 500.0,
                                                                   {"expected_pairs": None, "collect_all_hits": False}))
            self.assertEqual((body["answered"], body["queryMedianMs"], body["sizing"], body["pairsEqualRecorded"]),
                             (3, 10.0, {"source": "grid-estimate", "pairs": 4242}, None))
            recorded.write_text(json.dumps({"measuredAt": "2026-12-12T01:00:00+00:00",
                                            "points": [{"id": "3x3x3", "pairs": 4242}]}))
            body = ask().json()
            self.assertEqual(runner.repeat_query.call_args.kwargs["expected_pairs"], 4242)
            self.assertEqual((body["sizing"]["source"], body["pairsEqualRecorded"], body["recordedAt"], body["source"]),
                             ("recorded", True, "2026-12-12T01:00:00+00:00", "live"))
            with patch.dict(os.environ, {"PIERCE_DEMO_SOURCE": "replay"}):
                self.assertEqual(ask().json()["code"], "not_recorded")

    def test_what_if_baselines_are_served_once_recorded(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            client = self.client(root)
            missing = client.get("/api/demo/what-if/baselines")
            self.assertEqual((missing.status_code, missing.json()["code"]), (404, "not_recorded"))
            (directory / "whatif-baselines.json").write_text(json.dumps({"measuredAt": "2026-12-11T19:55:56+00:00",
                                                                         "presets": []}))
            self.assertEqual(client.get("/api/demo/what-if/baselines").json()["measuredAt"], "2026-12-11T19:55:56+00:00")

    def test_replayed_containment_and_intersection(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            client = self.client(root)
            ask = {"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}}
            self.assertEqual(client.post("/api/demo/query", json={**ask, "predicate": "intersection"}).json()["code"],
                             "not_recorded")
            self.write_containment(directory)
            body = client.post("/api/demo/query", json={**ask, "predicate": "containment"}).json()
            self.assertEqual((body["pairs"], body["ambiguousPairs"], body["containment"]), ([[0, 2, 8]], [[0, 4, 8]], "bInA"))
            self.assertEqual((body["counts"]["insideBInA"], body["counts"]["insideAInB"], body["counts"]["fromBOnly"]),
                             (1, 0, None))
            self.assertEqual(body["selection"]["containersSkipped"], {"a": 0, "b": None})
            self.assertEqual(body["recordedAt"], "2026-12-12T09:00:00+00:00")
            self.assertIn("CONTAINS(a.geom, b.geom)", body["query"]["sql"])
            # The other order: ventilation inside structure.
            other = client.post("/api/demo/query", json={"a": ask["b"], "b": ask["a"], "predicate": "containment",
                                                         "containment": "aInB"}).json()
            self.assertEqual((other["pairs"], other["ambiguousPairs"]), ([[2, 0, 4]], [[4, 0, 4]]))
            self.assertEqual(other["selection"]["containersSkipped"], {"a": None, "b": 0})
            # The ventilation side cannot contain the slab in this recording.
            reverse = client.post("/api/demo/query", json={**ask, "predicate": "containment", "containment": "aInB"})
            self.assertEqual((reverse.json()["pairs"], reverse.json()["selection"]["containersSkipped"]),
                             ([], {"a": None, "b": 3}))
            both = client.post("/api/demo/query", json={**ask, "predicate": "intersection"}).json()
            self.assertEqual(both["pairs"], [[0, 1, 2], [0, 2, 8], [0, 6, 3]])
            self.assertEqual((both["counts"]["fromBOnly"], both["counts"]["both"], both["counts"]["insideBInA"]), (1, 1, 1))
            self.assertIn("INTERSECTS(a.geom, b.geom)", both["query"]["sql"])
            fittings = client.post("/api/demo/query", json={
                "a": {"discipline": "structure"}, "b": {"discipline": "ventilation", "classes": ["IfcFlowFitting"]},
                "predicate": "intersection"}).json()
            self.assertEqual((fittings["pairs"], fittings["ambiguousPairs"]), ([[0, 6, 3]], []))
            self.assertEqual(fittings["selection"]["containersSkipped"], {"a": 0, "b": 2})
            self.assertEqual(client.post("/api/demo/query", json={**ask, "containment": "bInA"}).status_code, 422)

    def test_rule_r2_services_inside_rated_elements(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            client = self.client(root)
            request = {"rule": "embedded-in-rated", "minRating": 20, "services": ["ventilation"]}
            self.assertEqual(client.post("/api/demo/rule", json=request).json()["code"], "not_recorded")
            self.write_containment(directory)
            body = client.post("/api/demo/rule", json=request).json()
            # Ventilation 2 lies inside the slab (structure 0, rated 120 min).
            self.assertEqual([(r["service"]["id"], r["host"]["discipline"], r["host"]["id"], r["rating"], r["group"])
                              for r in body["rows"]], [(2, "structure", 0, 120, "slab")])
            # The fixture has no architecture cells, so one step; ventilation 4 is ambiguous in the slab.
            self.assertEqual([(s["host"], s["pairs"], s["masks"], s["hostsNotClosed"], s["ambiguous"])
                              for s in body["steps"]], [("structure", 1, {"structure": 1}, 0, 1)])
            self.assertEqual([(r["service"]["id"], r["host"]["id"]) for r in body["ambiguous"]], [(4, 0)])
            self.assertEqual((body["skipped"]["hostsNotClosed"], body["verifier"], body["recordedAt"]),
                             (0, None, "2026-12-12T09:00:00+00:00"))
            self.assertIn("CONTAINS(h.geom, s.geom)", body["query"]["sql"])
            # Walls only: the slab is not selected.
            self.assertEqual(client.post("/api/demo/rule", json={**request, "groups": ["wall"]}).json()["rows"], [])
            (directory / "containment-check.json").write_text(json.dumps({
                "hosts": {"structure": {"openHosts": []},
                          "architecture": {"openHosts": [{"id": 5, "class": "IfcWall", "name": "w", "reasons": ["boundary edges"]}]}},
                "cells": [{"a": "structure", "b": "ventilation", "inside": [[0, 2], [0, 3]]}]}))
            verifier = client.post("/api/demo/rule", json=request).json()["verifier"]
            self.assertEqual((verifier["kind"], verifier["matched"], verifier["onlyVerifier"]),
                             ("embedded", 1, [["ventilation", 3, "structure", 0]]))
            self.assertEqual([h["id"] for h in verifier["openHosts"]], [5])  # architecture 5 is rated 30 min

            # Live: the containment join with the rated hosts as maskA.
            stats = {"containees": 9, "containers": 1, "containersSkipped": 0, "inside": 1, "ambiguous": 0,
                     "reruns": 0, "overflow": 0, "ms": 0.4}
            result = {"pairs": [[0, 2]], "flags": [8], "ambiguousPairs": [], "queryExecutionMs": 2.0,
                      "queryRunsMs": [2.0] * 5, "resultCount": 1,
                      "containment": {"direction": "bInA", "overlapPairCount": 2, "setupMs": 0.0, "bInA": stats,
                                      "aInB": None, "ambiguous": 0, "overflow": 0}}
            runner = Mock(time_ifc_matrix=Mock(return_value=([result], {"kind": "full"})), memory=None,
                          containment_available=Mock(return_value=True), last_status={})
            client = self.client(root, runner)
            live = client.post("/api/demo/rule", json={**request, "source": "live"}).json()
            job = runner.time_ifc_matrix.call_args.args[0][0]
            # The fixture's only structure element is rated, so the host mask selects everything and is not sent.
            self.assertEqual((sorted(job[4]), job[4]["predicate"], job[4]["containment"]),
                             (["containment", "includeFlags", "predicate"], "containment", "bInA"))
            self.assertEqual((len(live["rows"]), live["livePairsEqualRecorded"], live["steps"][0]["ms"],
                              live["steps"][0]["ambiguous"], live["steps"][0]["masksAppliedBy"]),
                             (1, True, 2.0, 0, "worker (query-time masks)"))

    def test_live_intersection_attributes_its_overlap_pairs(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            self.write_containment(directory)
            stats = {"containees": 9, "containers": 1, "containersSkipped": 0, "inside": 1, "ambiguous": 1,
                     "reruns": 0, "overflow": 0, "ms": 0.4}
            block = {"direction": "both", "overlapPairCount": 2, "setupMs": 0.0, "bInA": stats,
                     "aInB": {**stats, "containersSkipped": 3, "inside": 0, "ambiguous": 0},
                     "ambiguous": 1, "overflow": 0}
            result = {"pairs": [[0, 1], [0, 2], [0, 6]], "flags": [0, 8, 0], "ambiguousPairs": [[0, 4, 8]],
                      "containment": block, "queryExecutionMs": 4.0, "queryRunsMs": [4.0] * 5, "resultCount": 3}
            runner = Mock(time_ifc_matrix=Mock(return_value=([result], {"passes": 3})), memory=None,
                          ifc_directions=Mock(side_effect=lambda jobs: {jobs[0][0]: ([[0, 6]], [[0, 1], [0, 6]])}),
                          containment_available=Mock(return_value=True), last_status={"containmentGpuBytes": 61})
            client = self.client(root, runner)
            ask = {"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}, "source": "live"}
            body = client.post("/api/demo/query", json={**ask, "predicate": "intersection"}).json()
            self.assertEqual(body["pairs"], [[0, 1, 2], [0, 2, 8], [0, 6, 3]])
            self.assertTrue(body["livePairsEqualRecorded"])
            self.assertEqual(body["selection"]["containersSkipped"], {"a": 0, "b": 3})
            self.assertEqual((body["metrics"]["containment"]["direction"], body["metrics"]["containmentGpuBytes"]),
                             ("both", 61))
            job = runner.time_ifc_matrix.call_args.args[0][0]
            self.assertEqual((job[3], job[4]), (2, {"predicate": "intersection", "includeFlags": True}))
            # The containment data is not built yet: the warm-up runs whatever the idle time.
            self.assertEqual(runner.time_ifc_matrix.call_args.kwargs["warm_hold_s"], 0.0)
            # A containment query runs no direction runs; asked in the other order it tests the stored aInB.
            runner.ifc_directions.reset_mock()
            result.update(pairs=[[0, 2]], flags=[8], resultCount=1,
                          containment={**block, "direction": "bInA", "aInB": None})
            body = client.post("/api/demo/query", json={"a": ask["b"], "b": ask["a"], "source": "live",
                                                        "predicate": "containment", "containment": "aInB"}).json()
            self.assertEqual(runner.time_ifc_matrix.call_args.args[0][0][4],
                             {"predicate": "containment", "includeFlags": True, "containment": "bInA"})
            runner.ifc_directions.assert_not_called()
            self.assertEqual((body["pairs"], body["livePairsEqualRecorded"]), ([[2, 0, 4]], True))
            runner.containment_available.return_value = False
            response = client.post("/api/demo/query", json={**ask, "predicate": "intersection"})
            self.assertEqual((response.status_code, response.json()["code"]), (422, "not_available"))

    def test_live_query_masks_in_the_worker(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            recorded = [[0, 1], [0, 6]]

            def time_matrix(jobs, runs, **options):
                pairs = masked(recorded, jobs[0][4])
                return [{"pairs": pairs, "queryExecutionMs": 1.0, "queryRunsMs": [1.0] * runs,
                         "resultCount": len(pairs), "activeEdges": [12, 40], "program": "extended",
                         "selectedObjects": [1, 4], "sourceSelection": ["all", "list"]}], {"passes": 0}

            runner = Mock(time_ifc_matrix=Mock(side_effect=time_matrix), memory=None,
                          ifc_directions=Mock(side_effect=lambda jobs: {jobs[0][0]: ([[0, 6]], [[0, 6]])}),
                          last_directions={f"ifc-{BUNDLE}-structure-ventilation": {"rawHitsByDirection": [3, 9]}})
            client = self.client(root, runner)
            # Asked in the other order: the ventilation mask goes to the stored cell's B side.
            body = client.post("/api/demo/query", json={
                "a": {"discipline": "ventilation", "classes": ["IfcFlowFitting"]}, "b": {"discipline": "structure"},
                "source": "live"}).json()
            job = runner.time_ifc_matrix.call_args.args[0][0]
            self.assertEqual(sorted(job[4]), ["maskB"])
            self.assertEqual(runner.ifc_directions.call_args.args[0][0][4], job[4])
            self.assertEqual(body["pairs"], [[6, 0, 3]])
            self.assertTrue(body["livePairsEqualRecorded"])
            self.assertEqual(body["metrics"]["masksAppliedBy"], "worker (query-time masks)")
            self.assertEqual(body["query"]["plan"], [
                "Pierce: overlap join of the stored cell structure × ventilation with query-time masks"
                " (answered in the other order)"])
            # Active edges in the request's order; the metrics keep the stored cell's.
            self.assertEqual((body["selection"]["a"]["edges"], body["selection"]["b"]["edges"]), (40, 12))
            self.assertEqual(body["metrics"]["rawHitsByDirection"], [3, 9])
            self.assertEqual(body["metrics"]["sourceSelection"], ["all", "list"])

    def test_live_moved_query_and_sweep(self):
        from backend import demo_api

        demo_api._observed.clear()
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            seen = []

            def time_matrix(jobs, runs, **options):
                seen.append(jobs[0])
                return [{"pairs": [[0, 6]], "queryExecutionMs": 1.5, "queryRunsMs": [1.5] * runs, "resultCount": 1,
                         "sizedPairCount": jobs[0][3], "offset": jobs[0][4].get("offset")}], {"kind": "full"}

            def sweep_ifc(job, offsets, runs, **options):
                seen.append(job)
                # Counts 3 at the ends, 2 (the recorded pairs) at zero; the second run is the median one.
                points = lambda: [{"offset": o, "resultCount": 2 if o == [0.0, 0.0, 0.0] else 3, "queryMs": 1.0,
                                   "traceMs": 0.8, "hashAttempts": 1, "sizedPairCount": job[3], "hashTableBytes": 64,
                                   "program": "extended"} for o in offsets]
                run = lambda ms: {"sweepMs": ms, "estimationMs": 0.5, "estimateCached": False, "masksMs": 0.0,
                                  "estimatedPairCount": 2, "sizedPairCount": job[3], "predicate": "overlap",
                                  "directions": "both", "selectedObjects": [1, 9], "activeEdges": [5, 50],
                                  "sourceSelection": ["all", "all"], "points": points()}
                return [run(30.0), run(10.0), run(20.0)], {"kind": "short"}

            runner = Mock(time_ifc_matrix=Mock(side_effect=time_matrix), sweep_ifc=Mock(side_effect=sweep_ifc),
                          ifc_directions=Mock(side_effect=lambda jobs: {jobs[0][0]: ([[0, 6]], [])}), memory=None,
                          last_directions={})
            client = self.client(root, runner)
            # Moving ventilation (the stored B side) up by 0.3 m moves the stored A side down: the worker's offset.
            body = client.post("/api/demo/query", json={
                "a": {"discipline": "structure"}, "b": {"discipline": "ventilation"},
                "offset": {"side": "b", "vector": [0, 0, 0.3]}, "source": "live"}).json()
            self.assertEqual(seen[-1][4], {"offset": [-0.0, -0.0, -0.3]})
            self.assertEqual((seen[-1][3], body["metrics"]["sizing"]["source"]), (2, "recorded"))
            self.assertIsNone(body["livePairsEqualRecorded"])
            self.assertEqual(body["move"], {"side": "b", "vector": [0.0, 0.0, 0.3]})
            self.assertIn("TRANSLATE(b.geom, 0, 0, 0.3)", body["query"]["sql"])
            self.assertIn("B moved by ray offsets", body["query"]["plan"][0])
            # The sweep: ventilation from -1 to +1 m along z in 5 steps, the median run, offsets in request terms.
            sweep = client.post("/api/demo/sweep", json={
                "a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}, "moved": "b", "axis": "z",
                "from": -1, "to": 1, "steps": 5, "source": "live"}).json()
            job = seen[-1]
            self.assertEqual([o[2] for o in runner.sweep_ifc.call_args.args[1]], [1.0, 0.5, 0.0, -0.5, -1.0])
            self.assertEqual(sweep["offsets"], [-1.0, -0.5, 0.0, 0.5, 1.0])
            self.assertEqual((sweep["counts"], sweep["nativeMs"], sweep["runsMs"]), ([3, 3, 2, 3, 3], 20.0, [30.0, 10.0, 20.0]))
            self.assertTrue(sweep["zeroEqualsRecorded"])
            self.assertEqual((job[3], sweep["sizing"]["source"]), (2, "recorded"))
            self.assertIn("generate_series(-1, 1, 0.5)", sweep["query"]["sql"])
            self.assertIn("TRANSLATE(b.geom, 0, 0, t)", sweep["query"]["sql"])
            # A later move near those offsets is sized from the larger count seen there.
            client.post("/api/demo/query", json={
                "a": {"discipline": "ventilation"}, "b": {"discipline": "structure"},
                "offset": {"side": "a", "vector": [0, 0, 0.45]}, "source": "live"})
            self.assertEqual((seen[-1][3], seen[-1][4]), (3, {"offset": [-0.0, -0.0, -0.45]}))
            # The What-if baselines' recorded counts (E3) seed the sizing: ventilation moved down by 2 m.
            demo_api._observed.clear()
            directory = Path(root) / "runs" / BUNDLE
            (directory / "whatif-baselines.json").write_text(json.dumps({"presets": [
                {"a": "structure", "b": "ventilation", "moved": "b", "axis": "z", "offsets": [
                    {"offset": -2.0, "pairs": 7, "samePairs": True, "pierce": {"offsetApplied": [0, 0, 2.0]}},
                    {"offset": 2.0, "pairs": 9, "samePairs": False, "pierce": {"offsetApplied": [0, 0, -2.0]}}]}]}))
            body = client.post("/api/demo/query", json={
                "a": {"discipline": "structure"}, "b": {"discipline": "ventilation"},
                "offset": {"side": "b", "vector": [0, 0, -1.9]}, "source": "live"}).json()
            self.assertEqual((seen[-1][3], body["metrics"]["sizing"]["source"]), (7, "nearest-offset"))
            # A point whose pairs differed between the systems is not used (it would size for 9 here).
            client.post("/api/demo/query", json={
                "a": {"discipline": "structure"}, "b": {"discipline": "ventilation"},
                "offset": {"side": "b", "vector": [0, 0, 2.0]}, "source": "live"})
            self.assertEqual(seen[-1][3], 2)
            # Bad sweeps.
            for request in ({"from": 1, "to": -1, "steps": 5}, {"from": -9, "to": 1, "steps": 5},
                            {"from": -1, "to": 1, "steps": 0}, {"from": -1, "to": 1, "steps": 5000}):
                response = client.post("/api/demo/sweep", json={"a": {"discipline": "structure"},
                                                                "b": {"discipline": "ventilation"}, "moved": "b",
                                                                "axis": "z", "source": "live", **request})
                self.assertEqual(response.status_code, 422, request)

    def test_one_element_moves_with_an_untimed_query_and_its_own_sweep(self):
        from backend import demo_api

        demo_api._observed.clear()
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            client = self.client(root)
            one = {"discipline": "ventilation", "ids": [6]}
            # Replay at 0 m: the recorded pairs of that element, kept by the backend.
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"}, "b": one}).json()
            self.assertEqual((body["pairs"], body["metrics"]["masksAppliedBy"]),
                             ([[0, 6, 3]], "backend filter of the recorded pairs"))
            self.assertIn("b.id IN (6)", body["query"]["sql"])
            for ids in ([], [9], [-1]):
                response = client.post("/api/demo/query", json={"a": {"discipline": "structure"},
                                                                "b": {"discipline": "ventilation", "ids": ids}})
                self.assertEqual(response.status_code, 422, ids)
            # Replay has no sweep for one element.
            sweep = {"a": {"discipline": "structure"}, "b": one, "moved": "b", "axis": "z", "from": -1, "to": 1,
                     "steps": 41}
            self.assertEqual(client.post("/api/demo/sweep", json=sweep).json()["code"], "not_recorded")

            # Live: the untimed fast path runs one pass, no warm-up, no timed passes, no direction runs.
            def run_matrix(jobs):
                pairs = masked([[0, 1], [0, 6]], jobs[0][4])
                return [{"pairs": pairs, "queryExecutionMs": 40.0, "resultCount": len(pairs), "sizedPairCount": 2,
                         "phaseTimingsMs": {"trace": 30.0}}]

            def sweep_ifc(job, offsets, runs, **options):
                points = [{"offset": o, "resultCount": 1, "queryMs": 1.0, "traceMs": 0.8, "hashAttempts": 1}
                          for o in offsets]
                return [{"sweepMs": 5.0, "estimationMs": 0.5, "estimateCached": False, "masksMs": 0.1,
                         "estimatedPairCount": 1, "sizedPairCount": job[3], "selectedObjects": [1, 1],
                         "activeEdges": [5, 12], "sourceSelection": ["all", "list"], "points": points}] * runs, {}

            runner = Mock(run_ifc_matrix=Mock(side_effect=run_matrix), sweep_ifc=Mock(side_effect=sweep_ifc),
                          time_ifc_matrix=Mock(), ifc_directions=Mock(), memory=None, last_directions={})
            client = self.client(root, runner)
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"}, "b": one, "timed": False,
                                                        "offset": {"side": "b", "vector": [0, 0, 0.1]},
                                                        "source": "live"}).json()
            job = runner.run_ifc_matrix.call_args.args[0][0]
            self.assertEqual(job[4], {"maskB": demo_api.demo_query.mask_text(np.arange(9) == 6),
                                      "offset": [-0.0, -0.0, -0.1]})
            runner.time_ifc_matrix.assert_not_called()
            runner.ifc_directions.assert_not_called()
            self.assertEqual(body["pairs"], [[0, 6, 0]])
            self.assertEqual(body["counts"]["fromAOnly"], None)
            metrics = body["metrics"]
            self.assertEqual((metrics["timed"], metrics["queryMs"], metrics["runsMs"], metrics["phasesMs"],
                              metrics["warmup"]), (False, None, None, None, None))
            self.assertNotIn("directionRuns", metrics)
            # Unmoved and untimed, the pairs still match the recording.
            body = client.post("/api/demo/query", json={"a": {"discipline": "structure"}, "b": one, "timed": False,
                                                        "source": "live"}).json()
            self.assertTrue(body["livePairsEqualRecorded"])
            # The element's sweep: the mask travels with the job.
            body = client.post("/api/demo/sweep", json={**sweep, "steps": 5, "source": "live"}).json()
            self.assertEqual(runner.sweep_ifc.call_args.args[0][4], {"maskB": job[4]["maskB"]})
            self.assertEqual((body["counts"], body["masksAppliedBy"]), ([1] * 5, "worker (query-time masks)"))
            self.assertIn("b.id IN (6)", body["query"]["sql"])

    def test_pair_hits_in_request_order_and_scene_frame(self):
        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            calls = []

            def pair_hits(job, object_a, object_b, offset, limit):
                calls.append((job[0], object_a, object_b, offset, limit))
                # Worker frame: structure (stored A) moved by the offset. One structure edge along x hits a
                # ventilation triangle 1 m from its start; one ventilation edge hits a structure triangle.
                return {"raysA": [[4, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0]], "raysB": [[9, 1.0, 1.0, 1.0, 1.0, 1.0, 3.0]],
                        "hits": [[0, 4, 7, 1.0, 0, 0, 0, 1, 0, 0, 0, 1, 0], [1, 9, 2, 0.5, 0, 0, 0, 0, 1, 0, 1, 0, 0]],
                        "hitCount": 2, "truncated": False, "limit": 10000, "found": True,
                        "result": {"queryExecutionMs": 1.2, "rawHitCount": 2, "activeEdges": [1, 1],
                                   "program": "extended"}}

            runner = Mock(pair_hits=Mock(side_effect=pair_hits))
            client = self.client(root, runner)
            # Asked as ventilation 6 x structure 0, with ventilation (the stored B side) moved up 0.5 m.
            body = client.post("/api/demo/pair-hits", json={
                "a": {"discipline": "ventilation", "id": 6}, "b": {"discipline": "structure", "id": 0},
                "offset": {"side": "a", "vector": [0, 0, 0.5]}, "source": "live"}).json()
            self.assertEqual(calls, [(f"ifc-{BUNDLE}-structure-ventilation", 0, 6, [-0.0, -0.0, -0.5], None)])
            self.assertTrue(body["found"])
            # Shifted into the scene frame (structure fixed, ventilation up 0.5 m), sides in request order.
            self.assertEqual(body["rays"]["a"], [[9, 1.0, 1.0, 1.5, 1.0, 1.0, 3.5]])
            self.assertEqual(body["rays"]["b"], [[4, 0.0, 0.0, 0.5, 2.0, 0.0, 0.5]])
            first, second = body["hits"]
            self.assertEqual((first["from"], first["point"], first["vertices"][1]), ("b", [1.0, 0.0, 0.5], [1, 0, 0.5]))
            self.assertEqual((second["from"], second["point"]), ("a", [1.0, 1.0, 2.0]))
            self.assertEqual(body["counts"], {"fromA": 1, "fromB": 1})
            self.assertIn("not a timed join", body["metrics"]["diagnostic"])
            for request, code in (({"a": {"discipline": "ventilation", "id": 99}, "b": {"discipline": "structure", "id": 0},
                                    "source": "live"}, None),
                                  ({"a": {"discipline": "ventilation", "id": 1}, "b": {"discipline": "structure", "id": 0}},
                                   "not_recorded")):
                response = client.post("/api/demo/pair-hits", json=request)
                self.assertEqual((response.status_code, response.json()["code"]), (422, code))

    def test_recorded_pair_hits_are_replayed_in_request_order(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            found = {"raysA": [[4, 0.0, 0.0, 0.0, 2.0, 0.0, 0.0]], "raysB": [[9, 1.0, 1.0, 1.0, 1.0, 1.0, 3.0]],
                     "hits": [[1, 9, 2, 0.5, 0, 0, 0, 0, 1, 0, 1, 0, 0]], "hitCount": 1, "truncated": False,
                     "limit": 10000, "found": True, "result": {"queryExecutionMs": 1.2}}
            client = self.client(root, Mock(pair_hits=Mock(return_value=found)))
            request = {"a": {"discipline": "ventilation", "id": 1}, "b": {"discipline": "structure", "id": 0}}
            # Nothing recorded yet; a live run without record=true writes nothing.
            self.assertEqual(client.post("/api/demo/pair-hits", json=request).json()["code"], "not_recorded")
            live = client.post("/api/demo/pair-hits", json={**request, "source": "live"}).json()
            self.assertFalse((directory / "pair-hits").exists())
            client.post("/api/demo/pair-hits", json={**request, "source": "live", "record": True})
            self.assertTrue((directory / "pair-hits" / "structure-0-ventilation-1.json").is_file())
            replayed = client.post("/api/demo/pair-hits", json=request).json()
            self.assertEqual((replayed["source"], replayed["metrics"]["source"]), ("replay", "replay"))
            self.assertTrue(replayed["recordedAt"])
            for key in ("a", "b", "rays", "hits", "counts", "found", "hitCount"):
                self.assertEqual(replayed[key], live[key], key)
            # Asked in the stored order: the same recording, sides swapped back.
            stored = client.post("/api/demo/pair-hits", json={"a": request["b"], "b": request["a"]}).json()
            self.assertEqual((stored["rays"]["a"], stored["counts"]), (live["rays"]["b"], {"fromA": 0, "fromB": 1}))
            self.assertEqual((live["hits"][0]["from"], stored["hits"][0]["from"]), ("a", "b"))
            # A move is never replayed.
            moved = client.post("/api/demo/pair-hits", json={**request, "offset": {"side": "a", "vector": [0, 0, 1]}})
            self.assertEqual(moved.json()["code"], "not_recorded")

    def test_passage_hits_trace_the_service_against_each_face(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            calls = []

            def pair_hits(job, object_a, object_b, offset, limit):
                calls.append((job[0], object_a, object_b))
                # The pipe's one edge crosses each face (skin 0 at z 0, skin 1 at z 1) halfway along.
                z = float(object_a)
                return {"raysA": [[3, 0.0, 0.0, z, 1.0, 0.0, z]], "raysB": [[5, 0.5, 0.0, z - 0.5, 0.5, 0.0, z + 0.5]],
                        "hits": [[1, 5, 2, 0.5, 0, 0, 0, 1, 0, 0, 0, 1, 0]], "hitCount": 1, "truncated": False,
                        "limit": 10000, "found": True, "result": {}}

            client = self.client(root, Mock(pair_hits=Mock(side_effect=pair_hits)))
            request = {"service": {"discipline": "plumbing", "id": 1}, "host": {"discipline": "structure", "id": 0}}
            self.assertEqual(client.post("/api/demo/passage-hits", json=request).json()["code"], "not_recorded")
            live = client.post("/api/demo/passage-hits", json={**request, "source": "live", "record": True}).json()
            self.assertEqual(calls, [(f"fire-{BUNDLE}-skins-plumbing", 0, 1), (f"fire-{BUNDLE}-skins-plumbing", 1, 1)])
            self.assertEqual([(face["face"], face["side"]) for face in live["faces"]], [(0, "+n"), (1, "-n")])
            first = live["faces"][0]
            self.assertEqual((first["rays"]["face"], first["rays"]["service"]),
                             ([[3, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0]], [[5, 0.5, 0.0, -0.5, 0.5, 0.0, 0.5]]))
            self.assertEqual(first["hits"], [{"from": "service", "edge": 5, "point": [0.5, 0.0, 0.0]}])
            self.assertEqual(first["counts"], {"fromFace": 0, "fromService": 1})
            self.assertIn("not a timed join", live["metrics"]["diagnostic"])
            self.assertTrue((directory / "passage-hits" / "plumbing-1-structure-0.json").is_file())
            replayed = client.post("/api/demo/passage-hits", json=request).json()
            self.assertEqual((replayed["source"], replayed["faces"]), ("replay", live["faces"]))
            self.assertTrue(replayed["recordedAt"])
            # An element without faces, and a service that is no service.
            for body, code in (({**request, "host": {"discipline": "architecture", "id": 1}}, "no_faces"),
                               ({**request, "service": {"discipline": "structure", "id": 0}}, None)):
                response = client.post("/api/demo/passage-hits", json=body)
                self.assertEqual((response.status_code, response.json()["code"]), (422, code))

    def test_touch_candidates_against_one_element(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            client = self.client(root)
            missing = client.get("/api/demo/touch/structure/0/ventilation")
            self.assertEqual((missing.status_code, missing.json()["code"]), (404, "not_recorded"))
            (directory / "baselines").mkdir()
            (directory / "baselines.json").write_text(json.dumps({"measuredAt": "2026-12-11T16:19:26+00:00"}))
            (directory / "baselines" / "structure-ventilation.json").write_text(json.dumps({
                "a": "structure", "b": "ventilation", "treeSide": "structure",
                "candidates": [[0, 1, 1, 38], [0, 6, 0, 12], [1, 2, 0, 4]]}))
            body = client.get("/api/demo/touch/structure/0/ventilation").json()
            self.assertEqual((body["candidates"], body["counts"], body["treeSide"], body["measuredAt"]),
                             ([[1, 1, 38], [6, 0, 12]], {"candidates": 2, "cross": 1}, "structure",
                              "2026-12-11T16:19:26+00:00"))
            self.assertEqual(client.get("/api/demo/touch/structure/0/plumbing").status_code, 422)

    def test_replayed_sweeps_come_from_recordings_only(self):
        with tempfile.TemporaryDirectory() as root:
            directory = write_bundle(root)
            client = self.client(root)
            request = {"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}, "moved": "b",
                       "axis": "z", "from": -1, "to": 1, "steps": 41}
            missing = client.post("/api/demo/sweep", json=request)
            self.assertEqual((missing.status_code, missing.json()["code"]), (422, "not_recorded"))
            (directory / "sweeps").mkdir()
            recording = {"offsets": [-1.0, 1.0], "counts": [0, 0], "nativeMs": 99.0, "recordedAt": "2026-12-11",
                         "warmup": {"kind": "full"}, "source": "live",
                         "request": {**request, "bundleId": BUNDLE}}
            (directory / "sweeps" / "structure-ventilation-b-z.json").write_text(json.dumps(recording))
            body = client.post("/api/demo/sweep", json=request).json()
            self.assertEqual((body["source"], body["nativeMs"], body["recordedAt"]), ("replay", 99.0, "2026-12-11"))
            self.assertNotIn("warmup", body)
            # Asked in the other order: the same recording, labelled for this request.
            other = client.post("/api/demo/sweep", json={**request, "a": request["b"], "b": request["a"],
                                                         "moved": "a"}).json()
            self.assertEqual((other["nativeMs"], other["moved"], other["cell"]["swapped"]), (99.0, "a", True))
            self.assertIn("TRANSLATE(a.geom, 0, 0, t)", other["query"]["sql"])
            # Another range, or masks, was not recorded.
            masked = {**request, "b": {"discipline": "ventilation", "classes": ["IfcFlowFitting"]}}
            for other in ({**request, "steps": 21}, masked, {**request, "moved": "a"}):
                self.assertEqual(client.post("/api/demo/sweep", json=other).json()["code"], "not_recorded", other)

    def test_prepare_warms_every_cell_and_state_follows_residency(self):
        import time

        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            runner = Mock(resident={}, unload_ifc_except=Mock(return_value=[]),
                          containment_available=Mock(return_value=True))

            def warm(jobs, runs):
                runner.resident = {job[0]: {} for job in jobs}
                return [], {"passes": 3}

            runner.time_ifc_matrix = Mock(side_effect=warm)
            client = self.client(root, runner)
            from backend import demo_api
            demo_api.demo_warm.reset()
            self.assertEqual(client.get("/api/demo/state").json()["state"], "cold")
            client.post("/api/demo/prepare")
            for _ in range(100):
                if client.get("/api/demo/state").json()["state"] == "ready":
                    break
                time.sleep(0.01)
            self.assertEqual(client.get("/api/demo/state").json()["state"], "ready")
            # One bundle cell, the six fire cells, the masked warm-up job and an intersection query per bundle cell
            # (it builds the containment data), after unloading other bundles.
            warmed = runner.time_ifc_matrix.call_args.args[0]
            self.assertEqual(len(warmed), 9)
            self.assertEqual((warmed[-2][0].split("-", 2)[2], sorted(warmed[-2][4])), ("skins-ventilation", ["maskA", "maskB"]))
            self.assertEqual((warmed[-1][0], warmed[-1][4]), (warmed[0][0], {"predicate": "intersection"}))
            runner.unload_ifc_except.assert_called_once_with(BUNDLE)
            runner.resident = {}
            self.assertEqual(client.get("/api/demo/state").json()["state"], "cold")
            with patch.dict(os.environ, {"PIERCE_DEMO_SOURCE": "replay"}):
                self.assertEqual(client.post("/api/demo/prepare").json()["state"], "replay")

    def test_busy_and_forced_replay(self):
        from backend.runner import DemoError

        with tempfile.TemporaryDirectory() as root:
            write_bundle(root)
            runner = Mock(time_ifc_matrix=Mock(side_effect=DemoError("Pierce is busy.", 409)))
            client = self.client(root, runner)
            request = {"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"}, "source": "live"}
            busy = client.post("/api/demo/query", json=request)
            self.assertEqual((busy.status_code, busy.json()["code"]), (409, "busy"))
            with patch.dict(os.environ, {"PIERCE_DEMO_SOURCE": "replay"}):
                body = client.post("/api/demo/query", json=request).json()
                self.assertEqual(body["source"], "replay")
                self.assertEqual(client.get("/api/demo/building").json()["forcedSource"], "replay")
            self.assertEqual(runner.time_ifc_matrix.call_count, 1)


if __name__ == "__main__":
    unittest.main()
