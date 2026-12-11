"""Which side's edges find each recorded pair, stored for replay (plans A2 and C0).

    python -m backend.demo_directions [--bundle ID]

On the GPU, each cell of the demo bundle and each fire cell runs twice more, once per direction (`directions`
"aToB" and "bToA"). The result goes to <bundle>/directions/<a>-<b>.u8: one byte per pair of the cell's
recorded pair file, in that file's order. Bit 1 = found from A's edges, bit 2 = found from B's edges. The two
runs together must give exactly the recorded pairs, or nothing is written. Like the fire datasets, the folder is
added next to the published bundle and never replaces anything.
"""
import argparse
import json
import os
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from .paths import demo_dir
from .runner import ROOT

IFC_ROOT = demo_dir() / "ifc"
FOLDER = "directions"
FROM_A, FROM_B = 1, 2


def demo_bundle_id():
    return json.loads((IFC_ROOT / "demo-building.json").read_text(encoding="utf-8"))["id"]


def cells(directory):
    """(key, a, b, (pre A, pre B), (count A, count B), pair file, pair count) for every recorded cell."""
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    fire = json.loads((directory / "fire" / "manifest.json").read_text(encoding="utf-8"))
    counts = {**{name: len(items) for name, items in manifest["elements"].items()},
              **{name: len(dataset["elements"]) for name, dataset in fire["datasets"].items()}}
    found = [(f"ifc-{directory.name}-{c['a']}-{c['b']}", c["a"], c["b"],
              (directory / f"{c['a']}.pre", directory / f"{c['b']}.pre"), directory / c["file"], c["pairCount"])
             for c in manifest["cells"]]
    found += [(f"fire-{directory.name}-{c['a']}-{c['b']}", c["a"], c["b"],
               (directory / "fire" / f"{c['a']}.pre", directory / f"{c['b']}.pre"), directory / "fire" / c["file"],
               c["pairCount"]) for c in fire["cells"]]
    return [(key, a, b, paths, (counts[a], counts[b]), file, count) for key, a, b, paths, file, count in found]


def flags_for(recorded, from_a, from_b):
    """One byte per recorded pair; raises if the two directions do not give exactly the recorded pairs."""
    import numpy as np

    a, b = {tuple(p) for p in from_a}, {tuple(p) for p in from_b}
    pairs = [tuple(p) for p in recorded.tolist()]
    if a | b != set(pairs) or len(set(pairs)) != len(pairs):
        raise ValueError(f"The single-direction runs give {len(a | b)} pairs; the recorded file has {len(pairs)}.")
    return np.array([(FROM_A if p in a else 0) | (FROM_B if p in b else 0) for p in pairs], dtype=np.uint8)


def load_flags(directory, a, b, count):
    """The recorded direction bytes of cell a × b, or None when they have not been recorded."""
    import numpy as np

    path = Path(directory) / FOLDER / f"{a}-{b}.u8"
    if not path.is_file():
        return None
    flags = np.fromfile(path, dtype=np.uint8)
    return flags if len(flags) == count else None


def recording(directory):
    """The direction recording's manifest (recordedAt, pierceCommit, per-cell counts), or None."""
    path = Path(directory) / FOLDER / "manifest.json"
    if not path.is_file():
        return None
    return json.loads(path.read_text(encoding="utf-8"))


def record(bundle_id=None, runner=None):
    import numpy as np

    from .runner import PierceRunner

    directory = IFC_ROOT / "runs" / (bundle_id or demo_bundle_id())
    target = directory / FOLDER
    if target.exists():
        raise SystemExit(f"{target} exists; move it away to record again.")
    own = runner is None
    runner = runner or PierceRunner()
    jobs = cells(directory)
    try:
        found = runner.ifc_directions([(key, paths, counts, count) for key, _, _, paths, counts, _, count in jobs])
    finally:
        if own:
            runner.close()
    pending = directory / f"{FOLDER}.pending-{os.getpid()}"
    pending.mkdir()
    summary = {}
    try:
        for key, a, b, _, _, file, count in jobs:
            recorded = np.fromfile(file, dtype="<u4").reshape(-1, 2).astype(np.int64)
            flags = flags_for(recorded, *found[key])
            flags.tofile(pending / f"{a}-{b}.u8")
            summary[f"{a}-{b}"] = {"pairs": count, "fromAOnly": int((flags == FROM_A).sum()),
                                   "fromBOnly": int((flags == FROM_B).sum()),
                                   "both": int((flags == FROM_A | FROM_B).sum())}
        commit = subprocess.run(["git", "-C", str(ROOT / "Pierce"), "rev-parse", "HEAD"], capture_output=True,
                                text=True).stdout.strip() or None
        (pending / "manifest.json").write_text(json.dumps({
            "version": 1, "bundle": directory.name,
            "recordedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"), "pierceCommit": commit,
            "bits": {"1": "found from A's edges", "2": "found from B's edges"}, "cells": summary}, indent=1),
            encoding="utf-8")
        pending.rename(target)
    except BaseException:
        shutil.rmtree(pending, ignore_errors=True)
        raise
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", help="bundle id (default: the demo bundle)")
    args = parser.parse_args()
    for cell, counts in record(args.bundle).items():
        print(f"{cell:26s} {counts['pairs']:6d} pairs: from A only {counts['fromAOnly']:5d}, "
              f"from B only {counts['fromBOnly']:5d}, both {counts['both']:5d}")


if __name__ == "__main__":
    main()
