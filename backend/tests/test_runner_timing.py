"""PierceRunner.time_ifc_matrix: which pass it reports, and which warm-up it runs."""
import time
import unittest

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

    def test_logs_leave_out_the_pairs(self):
        logged = PierceRunner._loggable({"ok": True, "data": {"resultPairs": [[0, 1]] * 3, "pairs": []}})
        self.assertEqual(logged["data"]["resultPairs"], "3 pairs (not logged)")


if __name__ == "__main__":
    unittest.main()
