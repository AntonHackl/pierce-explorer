"""Cut the paper's nuclei x vessel tiles into nested blocks for the "At paper scale" race (plan F2).

The inputs are TDBase tiles (.dt) from the Hugging Face dataset HPI-Pierce/synthetic-nuclei-vessel at the
revision pinned in Pierce/scripts/download_benchmark_datasets.py. A tile is one type byte (0 compressed, 1 raw)
followed by self-delimiting object records:

    size_t data_size; data[data_size]; size_t voxel_count; meta

where meta holds, per voxel, its box (low, high) and core point as floats; a raw record has ten hausdorff floats
before the voxels and ten size_t offsets after each voxel. An object's box is the union of its voxel boxes.

A block is a k x k x k corner of the vessel grid. Each vessel and each nucleus goes to the grid cell that holds
the low corner of its box, so every object lands in exactly one cell. The records are copied unchanged and in
their original order behind the original type byte, so a block is itself a valid tile.

Usage: python -m backend.prepare_paper_scale [--raw DIR] [--blocks 1 3 5]
"""
import argparse
from dataclasses import dataclass
import json
import mmap
from pathlib import Path
import struct

from .paths import demo_dir

PAPER_SCALE = demo_dir() / "paper-scale"
SIZE_T = struct.Struct("<Q")
LODS = 5


@dataclass(frozen=True)
class Record:
    offset: int  # of the record (its data_size field) in the tile
    size: int  # bytes of the whole record
    low: tuple
    high: tuple


def records(buffer):
    """The type byte and the records of a tile (any object supporting slicing and len, such as an mmap)."""
    kind = buffer[0]
    if kind not in (0, 1):
        raise ValueError(f"Unsupported tile type {kind}; expected 0 (compressed) or 1 (raw).")
    result, offset, end = [], 1, len(buffer)
    while offset < end:
        (data_size,) = SIZE_T.unpack_from(buffer, offset)
        meta = offset + SIZE_T.size + data_size
        (voxels,) = SIZE_T.unpack_from(buffer, meta)
        cursor = meta + SIZE_T.size + (2 * LODS * 4 if kind == 1 else 0)
        voxel_size = 9 * 4 + (2 * LODS * SIZE_T.size if kind == 1 else 0)
        if voxels == 0 or cursor + voxels * voxel_size > end:
            raise ValueError(f"Malformed record at byte {offset}.")
        low, high = [float("inf")] * 3, [float("-inf")] * 3
        for index in range(voxels):
            values = struct.unpack_from("<6f", buffer, cursor + index * voxel_size)
            low = [min(a, b) for a, b in zip(low, values[:3])]
            high = [max(a, b) for a, b in zip(high, values[3:])]
        size = cursor + voxels * voxel_size - offset
        result.append(Record(offset, size, tuple(low), tuple(high)))
        offset += size
    return kind, result


def read_tile(path):
    with open(path, "rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as buffer:
        return records(buffer)


def axis_levels(values, tolerance):
    """Sorted cluster representatives of 1-D values that lie within `tolerance` of their neighbour."""
    levels = []
    for value in sorted(values):
        if not levels or value - levels[-1][-1] > tolerance:
            levels.append([value])
        else:
            levels[-1].append(value)
    return [group[0] for group in levels]


def vessel_grid(vessels, tolerance):
    """Per axis, the grid cell boundaries implied by the vessels' low corners (cell i starts at levels[i])."""
    return [axis_levels([v.low[axis] for v in vessels], tolerance) for axis in range(3)]


def cell_of(point, grid):
    """Grid cell index per axis of a point: the last level at or below it (points below the first go to 0)."""
    cell = []
    for value, levels in zip(point, grid):
        index = 0
        for i, level in enumerate(levels):
            if level <= value:
                index = i
        cell.append(index)
    return tuple(cell)


def block(records_, grid, k):
    """The records whose low corner lies in the k x k x k corner block of the grid, in their original order."""
    return [r for r in records_ if all(i < k for i in cell_of(r.low, grid))]


def write_block(source, kind, chosen, target):
    """Copy the chosen records of `source` behind its type byte, unchanged and in order."""
    target.parent.mkdir(parents=True, exist_ok=True)
    pending = target.with_name(target.name + ".tmp")
    with open(source, "rb") as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as buffer, \
            open(pending, "wb") as output:
        output.write(bytes([kind]))
        for record in chosen:
            output.write(buffer[record.offset:record.offset + record.size])
    pending.replace(target)
    return target


def summary(chosen):
    return {"objects": len(chosen), "bytes": sum(r.size for r in chosen) + 1}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--raw", type=Path, default=PAPER_SCALE / "raw")
    parser.add_argument("--vessels", default="tdbase_large_n_nv750_nu800_v_nv750_nu800_vs100_r30.dt")
    parser.add_argument("--nuclei", default="tdbase_large_n_nv750_nu800_n_nv750_nu800_vs100_r30.dt")
    parser.add_argument("--blocks", type=int, nargs="+", default=[1, 3, 5])
    parser.add_argument("--tolerance", type=float, default=1.0,
                        help="Vessel low corners closer than this along an axis share a grid level")
    parser.add_argument("--inspect", action="store_true", help="Print the vessel grid and the block sizes only")
    args = parser.parse_args()
    vessel_kind, vessels = read_tile(args.raw / args.vessels)
    grid = vessel_grid(vessels, args.tolerance)
    print(f"{len(vessels)} vessels; grid levels per axis: {[len(levels) for levels in grid]}", flush=True)
    nucleus_kind, nuclei = read_tile(args.raw / args.nuclei)
    print(f"{len(nuclei)} nuclei", flush=True)
    report = {"vessels": args.vessels, "nuclei": args.nuclei, "grid": grid, "blocks": {}}
    for k in args.blocks:
        chosen = {"vessels": block(vessels, grid, k), "nuclei": block(nuclei, grid, k)}
        report["blocks"][f"{k}x{k}x{k}"] = {name: summary(items) for name, items in chosen.items()}
        print(f"{k}^3: {len(chosen['vessels'])} vessels, {len(chosen['nuclei'])} nuclei", flush=True)
        if not args.inspect:
            directory = PAPER_SCALE / f"{k}x{k}x{k}"
            write_block(args.raw / args.vessels, vessel_kind, chosen["vessels"], directory / "vessels.dt")
            write_block(args.raw / args.nuclei, nucleus_kind, chosen["nuclei"], directory / "nuclei.dt")
    if not args.inspect:
        (PAPER_SCALE / "blocks.json").write_text(json.dumps(report, indent=1), encoding="utf-8")
    print(json.dumps(report["blocks"], indent=1))


if __name__ == "__main__":
    main()
