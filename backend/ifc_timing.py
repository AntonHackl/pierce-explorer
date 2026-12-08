"""Record the query times of the Sixty5 clash matrix for the IFC pilot page.

Runs the matrix in a fresh worker: one cold run that reads, uploads and indexes the five datasets, then
exactly what "Run all joins" does: untimed warm-up passes until the GPU clock has settled, then `--runs`
timed passes. The pairs must equal the pairs recorded in the bundle. Each cell keeps the native query time
of every timed pass and their median.

Usage: python -m backend.ifc_timing [--runs 5]

Writes frontend/src/ifc-timing.json, which the page shows until a live run replaces it.
"""
import argparse
from datetime import datetime, timezone
import json
import struct
import subprocess
import time

from .ifc_api import IFC_ROOT, live_cell, matrix_bundle
from .runner import ROOT, PierceRunner

RECORDED = ROOT / "frontend/src/ifc-timing.json"


def check_pairs(results, cells, directory):
    for cell, result in zip(cells, results):
        expected = sorted(struct.iter_unpack("<II", (directory / cell["file"]).read_bytes()))
        if [tuple(pair) for pair in result["pairs"]] != expected:
            raise SystemExit(f"{cell['a']} x {cell['b']}: live pairs differ from the recorded bundle.")
    return [{"a": cell["a"], "b": cell["b"], **{k: v for k, v in result.items() if k != "pairs"}}
            for cell, result in zip(cells, results)]


def record(runs):
    bundle_id = json.loads((IFC_ROOT / "building.json").read_text(encoding="utf-8"))["id"]
    directory, manifest = matrix_bundle(bundle_id)
    cells = manifest["cells"]
    jobs = [live_cell(bundle_id, directory, manifest, cell) for cell in cells]
    runner = PierceRunner()
    try:
        print("Cold run (loads the five datasets)...", flush=True)
        started = time.perf_counter()
        cold = check_pairs(runner.run_ifc_matrix(jobs), cells, directory)
        cold_wall = (time.perf_counter() - started) * 1000
        print(f"Warm-up, then {runs} timed runs...", flush=True)
        started = time.perf_counter()
        results, warmup = runner.time_ifc_matrix(jobs, runs)
        warm_wall = (time.perf_counter() - started) * 1000
        warm_cells = check_pairs(results, cells, directory)
    finally:
        runner.close()
    gpu = subprocess.check_output(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], text=True).strip()
    return {
        "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "bundleId": bundle_id,
        "gpu": gpu,
        "method": f"A fresh worker runs the whole matrix once cold, then warms the GPU up and times {runs} runs, as "
                  "“Run all joins” does. Each cell shows the median native query time of the timed runs; the other "
                  "metrics come from the last one.",
        "cold": {"cells": cold, "wallMs": cold_wall},
        "warm": {"cells": warm_cells, "wallMs": warm_wall, "runs": runs, "warmup": warmup},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--runs", type=int, default=5)
    result = record(parser.parse_args().runs)
    RECORDED.write_text(json.dumps(result, indent=1) + "\n", encoding="utf-8", newline="\n")
    for cell in result["warm"]["cells"]:
        print(f"  {cell['a']} x {cell['b']}: {cell['resultCount']} pairs, {cell['queryExecutionMs']:.2f} ms")
    print(f"Wrote {RECORDED}")
