"""Rule plans of the demo's "Ask the building" tab on a small synthetic building."""
import unittest

from backend import demo_rules as rules

try:
    import numpy as np
except ImportError:
    np = None


def skin(index, discipline, host, side, rating, group):
    return {"id": index, "host": {"discipline": discipline, "id": host}, "side": side, "rating": rating,
            "group": group}


FIRE = {
    "fireDampers": [7],
    "datasets": {
        "skins": {"elements": [skin(0, "structure", 0, "+n", 120, "slab"), skin(1, "structure", 0, "-n", 120, "slab"),
                               skin(2, "architecture", 5, "+n", 30, "wall"),
                               skin(3, "architecture", 5, "-n", 30, "wall")]},
        "openings": {"elements": [
            {"id": 0, "host": {"discipline": "structure", "id": 0}, "hostRating": 120, "hostClass": "IfcSlab"},
            {"id": 1, "host": {"discipline": "structure", "id": 0}, "hostRating": 120, "hostClass": "IfcSlab"}]},
    },
}


def joins():
    pairs = lambda rows: np.asarray(rows, dtype=np.int64).reshape(-1, 2)
    return {
        # Pipes 1 and 2 cross both skins of slab 0; pipe 3 only its top.
        ("skins", "plumbing"): pairs([[0, 1], [1, 1], [0, 2], [1, 2], [0, 3]]),
        # Damper 7 and duct 8 cross both skins of the 30-minute wall 5.
        ("skins", "ventilation"): pairs([[2, 7], [3, 7], [2, 8], [3, 8]]),
        ("skins", "electrical"): pairs([]),
        # Pipe 2 also crosses opening 0 of slab 0; opening 1 is crossed by nothing.
        ("openings", "plumbing"): pairs([[0, 2]]),
        ("openings", "ventilation"): pairs([]),
        ("openings", "electrical"): pairs([]),
    }


def keys(rows):
    return {(r["service"]["discipline"], r["service"]["id"], r["host"]["discipline"], r["host"]["id"]) for r in rows}


@unittest.skipIf(np is None, "Install numpy for the rule tests")
class RuleTests(unittest.TestCase):
    def test_r1_keeps_services_through_both_skins_without_an_opening(self):
        result = rules.r1(FIRE, joins())
        self.assertEqual(keys(result["rows"]), {("plumbing", 1, "structure", 0), ("ventilation", 8, "architecture", 5)})
        self.assertEqual([s["kind"] for s in result["steps"]], ["pierce", "backend", "pierce", "backend"])
        self.assertEqual(result["steps"][0]["masks"], {"skins": 4})
        self.assertEqual(result["steps"][0]["fireDampersExcluded"], 1)  # elements, masked out before the join
        self.assertEqual(result["steps"][1]["pairs"], 3)
        self.assertEqual(result["steps"][3]["dropped"], 1)
        self.assertIn("NOT EXISTS", result["query"]["sql"])

    def test_r1_rating_and_group_masks(self):
        self.assertEqual(keys(rules.r1(FIRE, joins(), min_rating=60)["rows"]), {("plumbing", 1, "structure", 0)})
        self.assertEqual(keys(rules.r1(FIRE, joins(), groups={"wall"})["rows"]), {("ventilation", 8, "architecture", 5)})
        with_dampers = rules.r1(FIRE, joins(), exclude_dampers=False)
        self.assertIn(("ventilation", 7, "architecture", 5), keys(with_dampers["rows"]))

    def test_join_masks_are_what_the_rules_keep(self):
        counts = {"ventilation": 9, "plumbing": 4, "electrical": 1}
        masks = rules.join_masks(FIRE, "through-rated-no-opening", service_counts=counts, min_rating=60)
        self.assertEqual(sorted(masks), sorted(joins()))
        skins, ventilation = masks[("skins", "ventilation")]
        self.assertEqual((skins.tolist(), ventilation.tolist()), ([True, True, False, False], [True] * 7 + [False, True]))
        self.assertIsNone(masks[("skins", "plumbing")][1])
        # Filtering every join by its masks first changes nothing in the rows.
        kept = {key: rules.keep(pairs, masks[key]) for key, pairs in joins().items()}
        self.assertEqual(rules.r1(FIRE, kept, min_rating=60), rules.r1(FIRE, joins(), min_rating=60))
        self.assertEqual(kept[("skins", "ventilation")].tolist(), [])
        r3 = rules.join_masks(FIRE, "openings-use", service_counts=counts, services=("plumbing",))
        self.assertEqual(sorted(r3), [("openings", "plumbing")])

    def test_r3_reports_used_and_unused_openings(self):
        result = rules.r3(FIRE, joins())
        self.assertEqual([(r["opening"], r["used"]) for r in result["rows"]], [(0, True), (1, False)])
        self.assertEqual(result["rows"][0]["services"], [{"discipline": "plumbing", "id": 2}])

    def test_r3_comparison_with_the_cpu_check(self):
        openings = [{**o, "globalId": gid} for o, gid in zip(FIRE["datasets"]["openings"]["elements"], ("0aaa", "1bbb"))]
        rows = rules.r3(FIRE, joins())["rows"]
        # The CPU check saw plumbing enter opening 1 (unused for Pierce), and nothing enter opening 0.
        check = {"rows": [{"service": "plumbing", "opening": "1bbb"}, {"service": "plumbing", "opening": None}],
                 "clean": [{"service": "ventilation", "opening": "0aaa"}]}
        result = rules.verifier_r3(check, openings, rows, services=("plumbing",))
        self.assertEqual((result["kind"], result["matched"], result["of"]), ("openings", 0, 2))
        self.assertEqual((result["onlyPierce"], result["onlyVerifier"]), ([0], [1]))
        # Opening 0's clean passage counts once ventilation is asked for too.
        both = rules.verifier_r3(check, openings, rows, services=("plumbing", "ventilation"))
        self.assertEqual((both["matched"], both["onlyPierce"], both["onlyVerifier"]), (1, [], [1]))

    def test_comparison_with_the_cpu_check(self):
        check = {"rows": [
            {"kind": "passes through", "service": "plumbing", "serviceId": 1, "host": "structure", "hostId": 0,
             "rating": 120, "group": "slab"},
            {"kind": "passes through", "service": "plumbing", "serviceId": 2, "host": "structure", "hostId": 0,
             "rating": 120, "group": "slab", "opening": "1abc"},
            {"kind": "passes through", "service": "ventilation", "serviceId": 7, "host": "architecture", "hostId": 5,
             "rating": 30, "group": "wall", "fireDamper": True},
            {"kind": "one face", "service": "plumbing", "serviceId": 3, "host": "structure", "hostId": 0,
             "rating": 120, "group": "slab"}]}
        expected = rules.verifier_r1(check)
        self.assertEqual(expected, {("plumbing", 1, "structure", 0)})
        result = rules.compare(rules.r1(FIRE, joins())["rows"], expected)
        self.assertEqual(result["matched"], 1)
        self.assertEqual(result["onlyPierce"], [("ventilation", 8, "architecture", 5)])
        self.assertEqual(result["onlyVerifier"], [])


# R2: two rated hosts per discipline. Structure: slab 0 (120 min, floor 0), column 1 (60 min, floor 1), wall 2 unrated.
# Architecture: wall 0 (30 min, floor 1), door 1 (30 min, floor 0).
R2_MANIFEST = {"elements": {
    "structure": [{"class": "IfcSlab"}, {"class": "IfcColumn"}, {"class": "IfcWallStandardCase"}],
    "architecture": [{"class": "IfcWall"}, {"class": "IfcDoor"}]}}
R2_FIRE = {"ratings": {"structure": {"0": 120, "1": 60}, "architecture": {"0": 30, "1": 30}}}
R2_FLOORS = {"elements": {"structure": [0, 1, 0], "architecture": [1, 0]}}


def r2_joins():
    pairs = lambda rows: np.asarray(rows, dtype=np.int64).reshape(-1, 2)
    # Pipe 4 inside slab 0, pipe 5 inside column 1, pipe 6 inside the unrated wall 2; cable 9 inside wall 0.
    return {("structure", "plumbing"): pairs([[0, 4], [1, 5], [2, 6]]), ("structure", "electrical"): pairs([]),
            ("architecture", "plumbing"): pairs([]), ("architecture", "electrical"): pairs([[0, 9]])}


@unittest.skipIf(np is None, "Install numpy for the rule tests")
class EmbeddedTests(unittest.TestCase):
    services = ("plumbing", "electrical")

    def masks(self, **kwargs):
        return rules.r2_masks(R2_MANIFEST, R2_FIRE, services=self.services, floor_index=R2_FLOORS, **kwargs)

    def test_host_masks_select_rating_group_and_floor(self):
        mask = lambda **kw: rules.host_mask(R2_MANIFEST, R2_FIRE, "structure", floor_index=R2_FLOORS, **kw).tolist()
        self.assertEqual(mask(min_rating=20), [True, True, False])  # the unrated wall never
        self.assertEqual(mask(min_rating=120), [True, False, False])
        self.assertEqual(mask(min_rating=20, groups={"column"}), [False, True, False])
        self.assertEqual(mask(min_rating=20, floors={0}), [True, False, False])

    def test_r2_keeps_services_inside_selected_hosts(self):
        masks = self.masks(min_rating=60)
        result = rules.r2(R2_MANIFEST, R2_FIRE, r2_joins(), masks, {"structure": 0, "architecture": 1},
                          services=self.services)
        self.assertEqual(keys(result["rows"]), {("plumbing", 4, "structure", 0), ("plumbing", 5, "structure", 1)})
        self.assertEqual([(r["rating"], r["group"]) for r in result["rows"]], [(120, "slab"), (60, "column")])
        self.assertEqual([(s["host"], s["kind"], s["pairs"], s["masks"], s["hostsNotClosed"], s["ambiguous"])
                          for s in result["steps"]],
                         [("structure", "pierce", 2, {"structure": 2}, 0, 0),
                          ("architecture", "pierce", 0, {"architecture": 0}, 1, 0)])
        self.assertEqual(result["skipped"], {"hostsNotClosed": 1, "byDiscipline": {"structure": 0, "architecture": 1}})
        self.assertIn("CONTAINS(h.geom, s.geom)", result["query"]["sql"])

    def test_r2_lists_ambiguous_pairs_inside_the_masks(self):
        ambiguous = {("architecture", "electrical"): np.asarray([[0, 8], [1, 8]], dtype=np.int64)}
        result = rules.r2(R2_MANIFEST, R2_FIRE, r2_joins(), self.masks(min_rating=20, floors={1}), {},
                          services=self.services, ambiguous=ambiguous)
        self.assertEqual(keys(result["rows"]), {("plumbing", 5, "structure", 1), ("electrical", 9, "architecture", 0)})
        self.assertEqual(keys(result["ambiguous"]), {("electrical", 8, "architecture", 0)})  # door 1 is on floor 0
        self.assertEqual([s["ambiguous"] for s in result["steps"]], [0, 1])

    def test_r2_without_a_host_cell_has_no_step(self):
        joins = {key: value for key, value in r2_joins().items() if key[0] == "structure"}
        result = rules.r2(R2_MANIFEST, R2_FIRE, joins, self.masks(min_rating=20), {}, services=self.services)
        self.assertEqual([s["host"] for s in result["steps"]], ["structure"])

    def test_r2_comparison_with_the_containment_check(self):
        check = {"hosts": {"structure": {"openHosts": [{"id": 2, "class": "IfcWall", "name": "w", "reasons": ["x"]}]},
                           "architecture": {"openHosts": [{"id": 1, "class": "IfcDoor", "name": "d",
                                                           "reasons": ["boundary edges"]}]}},
                 "cells": [{"a": "structure", "b": "plumbing", "inside": [[0, 4], [1, 5], [2, 6], [0, 3]]},
                           {"a": "architecture", "b": "electrical", "inside": [[0, 9]]},
                           {"a": "openings", "b": "plumbing", "inside": [[0, 4]]}]}
        masks = self.masks(min_rating=30)
        expected, open_hosts = rules.verifier_r2(check, masks, services=self.services)
        # The unrated wall 2 is not selected, so neither its pipe nor its open status counts.
        self.assertEqual(expected, {("plumbing", 4, "structure", 0), ("plumbing", 5, "structure", 1),
                                    ("plumbing", 3, "structure", 0), ("electrical", 9, "architecture", 0)})
        self.assertEqual([(h["discipline"], h["id"]) for h in open_hosts], [("architecture", 1)])
        rows = rules.r2(R2_MANIFEST, R2_FIRE, r2_joins(), masks, {}, services=self.services)["rows"]
        result = rules.compare(rows, expected, "embedded")
        self.assertEqual((result["kind"], result["matched"], result["onlyPierce"], result["onlyVerifier"]),
                         ("embedded", 3, [], [("plumbing", 3, "structure", 0)]))


if __name__ == "__main__":
    unittest.main()
