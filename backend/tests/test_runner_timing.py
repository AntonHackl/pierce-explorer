"""PierceRunner.time_ifc_matrix: which pass it reports, and which warm-up it runs."""
import time
import unittest
from pathlib import Path

from backend.runner import PierceRunner


def runner_with(times):
    runner = PierceRunner()
    calls = iter(times)
    runner.health = lambda: {}
    runner._start = lambda: None
    runner.warmed = []

    def warm(jobs, min_s=None):
        runner.warmed.append((len(jobs), min_s))
        return {"passes": 3, "ms": 600.0, "settled": True}

    runner._warm_ifc = warm

    def cell(key, paths, counts, expected=None):
        ms = next(calls)
        return {"queryExecutionMs": ms, "phaseTimingsMs": {"trace": ms - 1}, "pairs": []}

    runner._run_ifc_cell = cell
    return runner


class TimingTests(unittest.TestCase):
    JOB = ("ifc-x-a-b", ("a.pre", "b.pre"), (1, 1), None)

    def test_median_pass_phases_add_up_to_the_median(self):
        [result], _ = runner_with([9.0, 3.0, 5.0, 4.0, 7.0]).time_ifc_matrix([self.JOB], runs=5, phases="median")
        self.assertEqual((result["queryExecutionMs"], result["phaseTimingsMs"]["trace"]), (5.0, 4.0))
        [last], _ = runner_with([9.0, 3.0, 5.0, 4.0, 7.0]).time_ifc_matrix([self.JOB], runs=5)
        self.assertEqual((last["queryExecutionMs"], last["phaseTimingsMs"]["trace"]), (5.0, 6.0))

    def test_idle_time_picks_the_warm_up(self):
        runner = runner_with([1.0] * 20)
        other = ("ifc-x-c-d", ("c.pre", "d.pre"), (1, 1), None)
        policy = {"warm_hold_s": 0.25, "short_warmup_s": 3.0}

        def kind(idle_s, **options):
            runner.last_gpu_end = None if idle_s is None else time.perf_counter() - idle_s
            _, warmup = runner.time_ifc_matrix([self.JOB], runs=1, warmup_jobs=[self.JOB, other], **options)
            return warmup["kind"], runner.warmed[-1] if warmup["kind"] != "none" else None

        self.assertEqual(kind(None, **policy), ("full", (2, None)))  # never ran before
        self.assertEqual(kind(0.1, **policy), ("full", (2, None)))  # not resident
        runner.resident = {self.JOB[0]: {}}
        self.assertEqual(kind(0.1, **policy), ("none", None))
        self.assertEqual(kind(1.0, **policy), ("short", (1, 0.0)))  # the request's own joins, no minimum time
        self.assertEqual(kind(10.0, **policy), ("full", (2, None)))
        self.assertEqual(kind(0.1), ("full", (2, None)))  # no policy asked for

    def test_pairs_are_validated_and_sorted(self):
        self.assertEqual(PierceRunner._valid_pairs([[1, 0], [0, 2]], 2, (2, 3)), [[0, 2], [1, 0]])
        self.assertEqual(PierceRunner._valid_pairs([], 0, (2, 3)), [])
        for bad in ([[2, 0]], [[0, 3]], [[-1, 0]], [[0]], [[0, 1.5]], [[0, 1, 2]]):
            self.assertIsNone(PierceRunner._valid_pairs(bad, 1, (2, 3)), bad)
        self.assertIsNone(PierceRunner._valid_pairs([[0, 1]], 2, (2, 3)))

    def test_jobs_with_options_speak_protocol_4(self):
        runner = PierceRunner()
        runner.health = lambda: {}
        runner._start = lambda: None
        runner.last_status = {"datasetReads": 0, "datasetUploads": 0, "indexBuilds": 0, "runtimeInitializationUs": 0,
                              "datasetGpuBytes": 0}
        sent = []

        def exchange(command, version=3, **arguments):
            sent.append((command, version, arguments))
            direction = arguments.get("directions")
            hits = {"aToB": [5, 0], "bToA": [0, 7]}.get(direction)
            runner.resident = {"k": {"pairHandle": "h", "datasetLoadMs": 0.0, "lastResult": {
                "resultCount": 1, "rawHitsByDirection": hits, "traceDirectionsMs": [0.5, 0.0] if direction else None}}}
            return {"resultPairs": [[0, 1]]}

        runner._exchange = exchange
        runner.resident = {"k": {"pairHandle": "h", "datasetLoadMs": 0.0, "lastResult": None}}
        paths = (Path("a.pre"), Path("b.pre"))
        runner._run_ifc_cell("k", paths, (1, 2), 4)
        runner._run_ifc_cell("k", paths, (1, 2), 4, {"maskB": "AQ=="})
        self.assertEqual([(version, arguments.get("maskB")) for _, version, arguments in sent], [(3, None), (4, "AQ==")])
        self.assertEqual(sent[1][2]["expectedPairCount"], 4)
        sent.clear()
        runner.ifc_directions([("k", paths, (1, 2), 4, {"maskA": "AQ=="})])
        self.assertEqual([(version, arguments["directions"], arguments["maskA"]) for _, version, arguments in sent],
                         [(4, "aToB", "AQ=="), (4, "bToA", "AQ==")])
        self.assertEqual(runner.last_directions["k"]["rawHitsByDirection"], [5, 7])

    def test_protocol_4_fields_are_validated(self):
        fields = {"predicate": "overlap", "directions": "both", "program": "extended", "selectedObjects": [3, 9],
                  "sourceSelection": ["list", "mask"], "activeEdges": [120, 4000], "rawHitsByDirection": None}
        self.assertEqual(PierceRunner._v4_result(fields), {**fields, "offset": None})
        self.assertEqual(PierceRunner._v4_result({**fields, "offset": [0, 0.5, -1]})["offset"], [0.0, 0.5, -1.0])
        self.assertEqual(PierceRunner._v4_result({"resultCount": 1}), {})  # a version-3 reply
        for key, bad in (("activeEdges", [1]), ("activeEdges", [1, -1]), ("sourceSelection", ["all", 3]),
                         ("program", None), ("selectedObjects", None)):
            with self.assertRaises(ValueError, msg=key):
                PierceRunner._v4_result({**fields, key: bad})

    def test_sweeps_speak_protocol_4_and_are_validated(self):
        point = {"offset": [0.0, 0.0, 0.5], "resultCount": 3, "queryUs": 1500, "traceUs": 1200, "hashAttempts": 1,
                 "sizedPairCount": 4, "hashTableBytes": 64, "program": "extended"}
        sweep = {"sweepUs": 9000, "estimationUs": 700, "estimateCached": False, "masksUs": 0, "estimatedPairCount": 2,
                 "sizedPairCount": 4, "predicate": "overlap", "directions": "both", "selectedObjects": [1, 2],
                 "activeEdges": [10, 20], "sourceSelection": ["all", "all"], "points": [point]}
        runner = PierceRunner()
        runner.health = lambda: {}
        runner._start = lambda: None
        runner._warm_up = lambda jobs, warmup_jobs, hold, short: {"kind": "none"}
        runner.resident = {"k": {"pairHandle": "h"}}
        sent = []
        runner._exchange = lambda command, version=3, **arguments: sent.append((command, version, arguments)) or {
            "sweep": sweep}
        sweeps, warmup = runner.sweep_ifc(("k", (), (1, 2), 4, {"maskA": "AQ=="}), [[0.0, 0.0, 0.5]], runs=2)
        self.assertEqual([(command, version) for command, version, _ in sent], [("sweep", 4), ("sweep", 4)])
        self.assertEqual((sent[0][2]["maskA"], sent[0][2]["expectedPairCount"], sent[0][2]["offsets"]),
                         ("AQ==", 4, [[0.0, 0.0, 0.5]]))
        self.assertEqual((len(sweeps), sweeps[0]["sweepMs"], sweeps[0]["points"][0]["queryMs"]), (2, 9.0, 1.5))
        self.assertIsNotNone(runner.last_gpu_end)
        from backend.runner import DemoError
        for broken in ({**sweep, "points": []}, {**sweep, "estimateCached": 1},
                       {**sweep, "points": [{**point, "offset": [0, 0]}]}, {**sweep, "activeEdges": None}):
            with self.assertRaises(DemoError):
                PierceRunner._sweep_result(broken, 1)

    def test_pair_hits_ask_for_one_pair(self):
        from backend.runner import DemoError

        runner = PierceRunner()
        runner.health = lambda: {}
        runner._start = lambda: None
        runner.resident = {"k": {"pairHandle": "h", "lastResult": {"resultCount": 1}}}
        hits = {"objectA": 2, "objectB": 5, "limit": 10000, "hitCount": 1, "truncated": False,
                "raysA": [[0, 0, 0, 0, 1, 0, 0]], "raysB": [],
                "hits": [[0, 0, 3, 0.5, 0, 0, 0, 1, 0, 0, 0, 1, 0]]}
        sent = []
        runner._exchange = lambda command, version=3, **arguments: sent.append((command, version, arguments)) or {
            "pairHits": hits, "resultPairs": [[2, 5]]}
        found = runner.pair_hits(("k", (), (3, 6), 99, {"maskA": "AQ=="}), 2, 5, offset=[0, 0, 1.0])
        command, version, arguments = sent[0]
        self.assertEqual((command, version, arguments["collectPairHits"], arguments["expectedPairCount"],
                          arguments["offset"]), ("query", 4, {"objectA": 2, "objectB": 5}, 1, [0, 0, 1.0]))
        self.assertNotIn("maskA", arguments)  # masks never go with pair hits
        self.assertTrue(found["found"])
        with self.assertRaises(DemoError):
            runner.pair_hits(("k", (), (3, 6), 99), 3, 5)  # no object 3 in A
        for broken in ({**hits, "hits": [[2, 0, 3, 0.5] + [0] * 9]}, {**hits, "raysA": [[0, 1]]},
                       {**hits, "objectB": 4}, {**hits, "truncated": None}):
            with self.assertRaises(DemoError):
                PierceRunner._pair_hits_result(broken, 2, 5)

    def test_a_missing_worker_names_its_path_and_the_build(self):
        import tempfile

        from backend.runner import DemoError

        with tempfile.TemporaryDirectory() as root:
            runner = PierceRunner(Path(root))
            with self.assertRaises(DemoError) as missing:
                runner._start()
            self.assertEqual(missing.exception.status_code, 503)
            self.assertIn(str(runner.executable), str(missing.exception))
            self.assertIn("build_windows.ps1", str(missing.exception))
            runner.executable.parent.mkdir(parents=True)
            runner.executable.touch()
            with self.assertRaises(DemoError) as no_ptx:
                runner._start()
            self.assertIn("mesh_overlap_edges.ptx", str(no_ptx.exception))

    def test_logs_leave_out_the_pairs(self):
        logged = PierceRunner._loggable({"ok": True, "data": {"resultPairs": [[0, 1]] * 3, "pairs": []}})
        self.assertEqual(logged["data"]["resultPairs"], "3 pairs (not logged)")


if __name__ == "__main__":
    unittest.main()
