"""Floor indices per element (plan B3), without IFC files."""
import unittest

from backend import prepare_ifc_floors as floors

FLOORS = [{"name": "-1 kelder", "elevation": -3.5}, {"name": "00 begane grond", "elevation": 0.0},
          {"name": "01 eerste verdieping", "elevation": 4.5}]


class FloorTests(unittest.TestCase):
    def test_storey_maps_to_its_floor_within_the_merge_tolerance(self):
        items = [{"id": 0, "storey": 0.0}, {"id": 1, "storey": 4.5}, {"id": 2, "storey": -3.5},
                 {"id": 3, "storey": 4.4}]
        self.assertEqual(floors.floor_indices(FLOORS, items), [1, 2, 0, 2])

    def test_a_storey_without_a_floor_or_no_storey_is_an_error(self):
        with self.assertRaises(ValueError):
            floors.floor_indices(FLOORS, [{"id": 0, "storey": 2.0}])
        with self.assertRaises(ValueError):
            floors.floor_indices(FLOORS, [{"id": 0, "storey": None}])

    def test_elements_outside_every_ifc_storey_are_listed_as_placed_by_height(self):
        elements = {"plumbing": [{"id": 0, "globalId": "a"}, {"id": 1, "globalId": "b"}],
                    "electrical": [{"id": 0, "globalId": "c"}]}
        contained = {"plumbing": {"a"}, "electrical": {"c"}}
        self.assertEqual(floors.from_height(elements, contained), {"plumbing": [1], "electrical": []})

    def test_counts_per_floor(self):
        self.assertEqual(floors.counts(FLOORS, [1, 1, 2]), [0, 2, 1])


if __name__ == "__main__":
    unittest.main()
