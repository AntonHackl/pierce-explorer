"""What a move costs: Pierce's offset query against TOUCH and Face rebuilding after the move (plan E3).

    python -m backend.ifc_baselines_whatif [--bundle ID]

For each preset (a cell, the discipline that moves, an axis) and each offset, in one session:
1. The moved discipline's .pre is translated by the offset (float32, as the worker adds it) into a temporary file.
2. Pierce answers the move with the worker's `offset` field on the resident, unmoved datasets: a first query
   gives the exact pair count, then the median of PIERCE_RUNS queries sized to it (after a GPU warm-up).
   Pierce also queries the translated copy, for its pairs only.
3. TOUCH and Face run on the translated copy in WSL, under the benchmark lock: TOUCH builds its tree and its
   per-element triangle trees and joins, Face builds its triangle tree and queries. Median of BASELINE_RUNS.
4. The four pair sets are compared. A pair found by some but not all is classified (backend/ifc_baselines_touch):
   pairs that only touch are allowed and listed; a difference whose surfaces cross fails the recording, except
   between Pierce's offset query and the translated copy, which may differ within float32 rounding of contact
   (Pierce/pierce/query/RUNTIME.md, Offset): those are listed, never hidden.

Offsets are in the bundle frame's units (metres) and move the moved discipline by +offset along the axis. The
worker's `offset` moves side A, so a move of side B by v is sent as -v. Writes <bundle>/whatif-baselines.json.
"""
import argparse
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import shutil
import statistics
import struct
import subprocess
import tempfile
import threading
import queue
import time
import uuid

from .ifc_baselines import IFC_ROOT, RecordingError, gpu_name, require_worker, wait_until_quiet, write_json
from .runner import ROOT
from .scale_experiment import wsl, wsl_path

PRESETS = (
    {"a": "structure", "b": "ventilation", "moved": "b", "axis": "z"},
    {"a": "structure", "b": "plumbing", "moved": "b", "axis": "x"},
    {"a": "architecture", "b": "electrical", "moved": "b", "axis": "y"},
)
# Not round, so no move lands where faces of the model's grid-aligned elements meet exactly.
OFFSETS = (-0.731, -0.263, 0.117, 0.389, 0.857)
AXES = {"x": 0, "y": 1, "z": 2}
PIERCE_RUNS = 5
BASELINE_RUNS = 5
WARMUP_S = 1.0
HEADER = struct.Struct("<IIQQQQQBB6x")  # Pierce/pierce/common/include/BinaryIO.h, FileHeader (version 4)
PRE_MAGIC, PRE_VERSION = 0x52334442, 4


def vector(axis, offset):
    move = [0.0, 0.0, 0.0]
    move[AXES[axis]] = offset
    return move


def worker_offset(preset, offset):
    """The worker moves side A; moving B by v is moving A by -v."""
    move = vector(preset["axis"], offset)
    return move if preset["moved"] == "a" else [-value for value in move]


def translate_pre(source, target, move):
    """Copy a .pre file with its vertices and edge endpoints moved by `move` (float32 addition)."""
    import numpy as np

    shutil.copyfile(source, target)
    with open(target, "r+b") as stream:
        magic, version, vertices, indices, mappings, edges, _, _, has_edges = HEADER.unpack(stream.read(HEADER.size))
    if magic != PRE_MAGIC or version != PRE_VERSION:
        raise RecordingError(f"{source} is not a version-{PRE_VERSION} .pre file.")
    delta = np.asarray(move, dtype=np.float32)
    blocks = [(HEADER.size, vertices)]
    if has_edges:
        edge_start = HEADER.size + 12 * vertices + 12 * indices + 4 * mappings
        blocks += [(edge_start, edges), (edge_start + 12 * edges, edges)]
    data = np.memmap(target, dtype=np.uint8, mode="r+")
    for offset, count in blocks:
        points = data[offset:offset + 12 * count].view(np.float32).reshape(-1, 3)
        points += delta
    data.flush()
    del data
    return target


class Worker:
    """A minimal protocol-4 client of pierce_worker (the demo runner speaks protocol 3)."""

    def __init__(self, executable, ptx, log):
        self.process = subprocess.Popen([str(executable), "--ptx", str(ptx)], stdin=subprocess.PIPE,
                                        stdout=subprocess.PIPE, stderr=open(log, "w", encoding="utf-8"),
                                        text=True, encoding="utf-8", bufsize=1)
        self.lines = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.process.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def call(self, command, timeout=600, **fields):
        request = {"version": 4, "id": uuid.uuid4().hex, "command": command, **fields}
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        line = self.lines.get(timeout=timeout)
        if line is None:
            raise RecordingError(f"pierce_worker exited during {command}.")
        response = json.loads(line)
        if response.get("id") != request["id"] or not response.get("ok"):
            raise RecordingError(f"pierce_worker {command} failed: {response.get('code')}: {response.get('error')}")
        return response["data"]

    def pair(self, data, handle):
        return next(pair for pair in data["pairs"] if pair["pairHandle"] == handle)

    def load(self, key, mesh1, mesh2):
        data = self.call("load", key=key, mesh1=str(mesh1), mesh2=str(mesh2))
        return next(pair["pairHandle"] for pair in data["pairs"] if pair["key"] == key)

    def query(self, handle, **fields):
        data = self.call("query", pairHandle=handle, **{"collectAllHits": True, **fields})
        result = self.pair(data, handle)["lastResult"]
        pairs = data.get("resultPairs")
        return result, (None if pairs is None else {tuple(pair) for pair in pairs})

    def close(self):
        try:
            self.call("shutdown", timeout=60)
        except Exception:  # noqa: BLE001 - the process is killed below either way
            pass
        self.process.kill()


def pierce_move(worker, handle, preset, offset):
    """Exact pairs at the offset, then the median of PIERCE_RUNS sized queries after a warm-up."""
    move = worker_offset(preset, offset)
    first, pairs = worker.query(handle, offset=move, includePairs=True)
    exact = len(pairs)
    warm_until = time.perf_counter() + WARMUP_S
    while time.perf_counter() < warm_until:
        worker.query(handle, offset=move, expectedPairCount=max(exact, 1))
    runs = []
    for _ in range(PIERCE_RUNS):
        result, _ = worker.query(handle, offset=move, expectedPairCount=max(exact, 1))
        if result["resultCount"] != exact or result.get("hashAttempts", 1) != 1:
            raise RecordingError(f"Pierce's sized offset query changed its count or regrew at {offset}.")
        runs.append(result["queryExecutionUs"] / 1000)
    return pairs, {"medianMs": statistics.median(runs), "runsMs": runs, "offsetSent": move,
                   "offsetApplied": first.get("offset"), "program": first.get("program"),
                   "firstHashAttempts": first.get("hashAttempts")}


def baseline_pairs(path):
    with open(path, newline="") as stream:
        rows = csv.DictReader(stream)
        return {(int(row[rows.fieldnames[0]]), int(row[rows.fieldnames[1]])) for row in rows}


def moved_classifier(bundle, preset, move):
    """Classify (a, b) pairs on the geometry after the move (the moved side shifted in float32)."""
    import numpy as np

    from .ifc_baselines_touch import classify

    delta = np.asarray(vector(preset["axis"], move), dtype=np.float32)
    moved = preset[preset["moved"]]

    def mesh(discipline, element):
        positions, triangles = bundle.triangles(discipline, element)
        used, compact = np.unique(triangles.reshape(-1), return_inverse=True)
        points = positions[used].astype(np.float32)
        if discipline == moved:
            points = points + delta
        return points.astype(np.float64), compact.reshape(-1, 3)

    def touching(pairs):
        result = {"touch": [], "crossing": []}
        for x, y in sorted(pairs):
            result[classify(mesh(preset["a"], x), mesh(preset["b"], y))].append([int(x), int(y)])
        return result
    return touching


def compare(sets, touching):
    """Pair sets of Pierce's offset query, Pierce on the translated copy, TOUCH and Face.

    TOUCH and Face read the translated copy, so they are held to Pierce's pairs on that copy: a differing pair
    must only touch, or the recording fails. Pierce's offset query may differ from the copy on pairs within
    float32 rounding of contact (RUNTIME.md, Offset); those are listed with their class, never dropped.
    """
    reference = sets["pierceTranslated"]
    result = {"samePairs": all(found == reference for found in sets.values()), "differences": {}}
    for name in ("touch", "face", "pierce"):
        missing, extra = sorted(reference - sets[name]), sorted(sets[name] - reference)
        classes = touching(missing + extra) if missing or extra else {"touch": [], "crossing": []}
        if name != "pierce" and classes["crossing"]:
            raise RecordingError(f"{name} differs from Pierce on the translated copy in {len(classes['crossing'])} "
                                 f"pairs whose surfaces cross, e.g. {classes['crossing'][:5]}.")
        result["differences"][name] = {"missing": [list(p) for p in missing], "extra": [list(p) for p in extra],
                                       "touch": classes["touch"], "crossing": classes["crossing"]}
    return result


def record(bundle_id=None):
    from .ifc_fire_check import Bundle
    from benchmarks.common.executables import pierce_executable

    require_worker()
    bundle_id = bundle_id or json.loads((IFC_ROOT / "demo-building.json").read_text(encoding="utf-8"))["id"]
    directory = IFC_ROOT / "runs" / bundle_id
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    counts = {d: len(items) for d, items in manifest["elements"].items()}
    bundle = Bundle(directory)
    executable = Path(pierce_executable(ROOT / "Pierce/pierce", "query", "pierce_worker"))
    ptx = next(path for path in (executable.parent / "mesh_overlap_edges.ptx",
                                 executable.parent.parent / "mesh_overlap_edges.ptx") if path.is_file())
    print("Building TOUCH and Face in WSL...", flush=True)
    wsl("build", wsl_path(ROOT / "Pierce/baselines/face"), wsl_path(ROOT / "backend/baseline_counters.patch"),
        timeout=3600, script="ifc_baselines_wsl.py")
    wsl("stage", wsl_path(directory), bundle_id, *manifest["elements"], timeout=3600, script="ifc_baselines_wsl.py")
    scratch_root = Path(tempfile.mkdtemp(prefix="pierce-whatif-"))
    presets = []
    wait_until_quiet()
    worker = Worker(executable, ptx, scratch_root / "worker.log")
    own = {worker.process.pid}
    try:
        for preset in PRESETS:
            a, b, moved = preset["a"], preset["b"], preset[preset["moved"]]
            fixed = b if moved == a else a
            print(f"{a} x {b}, moving {moved} along {preset['axis']}", flush=True)
            handle = worker.load(f"whatif-{bundle_id}-{a}-{b}", directory / f"{a}.pre", directory / f"{b}.pre")
            entries = []
            for offset in OFFSETS:
                print(f"  offset {offset:+.3f} m", flush=True)
                scratch = scratch_root / f"{a}-{b}-{offset}"
                scratch.mkdir()
                translated = translate_pre(directory / f"{moved}.pre", scratch / f"{moved}.pre",
                                           vector(preset["axis"], offset))
                wait_until_quiet(own)
                pierce_pairs, pierce = pierce_move(worker, handle, preset, offset)
                paths = {a: directory / f"{a}.pre", b: directory / f"{b}.pre", moved: translated}
                copy = worker.load(f"whatif-copy-{a}-{b}-{offset}", paths[a], paths[b])
                _, copy_pairs = worker.query(copy, includePairs=True, expectedPairCount=max(len(pierce_pairs), 1))
                worker.call("unload", pairHandle=copy)
                key = f"{bundle_id}-whatif"
                wsl("stage-moved", bundle_id, key, wsl_path(translated), moved, fixed, timeout=3600,
                    script="ifc_baselines_wsl.py")
                wait_until_quiet(own)
                tree = a if counts[a] <= counts[b] else b
                touch = wsl("touch", key, tree, b if tree == a else a, BASELINE_RUNS, wsl_path(scratch),
                            timeout=3600, script="ifc_baselines_wsl.py")
                with open(scratch / "touch-candidates.csv", newline="") as stream:
                    accepted = [(int(r["a"]), int(r["b"])) for r in csv.DictReader(stream) if int(r["accepted"])]
                touch_pairs = {(x, y) if tree == a else (y, x) for x, y in accepted}
                wait_until_quiet(own)
                face = wsl("face", key, a, b, BASELINE_RUNS, wsl_path(scratch), timeout=3600,
                           script="ifc_baselines_wsl.py")
                face_pairs = baseline_pairs(scratch / "face-pairs.csv")
                touching = moved_classifier(bundle, preset, offset)
                sets = {"pierce": pierce_pairs, "pierceTranslated": copy_pairs, "touch": touch_pairs, "face": face_pairs}
                checks = compare(sets, touching)
                only_touch = touching(pierce_pairs)["touch"]
                middle = sorted(touch["runs"], key=lambda run: run["queryMs"])[(len(touch["runs"]) - 1) // 2]
                entries.append({
                    "offset": offset, "pairs": len(pierce_pairs), "touchOnly": len(only_touch),
                    "pierce": pierce,
                    "touch": {"treeBuildMs": middle["treeBuildMs"], "objectTreesMs": middle["objectTreesMs"],
                              "joinMs": middle["queryMs"], "runs": touch["runs"], "treeSide": tree},
                    "face": {"buildMs": face["treeBuildMedianMs"], "queryMs": face["medianMs"],
                             "buildRunsMs": face["treeBuildRunsMs"], "queryRunsMs": face["runsMs"]},
                    **checks})
                shutil.rmtree(scratch)
                print(f"    {len(pierce_pairs)} pairs, Pierce {pierce['medianMs']:.2f} ms, TOUCH "
                      f"{middle['treeBuildMs'] + middle['objectTreesMs'] + middle['queryMs']:.0f} ms, Face "
                      f"{face['treeBuildMedianMs'] + face['medianMs']:.0f} ms, same pairs: {checks['samePairs']}",
                      flush=True)
            worker.call("unload", pairHandle=handle)
            presets.append({**preset, "offsets": entries})
    finally:
        worker.close()
        shutil.rmtree(scratch_root, ignore_errors=True)
    write_json(directory / "whatif-baselines.json", {
        "bundleId": bundle_id, "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "hardware": {"gpu": gpu_name(), **wsl("hardware", script="ifc_baselines_wsl.py")},
        "units": "metres, in the bundle's frame",
        "offsetMeaning": "The moved discipline is translated by +offset along the axis; the other stays.",
        "method": {
            "pierce": f"pierce_worker protocol 4, `offset` on the resident datasets (nothing rebuilt or uploaded): "
                      f"median of {PIERCE_RUNS} queries sized to the exact count, after {WARMUP_S:g} s of warm-up. "
                      "The worker moves side A, so a move of B by v is sent as -v (offsetSent).",
            "touch": f"Median of {BASELINE_RUNS} runs (by join time) after one warm-up, in WSL, on the translated "
                     "copy: building its tree, building the per-element triangle trees, and the join.",
            "face": f"Median of {BASELINE_RUNS} runs after one warm-up, in WSL, on the translated copy: building "
                    "its triangle tree, and the query.",
            "pairs": "Pierce's pair count with the offset; the backend sizes moved queries from it.",
            "samePairs": "Full pair sets of Pierce's offset query, Pierce on the translated copy, TOUCH and Face are "
                         "identical. Otherwise `differences` lists each system's missing and extra pairs against "
                         "Pierce on the translated copy, classified as touching or crossing. TOUCH and Face may "
                         "differ only on touching pairs; Pierce's offset query may also differ on crossing pairs "
                         "within float32 rounding of contact (RUNTIME.md, Offset).",
            "touchOnly": "Pierce's pairs at the offset whose surfaces only touch (backend/ifc_baselines_touch.py).",
        },
        "presets": presets,
    })
    print(f"Wrote {directory / 'whatif-baselines.json'}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", help="Bundle ID (default: the demo bundle)")
    record(parser.parse_args().bundle)
