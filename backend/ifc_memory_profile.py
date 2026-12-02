"""Measure GPU and host memory of the Sixty5 clash matrix in fresh, pair-verified worker processes.

Every run starts its own `pierce_worker --profile-memory`, loads the matrix exactly as the demo does and
queries every cell. Two kinds of numbers come out:

* Exact allocation sizes: the bytes Pierce passes to cudaMalloc for every buffer. They must be identical
  in every run; a difference fails the measurement.
* Measured device and host memory: free-memory snapshots the worker takes before and after each
  allocation, a 10 ms nvidia-smi sampler and the process peak working set. These vary a little between
  runs, so the result keeps the median and the range.

A second mode gives every cell its own copy of both datasets (`--no-share`), so the saving from sharing
is measured instead of calculated.

Usage: python -m backend.ifc_memory_profile [--bundle ID] [--runs 5] [--record]

--record also replaces frontend/src/ifc-memory.json, the measurement the page shows right after loading.
"""
import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import queue
import threading
from pathlib import Path
from statistics import median
import struct
import subprocess
import tempfile

from .paths import demo_dir
from .runner import ROOT, PierceRunner

IFC_ROOT = demo_dir() / "ifc"
GPU = ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"]
MIB = 2 ** 20
COMPONENTS = ("vertexBytes", "indexBytes", "triangleObjectBytes", "edgeEndpointBytes", "edgeObjectBytes",
              "bvhBytes", "bvhBuildScratchBytes", "allocatedBytes")
CELL_BUFFERS = ("estimationScratchBytes", "hashTableBytes", "statsBytes", "resultBufferBytes", "hashAttempts")
STAGES = {
    "dataset_upload": "mesh upload", "mesh_uploaded": "mesh upload", "bvh_build": "BVH build",
    "bvh_build_allocated": "BVH build", "bvh_built": "BVH build", "edge_upload": "edge upload",
    "edges_uploaded": "edge upload",
}


class MeasurementError(RuntimeError):
    pass


def gpu_used_mib():
    output = subprocess.check_output(GPU, text=True).strip().splitlines()
    return int(output[0])


def stats(values):
    return {"median": median(values), "min": min(values), "max": max(values)}


def recorded_pairs(directory, cell):
    return sorted(struct.iter_unpack("<II", (directory / cell["file"]).read_bytes()))


class Worker:
    # One load or query of the largest Sixty5 cell takes about a second; a reply this late means a hung worker.
    TIMEOUT = 120

    def __init__(self, args, log_path):
        self.log = log_path.open("w", encoding="utf-8")
        self.process = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.log,
                                        text=True, encoding="utf-8")
        self.count = 0
        self.lines = queue.Queue()
        threading.Thread(target=self._read, daemon=True).start()

    def _read(self):
        for line in self.process.stdout:
            self.lines.put(line)
        self.lines.put("")

    def send(self, command, **arguments):
        self.count += 1
        request = {"version": 3, "id": str(self.count), "command": command, **arguments}
        self.process.stdin.write(json.dumps(request) + "\n")
        self.process.stdin.flush()
        try:
            line = self.lines.get(timeout=self.TIMEOUT)
        except queue.Empty as error:
            self.process.kill()
            raise MeasurementError(f"Worker did not answer {command} within {self.TIMEOUT} s.") from error
        if not line:
            raise MeasurementError(f"Worker exited during {command}. See {self.log.name}.")
        response = json.loads(line)
        if not response.get("ok"):
            code = response.get("code")
            raise MeasurementError(response.get("error", "Worker error") + (f" ({code})" if code else ""))
        return response["data"]

    def close(self):
        try:
            if self.process.poll() is None:
                self.send("shutdown")
                self.process.wait(timeout=10)
        except (MeasurementError, OSError, subprocess.TimeoutExpired, ValueError):
            pass
        finally:
            if self.process.poll() is None:
                self.process.kill()
                self.process.wait()
            self.log.close()


def one_run(directory, manifest, mode, folder, index, worker_args):
    """One fresh worker: init, then load and query every cell in matrix order."""
    tag = folder / f"{mode}-{index}"
    idle = gpu_used_mib()
    with tag.with_suffix(".gpu.csv").open("w") as samples:
        sampler = subprocess.Popen([*GPU, "-lms", "10"], stdout=samples)
        worker = Worker([*worker_args, *(["--no-share"] if mode == "separate" else [])], tag.with_suffix(".stderr.log"))
        try:
            init = worker.send("init")
            init_used = gpu_used_mib()
            free = init["memory"]["freeBytes"]
            start_free = lowest = free
            low_stage = "runtime"
            by_serial = {}
            cells = []
            for cell in manifest["cells"]:
                a, b = cell["a"], cell["b"]
                label = a + " × " + b
                loaded = worker.send("load", key=f"{a}-{b}", mesh1=str(directory / f"{a}.pre"),
                                     mesh2=str(directory / f"{b}.pre"))
                # Split the load into datasets: each one starts at its own dataset_upload check.
                points = loaded["checkpoints"]
                starts = [i for i, point in enumerate(points) if point["stage"] == "dataset_upload"]
                seen = {serial for previous in cells for serial in previous["newDatasets"]}
                new_serials = sorted(d["serial"] for d in loaded["datasets"] if d["serial"] not in seen)
                if len(starts) != len(new_serials) or (starts and starts[0] != 0):
                    raise MeasurementError(f"{label}: {len(starts)} uploads for {len(new_serials)} new datasets.")
                datasets = {d["serial"]: d for d in loaded["datasets"]}
                for serial, begin, end in zip(new_serials, starts, starts[1:] + [len(points)]):
                    segment = points[begin:end]
                    if segment[-1]["stage"] != "edges_uploaded":
                        raise MeasurementError(f"{label}: dataset load ended at {segment[-1]['stage']}.")
                    dataset = datasets[serial]
                    discipline = Path(dataset["path"]).stem
                    before = segment[0]["memory"]["freeBytes"]
                    low_point = min(segment, key=lambda point: point["memory"]["freeBytes"])
                    low = low_point["memory"]["freeBytes"]
                    if low < lowest:
                        lowest, low_stage = low, f"the {discipline} {STAGES.get(low_point['stage'], low_point['stage'])}"
                    by_serial[serial] = {
                        **{key: dataset[key] for key in COMPONENTS}, "serial": serial, "discipline": discipline,
                        "deviceBytes": before - segment[-1]["memory"]["freeBytes"],
                        "devicePeakBytes": before - low, "loadMs": dataset["loadUs"] / 1000,
                    }
                free = loaded["memory"]["freeBytes"]
                handle = next(pair["pairHandle"] for pair in loaded["pairs"] if pair["key"] == f"{a}-{b}")
                queried = worker.send("query", pairHandle=handle, includePairs=True, collectAllHits=True)
                result = next(pair for pair in queried["pairs"] if pair["key"] == f"{a}-{b}")["lastResult"]
                if sorted(map(tuple, queried["resultPairs"])) != recorded_pairs(directory, cell):
                    raise MeasurementError(f"{label}: live pairs differ from the recorded run.")
                query_low = min([free, *(point["memory"]["freeBytes"] for point in queried["checkpoints"])])
                if query_low < lowest:
                    lowest, low_stage = query_low, f"the {label} query"
                cells.append({"a": a, "b": b, "pairCount": result["resultCount"],
                              "newDatasets": new_serials, "queryMs": result["queryExecutionUs"] / 1000,
                              **{key: result[key] for key in CELL_BUFFERS},
                              "deviceTransientBytes": free - query_low,
                              "deviceResidualBytes": free - queried["memory"]["freeBytes"]})
                free = queried["memory"]["freeBytes"]
            final = worker.send("status")
        finally:
            worker.close()
            sampler.terminate()
            sampler.wait()
    sampled = [int(line) for line in tag.with_suffix(".gpu.csv").read_text().splitlines() if line.strip().isdigit()]
    if not sampled:
        raise MeasurementError("nvidia-smi captured no samples.")
    return {
        "mode": mode, "device": init["memory"]["device"], "totalBytes": init["memory"]["totalBytes"],
        "launcherBytes": init["runtimeGpuBytes"], "runtimeDeviceBytes": (init_used - idle) * MIB,
        "datasets": [by_serial[serial] for serial in sorted(by_serial)], "cells": cells,
        "residentBytes": final["datasetGpuBytes"], "datasetReads": final["datasetReads"],
        "deviceResidentBytes": start_free - final["memory"]["freeBytes"],
        "devicePeakBytes": start_free - lowest, "peakStage": low_stage,
        "sampledPeakAboveIdleBytes": (max(sampled) - idle) * MIB,
        "hostPeakBytes": final["hostMemory"]["peakBytes"],
    }


def same_exact(runs, pick, what):
    values = [pick(run) for run in runs]
    if any(value != values[0] for value in values[1:]):
        raise MeasurementError(f"Exact {what} differed between runs; the measurement is not reproducible.")
    return values[0]


def summarize(runs):
    exact_datasets = same_exact(runs, lambda run: [{key: d[key] for key in ("discipline", *COMPONENTS)}
                                                   for d in run["datasets"]], "dataset sizes")
    exact_cells = same_exact(runs, lambda run: [{key: c[key] for key in ("a", "b", "pairCount", "newDatasets",
                                                                          *CELL_BUFFERS)} for c in run["cells"]],
                             "query buffer sizes")
    first = runs[0]
    summary = {
        "runs": len(runs), "residentBytes": same_exact(runs, lambda run: run["residentBytes"], "resident bytes"),
        "datasetLoads": same_exact(runs, lambda run: run["datasetReads"], "dataset loads"),
        "launcherBytes": same_exact(runs, lambda run: run["launcherBytes"], "launcher bytes"),
        "runtimeDeviceBytes": stats([run["runtimeDeviceBytes"] for run in runs]),
        "deviceResidentBytes": stats([run["deviceResidentBytes"] for run in runs]),
        "devicePeakBytes": stats([run["devicePeakBytes"] for run in runs]),
        "peakStage": Counter(run["peakStage"] for run in runs).most_common(1)[0][0],
        "sampledPeakAboveIdleBytes": stats([run["sampledPeakAboveIdleBytes"] for run in runs]),
        "hostPeakBytes": stats([run["hostPeakBytes"] for run in runs]),
        "datasets": [{**exact, "deviceBytes": stats([run["datasets"][i]["deviceBytes"] for run in runs]),
                      "devicePeakBytes": stats([run["datasets"][i]["devicePeakBytes"] for run in runs]),
                      "loadMs": stats([run["datasets"][i]["loadMs"] for run in runs])}
                     for i, exact in enumerate(exact_datasets)],
        "cells": [{**exact, "deviceTransientBytes": stats([run["cells"][i]["deviceTransientBytes"] for run in runs]),
                   "queryMs": stats([run["cells"][i]["queryMs"] for run in runs])}
                  for i, exact in enumerate(exact_cells)],
    }
    return first["device"], first["totalBytes"], summary


def measure(bundle_id=None, runs=5, progress=lambda step, total, label: None):
    if bundle_id is None:
        bundle_id = json.loads((IFC_ROOT / "building.json").read_text(encoding="utf-8"))["id"]
    directory = IFC_ROOT / "runs" / bundle_id
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    if manifest.get("scope") != "building" or not isinstance(manifest.get("cells"), list):
        raise MeasurementError("The memory measurement needs the five-discipline building bundle.")
    runner = PierceRunner()
    ptx = runner.ptx_path()
    if not runner.executable.is_file() or ptx is None:
        raise MeasurementError("pierce_worker or its PTX is missing. Rebuild Pierce query.")
    worker_args = [str(runner.executable), "--ptx", str(ptx), "--profile-memory"]
    (directory / "memory").mkdir(exist_ok=True)
    folder = Path(tempfile.mkdtemp(prefix="run-", dir=directory / "memory"))
    results = {"shared": [], "separate": []}
    errors = {}
    total, step = 2 * runs, 0
    # Alternate the modes so drift on the device affects both equally.
    for index in range(runs):
        for mode in ("shared", "separate") if index % 2 == 0 else ("separate", "shared"):
            step += 1
            progress(step, total, f"{'Shared' if mode == 'shared' else 'One copy per join'} · run {index + 1} of {runs}")
            if mode in errors:
                continue
            try:
                results[mode].append(one_run(directory, manifest, mode, folder, index, worker_args))
            except MeasurementError as error:
                if mode == "shared":
                    raise
                # Running out of GPU memory without sharing is itself a result worth showing.
                errors[mode] = str(error)
    device, total_bytes, shared = summarize(results["shared"])
    separate = summarize(results["separate"])[2] if results["separate"] else {"error": errors.get("separate")}
    if "datasets" in separate:
        exact = {d["discipline"]: {key: d[key] for key in COMPONENTS} for d in shared["datasets"]}
        for dataset in separate["datasets"]:
            if {key: dataset[key] for key in COMPONENTS} != exact[dataset["discipline"]]:
                raise MeasurementError(f"{dataset['discipline']} sizes differ between shared and separate copies.")
    document = {
        "version": 1, "bundleId": bundle_id, "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "device": device, "deviceTotalBytes": total_bytes, "engine": "pierce_worker (Windows)",
        "runs": runs, "verified": True, "shared": shared, "separate": separate, "folder": folder.name,
    }
    (folder / "runs.json").write_text(json.dumps(results, indent=1), encoding="utf-8")
    pending = directory / "memory.json.tmp"
    pending.write_text(json.dumps(document, indent=1), encoding="utf-8")
    pending.replace(directory / "memory.json")
    return document


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", help="Bundle ID (default: the current building)")
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--progress-json", action="store_true", help="Print progress as JSON lines")
    parser.add_argument("--record", action="store_true",
                        help="Also ship the result as the page's recorded measurement (frontend/src/ifc-memory.json)")
    args = parser.parse_args()

    def report(step, total, label):
        if args.progress_json:
            print(json.dumps({"step": step, "total": total, "label": label}), flush=True)
        else:
            print(f"[{step}/{total}] {label.replace('·', '-').replace('×', 'x')}", flush=True)

    try:
        result = measure(args.bundle, args.runs, report)
    except MeasurementError as error:
        if args.progress_json:
            print(json.dumps({"error": str(error)}), flush=True)
        raise SystemExit(f"Memory measurement failed: {error}")
    if args.record:
        recorded = {key: value for key, value in result.items() if key != "folder"}
        (ROOT / "frontend/src/ifc-memory.json").write_text(
            json.dumps(recorded, indent=1, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")
    if args.progress_json:
        print(json.dumps({"done": True}), flush=True)
    else:
        shared = result["shared"]
        print(f"Resident {shared['residentBytes'] / MIB:.1f} MiB exact, "
              f"{shared['deviceResidentBytes']['median'] / MIB:.1f} MiB on the device (median)")
