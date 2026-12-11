from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import unittest

from backend import prepare_paper_scale as cut


def compressed_record(low, high, payload=b"mesh"):
    """One compressed-tile record: data, then one voxel (box low, box high, core point)."""
    voxel = struct.pack("<9f", *low, *high, *low)
    return struct.pack("<Q", len(payload)) + payload + struct.pack("<Q", 1) + voxel


class TileTests(unittest.TestCase):
    def test_records_and_boxes(self):
        tile = bytes([0]) + compressed_record((0, 0, 0), (1, 1, 1)) + compressed_record((5, 5, 5), (6, 7, 8), b"xy")
        kind, records = cut.records(tile)
        self.assertEqual(kind, 0)
        self.assertEqual([r.low for r in records], [(0, 0, 0), (5, 5, 5)])
        self.assertEqual(records[1].high, (6, 7, 8))
        self.assertEqual(sum(r.size for r in records) + 1, len(tile))

    def test_truncated_record_is_rejected(self):
        tile = bytes([0]) + compressed_record((0, 0, 0), (1, 1, 1))[:-4]
        with self.assertRaises(ValueError):
            cut.records(tile)

    def test_block_keeps_order_and_copies_records_unchanged(self):
        # A 2 x 1 x 1 grid of vessels at x = 0 and x = 10; the 1^3 corner block holds what starts in [0, 10).
        vessels = [compressed_record((0, 0, 0), (9, 9, 9)), compressed_record((10, 0, 0), (19, 9, 9))]
        nuclei = [compressed_record((12, 1, 1), (13, 2, 2), b"n0"), compressed_record((1, 1, 1), (2, 2, 2), b"n1"),
                  compressed_record((9.5, 1, 1), (10.5, 2, 2), b"n2")]
        with TemporaryDirectory() as temporary:
            source = Path(temporary) / "nuclei.dt"
            source.write_bytes(bytes([0]) + b"".join(nuclei))
            grid = cut.vessel_grid(cut.records(bytes([0]) + b"".join(vessels))[1], tolerance=1.0)
            self.assertEqual(grid, [[0, 10], [0], [0]])
            kind, records = cut.read_tile(source)
            chosen = cut.block(records, grid, 1)
            target = cut.write_block(source, kind, chosen, Path(temporary) / "block" / "nuclei.dt")
            self.assertEqual(target.read_bytes(), bytes([0]) + nuclei[1] + nuclei[2])


if __name__ == "__main__":
    unittest.main()
