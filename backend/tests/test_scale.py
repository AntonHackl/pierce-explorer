import typing
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import scale_experiment
from backend.main import ScaleExperimentRequest, app
from backend.scale_wsl import face_ms, face_pairs, tdbase_ms, tdbase_pairs


class ScaleCatalogTests(unittest.TestCase):
    def test_api_accepts_exactly_the_catalog_points(self):
        allowed = set(typing.get_args(ScaleExperimentRequest.model_fields["pointId"].annotation))
        self.assertEqual(allowed, set(scale_experiment.BY_ID))

    def test_unknown_point_and_extra_fields_are_rejected(self):
        client = TestClient(app)
        self.assertEqual(client.post('/api/experiments/scale', json={'pointId': 'cubes-1m'}).status_code, 422)
        self.assertEqual(client.post('/api/experiments/scale',
                                     json={'pointId': 'cubes-10k', 'path': 'x'}).status_code, 422)


class ScaleParsingTests(unittest.TestCase):
    def test_face_and_touch_query_time(self):
        self.assertEqual(face_ms("Total Time: 3.5s\nQuery Time: 1397025 us (1397.03 ms)\n"), 1397.025)

    def test_tdbase_query_time_is_index_compute_evaluate(self):
        report = "total:\t102.952 ms(100%)\nindex:\t18.611 ms(18%)\ncompute:\t83.262 ms(80%)\nevaluate:\t0.043 ms(0%)\n"
        self.assertAlmostEqual(tdbase_ms(report), 18.611 + 83.262 + 0.043)

    def test_pair_counts(self):
        self.assertEqual(face_pairs("Query Time: 1 us (0.001 ms)\nTotal Overlaps: 255822\n"), 255822)
        self.assertEqual(tdbase_pairs("#objects:\t100000\n results:256459(\t2.565)\n"), 256459)


class ScaleLiveTests(unittest.TestCase):
    def test_slow_recorded_systems_are_not_rerun(self):
        recorded = {"touch": {"status": "measured", "medianMs": 110_000.0, "runsMs": [110_000.0]}}
        pierce = ({"status": "measured", "medianMs": 24.0, "runsMs": [24.0]}, 1029162)
        calls = []

        def fake_wsl(*args, **kwargs):
            calls.append(args[1])
            return {"status": "measured", "medianMs": 1400.0, "runsMs": [1400.0]}

        with patch.object(scale_experiment, "run_pierce", return_value=pierce), \
             patch.object(scale_experiment, "wsl", side_effect=fake_wsl):
            result = scale_experiment.run_point("cubes-200k", recorded)
        self.assertEqual(calls, ["face", "tdbase"])
        self.assertEqual(result["systems"]["touch"]["source"], "recorded")
        self.assertEqual(result["systems"]["face"]["source"], "live")
        self.assertEqual(result["pairs"], 1029162)

    def test_spheres_without_tdbase_tiles_report_not_prepared(self):
        pierce = ({"status": "measured", "medianMs": 15.8, "runsMs": [15.8]}, 100)
        with patch.object(scale_experiment, "run_pierce", return_value=pierce), \
             patch.object(scale_experiment, "wsl", return_value={"status": "measured", "medianMs": 1.0, "runsMs": [1.0]}):
            result = scale_experiment.run_point("spheres-4")
        self.assertEqual(result["systems"]["tdbase"], {"status": "not-prepared", "source": "live"})


if __name__ == "__main__":
    unittest.main()
