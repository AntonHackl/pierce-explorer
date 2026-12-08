"""Record how TOUCH, Face and Pierce spend their work on every cell of the Sixty5 clash matrix.

    python -m backend.ifc_baselines [--bundle ID]

TOUCH and Face run in WSL (as in the scale experiment). TOUCH is built with backend/baseline_counters.patch:
it counts its box and triangle tests exactly, times each phase and writes out its leaf boxes, without
changing the algorithm. Face is built unchanged. TOUCH builds its tree on the
discipline with fewer elements: tested on all nine cells, that direction was the faster one or tied.
Pierce runs through the demo's own live runner on the GPU. Every system must return the bundle's recorded
pairs, or the recording fails.

Writes <bundle>/baselines.json (times and totals per cell) and <bundle>/baselines/<a>-<b>.json (TOUCH's
work per element and per candidate), which /api/ifc/{id}/baselines serves.
"""
import argparse
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
from statistics import median
import struct
import subprocess
from tempfile import TemporaryDirectory

from .paths import demo_dir
from .runner import ROOT, PierceRunner
from .scale_experiment import wsl, wsl_path

IFC_ROOT = demo_dir() / "ifc"
TOUCH_RUNS = 5
FACE_RUNS = 3
PIERCE_WARMUPS = 3
PIERCE_RUNS = 5
WSL_TIMEOUT_S = 3600


class RecordingError(RuntimeError):
    pass


def tree_side(manifest, a, b):
    """TOUCH's tree goes on the discipline with fewer elements (ties: the first one)."""
    return a if len(manifest["elements"][a]) <= len(manifest["elements"][b]) else b


def median_run(runs, key):
    """The run whose `key` is the median, so its parts add up to the reported total."""
    ordered = sorted(runs, key=lambda run: run[key])
    return ordered[(len(ordered) - 1) // 2]


def touch_work(candidates_csv, objects_csv, tree, a, probe_count):
    """TOUCH's per-candidate and per-element work, with candidate pairs in the cell's (a, b) order."""
    candidates = []
    with open(candidates_csv, newline="") as stream:
        for row in csv.DictReader(stream):
            first, second = int(row["a"]), int(row["b"])
            pair = (first, second) if tree == a else (second, first)
            candidates.append([*pair, int(row["accepted"]), int(row["triangle_tests"])])
    candidates.sort()
    probe = {"level": [-1] * probe_count, "descentTests": [0] * probe_count,
             "leafTests": [0] * probe_count, "objectTests": [0] * probe_count, "firstLeaf": [-1] * probe_count}
    with open(objects_csv, newline="") as stream:
        for row in csv.DictReader(stream):
            index = int(row["b"])
            if not 0 <= index < probe_count:
                raise RecordingError(f"TOUCH reported element {index}, outside 0..{probe_count - 1}.")
            probe["level"][index] = int(row["level"])
            probe["descentTests"][index] = int(row["descent_tests"])
            probe["leafTests"][index] = int(row["leaf_tests"])
            probe["objectTests"][index] = int(row["object_tests"])
            probe["firstLeaf"][index] = int(row["first_leaf"])
    return candidates, probe


def touch_tree(leaves_csv, leaf_objects_csv, tree_count):
    """TOUCH's leaf boxes in depth-first order and the leaf holding each tree-side element (-1 if none)."""
    with open(leaves_csv, newline="") as stream:
        rows = list(csv.DictReader(stream))
    if [int(row["leaf"]) for row in rows] != list(range(len(rows))):
        raise RecordingError("TOUCH's leaves are not numbered 0..n-1 in order.")
    leaves = [[round(float(row[key]), 4) for key in ("min_x", "min_y", "min_z", "max_x", "max_y", "max_z")] for row in rows]
    leaf_of = [-1] * tree_count
    with open(leaf_objects_csv, newline="") as stream:
        for row in csv.DictReader(stream):
            index, leaf = int(row["a"]), int(row["leaf"])
            if not 0 <= index < tree_count or not 0 <= leaf < len(leaves):
                raise RecordingError(f"TOUCH put element {index} in leaf {leaf}, outside the recorded range.")
            leaf_of[index] = leaf
    return {"leaves": leaves, "leafOf": leaf_of}


def check_scans(candidates, probe, tree, tree_is_a):
    """Every candidate's tree element must sit in a leaf its probe element scanned; scans must stay in the tree."""
    count = len(tree["leaves"])
    for first, size in zip(probe["firstLeaf"], probe["leafTests"]):
        if size and not (0 <= first and first + size <= count):
            raise RecordingError("A TOUCH scan runs outside the recorded leaves.")
    for a, b, _, _ in candidates:
        tree_id, probe_id = (a, b) if tree_is_a else (b, a)
        leaf, first = tree["leafOf"][tree_id], probe["firstLeaf"][probe_id]
        if not first <= leaf < first + probe["leafTests"][probe_id]:
            raise RecordingError(f"Candidate ({a}, {b}) lies in a leaf its probe element never scanned.")


def check_pairs(system, found, recorded, cell):
    if found != recorded:
        raise RecordingError(f"{system} found {len(found)} pairs for {cell['a']} x {cell['b']}, "
                             f"the bundle records {len(recorded)}; they must be identical.")


def record_touch(bundle_id, manifest, cell, recorded, scratch):
    a, b = cell["a"], cell["b"]
    tree = tree_side(manifest, a, b)
    probe = b if tree == a else a
    result = wsl("touch", bundle_id, tree, probe, TOUCH_RUNS, wsl_path(scratch),
                 timeout=WSL_TIMEOUT_S, script="ifc_baselines_wsl.py")
    candidates, work = touch_work(scratch / "touch-candidates.csv", scratch / "touch-objects.csv",
                                  tree, a, len(manifest["elements"][probe]))
    leaves = touch_tree(scratch / "touch-leaves.csv", scratch / "touch-leaf-objects.csv", len(manifest["elements"][tree]))
    check_scans(candidates, work, leaves, tree == a)
    check_pairs("TOUCH", {(x, y) for x, y, accepted, _ in candidates if accepted}, recorded, cell)
    counters = result["counters"]
    if counters["candidates"] != len(candidates):
        raise RecordingError(f"TOUCH's candidate count disagrees with its own candidate file for {a} x {b}.")
    for key in ("descentTests", "leafTests", "objectTests"):
        if sum(work[key]) != counters[key]:
            raise RecordingError(f"TOUCH's {key} total disagrees with its per-element counts for {a} x {b}.")
    if len(leaves["leaves"]) != counters["treeLeaves"]:
        raise RecordingError(f"TOUCH reported {counters['treeLeaves']} leaves but wrote {len(leaves['leaves'])} for {a} x {b}.")
    runs = result["runs"]
    middle = median_run(runs, "queryMs")
    summary = {
        "medianMs": middle["queryMs"], "filterMs": middle["filterMs"], "refineMs": middle["refineMs"],
        "runsMs": [run["queryMs"] for run in runs],
        "treeBuildMedianMs": median(run["treeBuildMs"] for run in runs),
        "objectTreesMedianMs": median(run["objectTreesMs"] for run in runs),
        **{key: counters[key] for key in ("candidates", "accepted", "descentTests", "leafTests", "objectTests",
                                         "acceptedTriangleTests", "rejectedTriangleTests", "treeHeight", "treeLeaves")},
    }
    detail = {"a": a, "b": b, "treeSide": tree, "probeSide": probe, "treeHeight": counters["treeHeight"],
              "probe": work, "tree": leaves, "candidates": candidates}
    return tree, probe, summary, detail


def record_face(bundle_id, cell, recorded, scratch):
    result = wsl("face", bundle_id, cell["a"], cell["b"], FACE_RUNS, wsl_path(scratch),
                 timeout=WSL_TIMEOUT_S, script="ifc_baselines_wsl.py")
    with open(scratch / "face-pairs.csv", newline="") as stream:
        found = {(int(row["a_object_id"]), int(row["b_object_id"])) for row in csv.DictReader(stream)}
    check_pairs("Face", found, recorded, cell)
    return result


def pre_edges(path):
    """Unique edges Pierce traces for one dataset, from the .pre header (magic, version, 4 counts, triangles)."""
    with open(path, "rb") as stream:
        return struct.unpack("<IIQQQQQ", stream.read(48))[5]


def record_pierce(bundle_id, directory, manifest, recorded_pairs):
    """Median of 5 rounds over all cells after 3 warm-up rounds, through the demo's live runner."""
    from .ifc_api import live_cell

    jobs = [live_cell(bundle_id, directory, manifest, entry) for entry in manifest["cells"]]
    runner = PierceRunner()
    rounds = []
    try:
        for index in range(PIERCE_WARMUPS + PIERCE_RUNS):
            print(f"  Pierce round {index + 1}/{PIERCE_WARMUPS + PIERCE_RUNS}", flush=True)
            rounds.append(runner.run_ifc_matrix(jobs))
    finally:
        runner.close()
    edges = {discipline: pre_edges(directory / f"{discipline}.pre") for discipline in manifest["elements"]}
    results = []
    for position, cell in enumerate(manifest["cells"]):
        measured = [run[position] for run in rounds[PIERCE_WARMUPS:]]
        for run in measured:
            check_pairs("Pierce", {tuple(pair) for pair in run["pairs"]}, recorded_pairs[position], cell)
        middle = median_run(measured, "queryExecutionMs")
        results.append({
            "medianMs": middle["queryExecutionMs"], "phasesMs": middle["phaseTimingsMs"],
            "runsMs": [run["queryExecutionMs"] for run in measured],
            "edgesTraced": edges[cell["a"]] + edges[cell["b"]], "rawHitCount": middle["rawHitCount"],
        })
    return results


def write_json(path, document):
    pending = path.with_name(path.name + ".tmp")
    pending.write_text(json.dumps(document, separators=(",", ":")), encoding="utf-8")
    pending.replace(path)


def record(bundle_id=None):
    from .ifc_api import matrix_bundle

    bundle_id = bundle_id or json.loads((IFC_ROOT / "building.json").read_text(encoding="utf-8"))["id"]
    directory, manifest = matrix_bundle(bundle_id)
    recorded = [set(struct.iter_unpack("<II", (directory / cell["file"]).read_bytes())) for cell in manifest["cells"]]
    print("Building TOUCH (with work counters) and Face in WSL...", flush=True)
    wsl("build", wsl_path(ROOT / "Pierce/baselines/face"), wsl_path(ROOT / "backend/baseline_counters.patch"),
        timeout=WSL_TIMEOUT_S, script="ifc_baselines_wsl.py")
    wsl("stage", wsl_path(directory), bundle_id, *manifest["elements"], timeout=WSL_TIMEOUT_S, script="ifc_baselines_wsl.py")
    cells, details = [], []
    for cell, pairs in zip(manifest["cells"], recorded):
        print(f"{cell['a']} x {cell['b']}: TOUCH and Face", flush=True)
        with TemporaryDirectory(prefix="pierce-ifc-baselines-") as temporary:
            scratch = Path(temporary)
            tree, probe, touch, detail = record_touch(bundle_id, manifest, cell, pairs, scratch)
            face = record_face(bundle_id, cell, pairs, scratch)
        cells.append({"a": cell["a"], "b": cell["b"], "pairCount": cell["pairCount"], "treeSide": tree,
                      "probeSide": probe, "touch": touch, "face": face})
        details.append(detail)
    print("Pierce on the GPU", flush=True)
    for entry, pierce in zip(cells, record_pierce(bundle_id, directory, manifest, recorded)):
        entry["pierce"] = pierce
    gpu = subprocess.check_output(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], text=True).strip()
    target = directory / "baselines"
    target.mkdir(exist_ok=True)
    for detail in details:
        write_json(target / f"{detail['a']}-{detail['b']}.json", detail)
    write_json(directory / "baselines.json", {
        "bundleId": bundle_id, "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "hardware": {"gpu": gpu, **wsl("hardware", script="ifc_baselines_wsl.py")},
        "method": {
            "pierce": f"Demo live runner: median of {PIERCE_RUNS} rounds over all cells after {PIERCE_WARMUPS} "
                      "warm-up rounds. Complete native query time.",
            "touch": f"Median of {TOUCH_RUNS} runs after one warm-up, in WSL. Query time is finding plus checking "
                     "candidates, as in the paper; building the tree and the per-element triangle trees is "
                     "reported separately. Tree on the discipline with fewer elements.",
            "face": f"Median of {FACE_RUNS} runs after one warm-up, in WSL. Query time without building its "
                    "triangle tree.",
            "verified": "TOUCH, Face and Pierce each returned exactly the bundle's recorded pairs in every cell.",
        },
        "cells": cells,
    })
    print(f"Wrote {directory / 'baselines.json'}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", help="Bundle ID (default: the prepared whole-building bundle)")
    record(parser.parse_args().bundle)
