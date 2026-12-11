"""Containment and intersection pairs of every demo cell, recorded for replay (plan A5).

    python -m backend.demo_containment [--bundle ID] [--force]

On the GPU, each cell of the demo bundle and each fire cell runs one intersection query (its overlap pairs and the
inside pairs of both directions, with their flags) and one containment query per direction. Nothing is written
unless the overlap pairs equal the cell's recorded, verified pairs, each containment query returns exactly the
intersection's inside pairs of its direction (and the same counts), and the containers the worker counted agree
with `container_flags`, recomputed here from the .pre files.

Files in <bundle>/containment/, added next to the published bundle like the fire datasets:

- <a>-<b>.bin: int32 rows [a, b, flags] of the inside pairs, sorted. 8 = B's object inside A's, 4 = A's inside B's
  (12: both, coincident objects).
- <a>-<b>.ambiguous.bin: int32 rows [a, b, flag]: pairs whose three sample points disagreed, flag the direction
  tested (8 or 4). They are in no result.
- <dataset>.closed.u8: one byte per object, bit 1 = has triangles, bit 2 = can contain (closed and consistently
  wound). Replay counts the skipped containers of a masked query from it.
- manifest.json: date, Pierce commit, GPU, and per cell the worker's counts per direction.

The recording shows what Pierce returns. It is not an independent check of containment: the worker's own test
was checked against numpy winding numbers on these cells (RUNTIME.md), and plan B4 adds a check of its own.
"""
import argparse
import json
import os
import shutil
import struct
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from .demo_directions import cells, demo_bundle_id
from .paths import demo_dir
from .runner import ROOT

IFC_ROOT = demo_dir() / "ifc"
FOLDER = "containment"
INSIDE_A, INSIDE_B = 4, 8  # A inside B, B inside A
HAS_TRIANGLES, CLOSED = 1, 2
HEADER = struct.Struct("<IIQQQQQBB6x")  # Pierce/pierce/common/include/BinaryIO.h, FileHeader (version 4)
PRE_MAGIC, PRE_VERSION = 0x52334442, 4
COUNTS = ("containees", "containers", "containersSkipped", "inside", "ambiguous", "reruns", "overflow")
# Triangles per chunk of the closedness test (whole objects only): bounds its memory to a few hundred MB.
CHUNK_TRIANGLES = 2_000_000


class RecordingError(RuntimeError):
    pass


# --- containers -------------------------------------------------------------------------------------------------

def read_pre(path):
    """(vertices (V, 3) float32, triangles (T, 3) uint32, object per triangle (T,) int64) of a .pre file."""
    import numpy as np

    with open(path, "rb") as stream:
        magic, version, vertices, triangles, mappings, *_ = HEADER.unpack(stream.read(HEADER.size))
    if magic != PRE_MAGIC or version != PRE_VERSION or mappings != triangles:
        raise RecordingError(f"{path} is not a version-{PRE_VERSION} .pre file with one object per triangle.")
    with open(path, "rb") as stream:
        stream.seek(HEADER.size)
        points = np.fromfile(stream, dtype="<f4", count=3 * vertices).reshape(-1, 3)
        indices = np.fromfile(stream, dtype="<u4", count=3 * triangles).reshape(-1, 3)
        objects = np.fromfile(stream, dtype="<i4", count=mappings).astype(np.int64)
    return points, indices, objects


def _balanced(triangles, objects, count):
    """Per object: whether it has a non-degenerate triangle and every edge of those is used as often in one direction
    as in the other. `objects` must be sorted (whole objects per chunk)."""
    import numpy as np

    result = np.zeros(count, dtype=bool)
    good = ((triangles[:, 0] != triangles[:, 1]) & (triangles[:, 1] != triangles[:, 2])
            & (triangles[:, 0] != triangles[:, 2]))
    triangles, objects = triangles[good], objects[good]
    result[objects] = True
    bounds = [0]
    while bounds[-1] < len(objects):
        end = min(bounds[-1] + CHUNK_TRIANGLES, len(objects))
        if end < len(objects):  # extend to the end of the object the chunk cuts
            end = int(np.searchsorted(objects, objects[end - 1], side="right"))
        bounds.append(end)
    for start, end in zip(bounds, bounds[1:]):
        chunk = triangles[start:end].astype(np.int64)
        source, target = chunk.reshape(-1), chunk[:, [1, 2, 0]].reshape(-1)
        owner = np.repeat(objects[start:end], 3)
        low, high = np.minimum(source, target), np.maximum(source, target)
        sign = np.where(source < target, 1, -1)
        order = np.lexsort((high, low, owner))
        low, high, owner, sign = low[order], high[order], owner[order], sign[order]
        first = np.ones(len(low), dtype=bool)
        first[1:] = (low[1:] != low[:-1]) | (high[1:] != high[:-1]) | (owner[1:] != owner[:-1])
        starts = np.flatnonzero(first)
        unbalanced = np.add.reduceat(sign, starts) != 0
        result[owner[starts[unbalanced]]] = False
    return result


def container_flags(path, count):
    """One byte per object of a .pre file: HAS_TRIANGLES, and CLOSED when it can contain.

    The worker's rule (RUNTIME.md, Containment and intersection): every edge of the object's non-degenerate
    triangles is used as often in one direction as in the other, as indexed or after welding vertices at equal
    positions (the coordinates' bits, -0 read as +0)."""
    import numpy as np

    points, triangles, objects = read_pre(path)
    if len(objects) and (objects.min() < 0 or objects.max() >= count):
        raise RecordingError(f"{path} names objects outside 0..{count - 1}.")
    if len(objects) > 1 and not bool(np.all(objects[1:] >= objects[:-1])):
        order = np.argsort(objects, kind="stable")
        triangles, objects = triangles[order], objects[order]
    flags = np.zeros(count, dtype=np.uint8)
    flags[objects] |= HAS_TRIANGLES
    closed = _balanced(triangles, objects, count)
    if not closed.all():
        positions = points.copy()
        positions[positions == 0] = 0.0  # -0 becomes +0
        bits = np.ascontiguousarray(positions).view(np.uint32)
        _, weld = np.unique(bits, axis=0, return_inverse=True)
        closed |= _balanced(weld.reshape(-1).astype(np.int64)[triangles], objects, count)
    flags[closed] |= CLOSED
    return flags


def skipped(flags, mask=None):
    """Selected objects with triangles that cannot contain, as the worker counts containersSkipped."""
    import numpy as np

    open_ = (flags & HAS_TRIANGLES != 0) & (flags & CLOSED == 0)
    return int(open_.sum() if mask is None else (open_ & np.asarray(mask, dtype=bool)).sum())


# --- reading the recording ----------------------------------------------------------------------------------------

def recording(directory):
    """The containment recording's manifest, or None."""
    path = Path(directory) / FOLDER / "manifest.json"
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def load(directory, a, b):
    """(inside rows (n, 3), ambiguous rows (m, 3), closed flags of A, of B) of cell a × b, or None."""
    import numpy as np

    folder = Path(directory) / FOLDER
    manifest = recording(directory)
    if manifest is None or f"{a}-{b}" not in manifest["cells"]:
        return None
    rows = np.fromfile(folder / f"{a}-{b}.bin", dtype="<i4").reshape(-1, 3).astype(np.int64)
    ambiguous = np.fromfile(folder / f"{a}-{b}.ambiguous.bin", dtype="<i4").reshape(-1, 3).astype(np.int64)
    return rows, ambiguous, *(np.fromfile(folder / f"{name}.closed.u8", dtype=np.uint8) for name in (a, b))


# --- recording ----------------------------------------------------------------------------------------------------

def _stats(block):
    return None if block is None else {key: block[key] for key in COUNTS}


def _sorted(rows):
    import numpy as np

    rows = np.asarray(rows, dtype=np.int64).reshape(-1, 3)
    return rows[np.lexsort((rows[:, 2], rows[:, 1], rows[:, 0]))]


def check_cell(name, recorded, both, b_in_a, a_in_b, flags_a, flags_b):
    """The recorded cell's rows (inside, ambiguous) after checking the three queries against each other, the recorded
    overlap pairs and the container flags; raises RecordingError on any difference."""
    import numpy as np

    pairs = np.asarray(both["pairs"], dtype=np.int64).reshape(-1, 2)
    flags = np.asarray(both["flags"], dtype=np.int64)
    overlap = pairs[flags == 0]
    if not np.array_equal(overlap, recorded) or both["containment"]["overlapPairCount"] != len(recorded):
        raise RecordingError(f"{name}: the intersection's overlap pairs differ from the recorded pairs.")
    inside = _sorted(np.column_stack([pairs[flags != 0], flags[flags != 0]]))
    for single, bit, direction in ((b_in_a, INSIDE_B, "bInA"), (a_in_b, INSIDE_A, "aInB")):
        own = _sorted(np.column_stack([np.asarray(single["pairs"], dtype=np.int64).reshape(-1, 2),
                                       np.asarray(single["flags"], dtype=np.int64)]))
        expected = inside[inside[:, 2] & bit != 0].copy()
        expected[:, 2] = bit
        if not np.array_equal(own, expected):
            raise RecordingError(f"{name}: containment {direction} differs from the intersection's inside pairs.")
        if _stats(single["containment"][direction]) != _stats(both["containment"][direction]):
            raise RecordingError(f"{name}: containment {direction} counts differ from the intersection's.")
        containers, containees = (flags_a, flags_b) if direction == "bInA" else (flags_b, flags_a)
        stats = both["containment"][direction]
        wanted = {"containers": int((containers & CLOSED != 0).sum()), "containersSkipped": skipped(containers),
                  "containees": int((containees & HAS_TRIANGLES != 0).sum())}
        if any(stats[key] != value for key, value in wanted.items()):
            raise RecordingError(f"{name}: the worker counted {_stats(stats)} for {direction}; the .pre files give "
                                 f"{wanted}.")
    ambiguous = _sorted(both["ambiguousPairs"] or [])
    singles = _sorted([*(b_in_a["ambiguousPairs"] or []), *(a_in_b["ambiguousPairs"] or [])])
    if not np.array_equal(ambiguous, singles):
        raise RecordingError(f"{name}: the ambiguous pairs differ between intersection and containment.")
    return inside, ambiguous


def record(bundle_id=None, runner=None, force=False):
    import numpy as np

    from .runner import PierceRunner

    directory = IFC_ROOT / "runs" / (bundle_id or demo_bundle_id())
    target = directory / FOLDER
    if target.exists() and not force:
        raise SystemExit(f"{target} exists; pass --force to record again.")
    jobs = cells(directory)
    paths = {name: path for _, a, b, (path_a, path_b), _, _, _ in jobs for name, path in ((a, path_a), (b, path_b))}
    counts = {name: count for _, a, b, _, (count_a, count_b), _, _ in jobs for name, count in ((a, count_a), (b, count_b))}
    flags = {name: container_flags(paths[name], counts[name]) for name in paths}
    own = runner is None
    runner = runner or PierceRunner()
    if not runner.containment_available():
        raise SystemExit("This Pierce build has no runtime_containment.ptx; rebuild Pierce (plan A5).")
    queries = [{"predicate": "intersection", "includeFlags": True},
               {"predicate": "containment", "containment": "bInA", "includeFlags": True},
               {"predicate": "containment", "containment": "aInB", "includeFlags": True}]
    try:
        results = runner.run_ifc_matrix([(key, job_paths, job_counts, count, options)
                                         for key, _, _, job_paths, job_counts, _, count in jobs for options in queries])
        status = runner.last_status
    finally:
        if own:
            runner.close()
    datasets = {}
    for dataset in status.get("datasets", []):
        built = dataset.get("containment")
        if built is not None:
            datasets[Path(dataset["path"]).resolve()] = built
    summary = {"cells": {}, "datasets": {}}
    for name, path in paths.items():
        built = datasets.get(path.resolve())
        mine = {"objectsWithTriangles": int((flags[name] & HAS_TRIANGLES != 0).sum()),
                "closedObjects": int((flags[name] & CLOSED != 0).sum())}
        if built is None or any(built[key] != value for key, value in mine.items()):
            raise RecordingError(f"{name}: the worker built {built}; the .pre file gives {mine}.")
        summary["datasets"][name] = {**mine, "objects": counts[name], "gpuBytes": built["gpuBytes"]}
    pending = directory / f"{FOLDER}.pending-{os.getpid()}"
    pending.mkdir()
    try:
        for index, (_, a, b, _, _, file, count) in enumerate(jobs):
            recorded = np.fromfile(file, dtype="<u4").reshape(-1, 2).astype(np.int64)
            both, b_in_a, a_in_b = results[3 * index:3 * index + 3]
            inside, ambiguous = check_cell(f"{a} × {b}", recorded, both, b_in_a, a_in_b, flags[a], flags[b])
            inside.astype("<i4").tofile(pending / f"{a}-{b}.bin")
            ambiguous.astype("<i4").tofile(pending / f"{a}-{b}.ambiguous.bin")
            block = both["containment"]
            summary["cells"][f"{a}-{b}"] = {
                "a": a, "b": b, "overlapPairs": count, "inside": len(inside), "ambiguous": len(ambiguous),
                "bInA": _stats(block["bInA"]), "aInB": _stats(block["aInB"]),
                "coincident": int((inside[:, 2] == INSIDE_A | INSIDE_B).sum())}
        for name in paths:
            flags[name].tofile(pending / f"{name}.closed.u8")
        commit = subprocess.run(["git", "-C", str(ROOT / "Pierce"), "rev-parse", "HEAD"], capture_output=True,
                                text=True).stdout.strip() or None
        memory = getattr(runner, "memory", None) or {}
        (pending / "manifest.json").write_text(json.dumps({
            "version": 1, "bundle": directory.name,
            "recordedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "pierceCommit": commit,
            "gpu": memory.get("device"),
            "flags": {"4": "A's object inside B's", "8": "B's object inside A's"},
            "closed": {"1": "has triangles", "2": "closed and consistently wound (can contain)"},
            **summary}, indent=1), encoding="utf-8")
        if target.exists():
            old = directory / f"{FOLDER}.old-{os.getpid()}"
            target.rename(old)
            pending.rename(target)
            shutil.rmtree(old, ignore_errors=True)
        else:
            pending.rename(target)
    except BaseException:
        shutil.rmtree(pending, ignore_errors=True)
        raise
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", help="bundle id (default: the demo bundle)")
    parser.add_argument("--force", action="store_true", help="replace an existing recording")
    args = parser.parse_args()
    summary = record(args.bundle, force=args.force)
    for name, dataset in summary["datasets"].items():
        print(f"{name:14s} {dataset['closedObjects']:6d} of {dataset['objectsWithTriangles']:6d} objects can contain")
    for name, cell in summary["cells"].items():
        print(f"{name:26s} overlap {cell['overlapPairs']:6d}  inside {cell['inside']:5d} "
              f"(B in A {cell['bInA']['inside']:5d}, A in B {cell['aInB']['inside']:5d})  "
              f"ambiguous {cell['ambiguous']:3d}  overflow {cell['bInA']['overflow'] + cell['aInB']['overflow']}")


if __name__ == "__main__":
    main()
