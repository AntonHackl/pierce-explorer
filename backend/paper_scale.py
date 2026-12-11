"""Race Pierce against TDBase, Face and TOUCH on the paper's nuclei x vessel data (plan F3, F4).

    python -m backend.paper_scale prepare   # build the baselines in WSL and stage each block there
    python -m backend.paper_scale record    # one session: baselines in WSL, then Pierce on the GPU

The blocks come from backend/prepare_paper_scale.py (F2): k x k x k corners of the 9 x 9 x 9 vessel grid of the
HPI-Pierce/synthetic-nuclei-vessel tiles, with .pre files made by pierce_preprocess --mode dt --generate-grid
--grid-cell-size 200. Side A (mesh1) holds the vessels, as in the paper.

One recorded session measures every system on every block, each measurement after wait_until_quiet (no other
Pierce process on the GPU, no compiler running) and every WSL step under the benchmark lock:
- TDBase: the paper's flags (compressed tiles, LODs 20-100, -g), its result count as it reports it.
- Face and TOUCH: 16 and 32 OpenMP threads; each block keeps the faster median. Their pair sets are read outside
  the timed runs (Face's CSV after its clock stops; TOUCH from one untimed run of the work-counting build).
- Pierce: pierce_worker, driven directly so that every query carries expectedPairCount. A first query gives the
  exact pairs; then a warm-up, PIERCE_RUNS sized queries (median) and a back-to-back loop until the queries' own
  time passes the slowest baseline's median, so "answered N times" is counted. Every sized query must take one
  hash attempt and return the exact count.
- Untimed, separately: pierce_overlap once for its load (read + upload) and BVH build times and its pair file,
  and the device's peak memory while the worker repeats the sized query (nvidia-smi sampled every 20 ms, minus
  the device's use before the worker started).

The gate compares full pair sets: Pierce (worker) = Pierce (CLI) = Face = TOUCH, or the recording fails.
Writes frontend/src/demo/paper-scale.json (the API contract's PaperScale) and keeps partial results in
<paper-scale>/paper-scale.partial.json until the session is complete.
"""
import argparse
import csv
from datetime import datetime, timezone
import json
from pathlib import Path
import statistics
import subprocess
from tempfile import TemporaryDirectory
import threading
import time

from .ifc_baselines import busy, gpu_name, wait_until_quiet
from .ifc_baselines_whatif import RecordingError, Worker
from .prepare_paper_scale import PAPER_SCALE
from .runner import ROOT, pierce_executable
from .scale_experiment import THREAD_OPTIONS, triangles, wsl, wsl_path

RECORDED = ROOT / "frontend/src/demo/paper-scale.json"
PARTIAL = PAPER_SCALE / "paper-scale.partial.json"
POINTS = ("1x1x1", "3x3x3", "5x5x5")
# Offered for a live re-run on the page; 5^3 needs minutes per baseline run and is shown recorded only.
LIVE = ("1x1x1", "3x3x3")
BASELINE_RUNS = 5
TIMEOUT_S = 3600
PIERCE_RUNS = 5
WARMUP_S = 1.0
MEMORY_SAMPLE_S = 3.0


def point_dir(point):
    return PAPER_SCALE / point


def wsl_point(point):
    return f"paper-{point}"


def info(point):
    directory = point_dir(point)
    block = json.loads((PAPER_SCALE / "blocks.json").read_text(encoding="utf-8"))["blocks"][point]
    return {"vessels": block["vessels"]["objects"], "nuclei": block["nuclei"]["objects"],
            "triangles": triangles(directory / "a.pre") + triangles(directory / "b.pre")}


def prepare():
    wsl("build-baselines", wsl_path(ROOT / "Pierce/baselines/face"), timeout=TIMEOUT_S)
    wsl("build", wsl_path(ROOT / "Pierce/baselines/face"), wsl_path(ROOT / "backend/baseline_counters.patch"),
        timeout=TIMEOUT_S, script="ifc_baselines_wsl.py")
    for point in POINTS:
        if not (point_dir(point) / "b.pre").is_file():
            raise SystemExit(f"{point} has no .pre files; run backend.prepare_paper_scale and pierce_preprocess first.")
        print(f"Staging {point}: {wsl('stage-paper', point, wsl_path(point_dir(point)), timeout=TIMEOUT_S)}",
              flush=True)


# ---- baselines (WSL)

def run_baseline(system, point):
    def run(threads=0):
        wait_until_quiet()
        return wsl("run", system, wsl_point(point), BASELINE_RUNS, TIMEOUT_S, threads,
                   timeout=TIMEOUT_S * (BASELINE_RUNS + 2))
    if system == "tdbase":
        return run()
    by_threads = {str(threads): run(threads) for threads in THREAD_OPTIONS}
    measured = {key: result for key, result in by_threads.items() if result["status"] == "measured"}
    if not measured:
        return by_threads[str(THREAD_OPTIONS[-1])]
    threads = min(measured, key=lambda key: measured[key]["medianMs"])
    return {**measured[threads], "threads": int(threads),
            "byThreads": {key: {k: v for k, v in result.items() if k != "pairsRuns"} for key, result in by_threads.items()}}


def read_pairs(path):
    with open(path, newline="") as stream:
        rows = csv.reader(stream)
        next(rows)
        return {(int(a), int(b)) for a, b, *_ in rows}


def baseline_pairs(system, point):
    """Face's or TOUCH's full pair set on a point, written by scale_wsl outside the timed runs."""
    with TemporaryDirectory(prefix="pierce-paper-") as temporary:
        output = Path(temporary) / f"{system}.csv"
        wsl("pairs", system, wsl_point(point), wsl_path(output), timeout=TIMEOUT_S * 2)
        return read_pairs(output)


# ---- Pierce

def cli_point(point):
    """pierce_overlap once (untimed for the race): load and BVH times per side, and its pair file."""
    directory = point_dir(point)
    exe = pierce_executable(ROOT / "Pierce/pierce", "query", "pierce_overlap")
    with TemporaryDirectory(prefix="pierce-paper-") as temporary:
        timing, pairs = Path(temporary) / "q.json", Path(temporary) / "q.csv"
        subprocess.run([str(exe), "--mesh1", directory / "a.pre", "--mesh2", directory / "b.pre",
                        "--ptx", exe.parent / "mesh_overlap_edges.ptx", "--warmup-runs", "0", "--runs", "1",
                        "--output", timing, "--pairs-output", pairs], cwd=temporary, check=True,
                       capture_output=True, timeout=TIMEOUT_S)
        phases = {name.rsplit("_", 1)[0]: value["duration_us"] / 1000
                  for name, value in json.loads(timing.read_text())["phases"].items()}
        found = read_pairs(pairs)
    return found, {
        "readMs": phases["load mesh1"] + phases["load mesh2"],
        "uploadMs": sum(phases[f"upload {side}"] + phases[f"upload {side} edges"] for side in ("mesh1", "mesh2")),
        "bvhMs": phases["build mesh1 index"] + phases["build mesh2 index"],
    }


def worker():
    exe = pierce_executable(ROOT / "Pierce/pierce", "query", "pierce_worker")
    return Worker(exe, Path(exe).parent / "mesh_overlap_edges.ptx", PAPER_SCALE / "worker.log")


# The paper's mode (and pierce_overlap's): the closest hit per edge ray. The IFC cells collect every hit because
# coincident faces can hide a pair there; here the pair-set gate against Face and TOUCH checks the mode.
COLLECT_ALL_HITS = False


def sized(client, handle, exact):
    result, _ = client.query(handle, expectedPairCount=max(exact, 1), collectAllHits=COLLECT_ALL_HITS)
    if result["resultCount"] != exact or result.get("hashAttempts", 1) != 1:
        raise RecordingError(f"Pierce's sized query returned {result['resultCount']} pairs in "
                             f"{result.get('hashAttempts')} attempts (exact {exact}).")
    return result


def pierce_point(point, window_ms):
    """Exact pairs, then sized runs and the back-to-back loop until `window_ms` of query time has passed."""
    directory = point_dir(point)
    client = worker()
    try:
        client.call("status")
        handle = client.load(f"paper-{point}", directory / "a.pre", directory / "b.pre")
        loaded = client.call("status")
        load_ms = client.pair(loaded, handle)["datasetLoadUs"] / 1000
        first, pairs = client.query(handle, includePairs=True, collectAllHits=COLLECT_ALL_HITS)
        exact = len(pairs)
        warm_until = time.perf_counter() + WARMUP_S
        while time.perf_counter() < warm_until:
            sized(client, handle, exact)
        runs = [sized(client, handle, exact) for _ in range(PIERCE_RUNS)]
        completed, native, elapsed = [], [], 0.0
        while True:
            query_ms = sized(client, handle, exact)["queryExecutionUs"] / 1000
            elapsed += query_ms
            if elapsed > window_ms:
                break
            completed.append(round(elapsed, 2))
            native.append(query_ms)
        last = runs[-1]
        explicit = client.pair(client.call("status"), handle)["datasetGpuBytes"] + last["hashTableBytes"] + \
            last["resultBufferBytes"]
    finally:
        client.close()
    return pairs, {
        "medianMs": statistics.median(run["queryExecutionUs"] / 1000 for run in runs),
        "runsMs": [run["queryExecutionUs"] / 1000 for run in runs], "pairs": exact, "status": "measured",
        "firstQuery": {"estimatedPairCount": first["estimatedPairCount"], "hashAttempts": first.get("hashAttempts"),
                       "ms": first["queryExecutionUs"] / 1000},
        "workerLoadMs": load_ms, "explicitGpuBytes": explicit,
    }, {"windowMs": window_ms, "completedMs": completed,
        "queryMedianMs": statistics.median(native) if native else None, "warmupS": WARMUP_S}


def device_used_bytes():
    out = subprocess.check_output(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                                  text=True)
    return int(out.strip().splitlines()[0]) * 1024 * 1024


def peak_memory(point, exact):
    """Device memory in use at its peak while the worker repeats the sized query, minus the use before it started."""
    directory = point_dir(point)
    before = device_used_bytes()
    samples, stop = [], threading.Event()
    sampler = subprocess.Popen(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits",
                                "-lms", "20"], stdout=subprocess.PIPE, text=True)

    def read():
        for line in sampler.stdout:
            if line.strip().isdigit():
                samples.append(int(line) * 1024 * 1024)
            if stop.is_set():
                break
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    client = worker()
    try:
        handle = client.load(f"paper-{point}", directory / "a.pre", directory / "b.pre")
        until = time.perf_counter() + MEMORY_SAMPLE_S
        while time.perf_counter() < until:
            sized(client, handle, exact)
    finally:
        client.close()
        time.sleep(0.2)
        stop.set()
        sampler.kill()
    return {"peakGpuBytes": max(samples) - before, "deviceUsedBeforeBytes": before, "samples": len(samples)}


# ---- session

def save_partial(state):
    PARTIAL.write_text(json.dumps(state, indent=1), encoding="utf-8")


def record():
    if busy(()):
        print("Waiting until the GPU and the compilers are quiet...", flush=True)
    state = json.loads(PARTIAL.read_text(encoding="utf-8")) if PARTIAL.is_file() else {"points": {}}
    for point in POINTS:
        entry = state["points"].setdefault(point, {"id": point, **info(point), "systems": {}})
        for system in ("tdbase", "face", "touch"):
            if system in entry["systems"]:
                continue
            print(f"{point}: {system}", flush=True)
            entry["systems"][system] = run_baseline(system, point)
            if system in ("face", "touch") and entry["systems"][system]["status"] == "measured":
                # Face's CSV is from its last timed run, at the last thread count; the pair set does not depend on it.
                entry.setdefault("pairSets", {})[system] = len(baseline_pairs(system, point))
            save_partial(state)
    gpu = gpu_name()
    for point in POINTS:
        entry = state["points"][point]
        measured = [result["medianMs"] for result in entry["systems"].values() if result.get("status") == "measured"]
        window = max(measured)
        print(f"{point}: Pierce (window {window / 1000:.1f} s)", flush=True)
        wait_until_quiet()
        cli_pairs, cli = cli_point(point)
        wait_until_quiet()
        pairs, pierce, loop = pierce_point(point, window)
        sets = {"pierceCli": cli_pairs}
        for system in ("face", "touch"):
            if entry["systems"][system]["status"] == "measured":
                sets[system] = baseline_pairs(system, point)
        for name, found in sets.items():
            if found != pairs:
                raise RecordingError(f"{point}: {name} differs from Pierce: {len(found - pairs)} extra, "
                                     f"{len(pairs - found)} missing.")
        memory = peak_memory(point, len(pairs))
        for system in ("face", "touch", "tdbase"):
            result = entry["systems"][system]
            if result.get("status") == "measured":
                result["pairs"] = result["pairsRuns"][-1]
        entry.update({"pairs": len(pairs), "pierceLoop": loop, "pierceLoadMs": cli["readMs"] + cli["uploadMs"],
                      "pierceBvhMs": cli["bvhMs"], "pierceCli": cli, "peakGpuBytes": memory["peakGpuBytes"],
                      "memory": memory, "live": point in LIVE, "samePairs": sorted(sets)})
        entry["systems"]["pierce"] = pierce
        save_partial(state)
        print(f"  {len(pairs)} pairs; Pierce {pierce['medianMs']:.2f} ms, {len(loop['completedMs'])} answers in "
              f"{window / 1000:.1f} s; " + ", ".join(f"{s} {r.get('medianMs', r['status'])}" for s, r in
                                                     entry["systems"].items() if s != "pierce"), flush=True)
    output = {
        "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "hardware": {"gpu": gpu, **wsl("hardware")},
        "source": {"dataset": "HPI-Pierce/synthetic-nuclei-vessel (Hugging Face)",
                   "revision": "89d5bcfd3fe6e358c94bf409f12fc029ea4e9ffb",
                   "files": json.loads((PAPER_SCALE / "blocks.json").read_text(encoding="utf-8"))["blocks"],
                   "blocks": "k x k x k corners of the 9 x 9 x 9 vessel grid; each object goes to the grid cell "
                             "holding its box's low corner (backend/prepare_paper_scale.py)."},
        "method": {
            "tdbase": f"Median of {BASELINE_RUNS} runs after one warm-up (3 runs, warm-up kept, when a run exceeds "
                      "10 s), in WSL: compressed tiles, --cn 1, LODs 20-100, -g; index + compute + evaluate. "
                      "Pairs as TDBase reports them.",
            "face": f"Median of {BASELINE_RUNS} runs after one warm-up (as TDBase), in WSL, with "
                    + " and ".join(map(str, THREAD_OPTIONS)) + " threads; the faster is shown. Query time "
                    "without building the triangle tree.",
            "touch": "As Face; query time is TOUCH's own (filter + refine), tree on the vessels.",
            "pierce": f"pierce_worker: median of {PIERCE_RUNS} queries after {WARMUP_S:g} s of warm-up, each sized "
                      "with the exact pair count from a first query (one hash attempt each), closest hit per edge "
                      "ray as in the paper. Complete native query time.",
            "loop": "Pierce repeats the sized query back to back until the queries' own time passes the slowest "
                    "baseline's median; the stopwatch counts each answer when the running sum reaches it.",
            "load": "pierceLoadMs: reading and uploading both .pre files; pierceBvhMs: building both BVHs "
                    "(pierce_overlap's phases, one untimed run).",
            "memory": "peakGpuBytes: the device's memory in use at its peak (nvidia-smi, every 20 ms) while the "
                      "worker repeats the sized query, minus its use before the worker started; a separate "
                      "untimed run. explicitGpuBytes: what the worker allocates itself (datasets, hash table, "
                      "result buffer).",
            "verified": "Pierce's worker, Pierce's CLI, Face and TOUCH returned the same full pair set on every block.",
        },
        "points": [state["points"][point] for point in POINTS],
    }
    RECORDED.write_text(json.dumps(output, indent=1) + "\n", encoding="utf-8")
    PARTIAL.unlink(missing_ok=True)
    print(f"Wrote {RECORDED}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["prepare", "record"])
    {"prepare": prepare, "record": record}[parser.parse_args().command]()
