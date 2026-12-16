import os
import tempfile
import unittest
from unittest.mock import patch

from backend import demo_recordings as recordings
from backend.demo_api import QueryRequest, RuleRequest


def moved(value, source="live"):
    return QueryRequest.model_validate({"a": {"discipline": "structure"}, "b": {"discipline": "ventilation"},
                                        "timed": False, "source": source,
                                        "offset": {"side": "b", "vector": [0, 0, value]}})


class RecordingsTest(unittest.TestCase):
    def test_same_request_matches_across_source_and_float_noise(self):
        self.assertEqual(recordings.key(moved(0.15)), recordings.key(moved(0.15000000000000002, source="replay")))
        self.assertNotEqual(recordings.key(moved(0.15)), recordings.key(moved(0.2)))

    def test_defaults_are_part_of_the_request(self):
        explicit = RuleRequest.model_validate({"rule": "openings-use", "minRating": 60})
        implicit = RuleRequest.model_validate({"rule": "openings-use"})
        self.assertEqual(recordings.key(explicit), recordings.key(implicit))
        self.assertNotEqual(recordings.key(implicit), recordings.key(RuleRequest.model_validate(
            {"rule": "openings-use", "minRating": 20})))

    def test_saves_live_answers_only_while_recording(self):
        with tempfile.TemporaryDirectory() as directory:
            answer = {"source": "live", "pairs": [[1, 2]], "metrics": {"source": "live", "queryMs": None}}
            with patch.dict(os.environ, {recordings.RECORD_ENV: ""}):
                self.assertIsNone(recordings.save(directory, "query", moved(0.5), answer))
            self.assertIsNone(recordings.load(directory, "query", moved(0.5)))
            with patch.dict(os.environ, {recordings.RECORD_ENV: "1"}):
                self.assertIsNone(recordings.save(directory, "query", moved(0.5), {**answer, "source": "replay"}))
                self.assertIsNotNone(recordings.save(directory, "query", moved(0.5), answer))
            replayed = recordings.load(directory, "query", moved(0.5, source="replay"))
            self.assertEqual(replayed["pairs"], [[1, 2]])
            self.assertEqual((replayed["source"], replayed["metrics"]["source"]), ("replay", "replay"))
            self.assertTrue(replayed["recordedLive"])
            self.assertIsNotNone(replayed["recordedAt"])
            self.assertIsNone(recordings.load(directory, "query", moved(0.6)))


if __name__ == "__main__":
    unittest.main()
