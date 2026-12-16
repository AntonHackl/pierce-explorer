"""Scale experiment: Pierce against Face, TOUCH, and TDBase along two axes.

    python -m backend.scale_experiment prepare   # generate, preprocess, stage in WSL, pack TDBase tiles
    python -m backend.scale_experiment record    # measure every point; writes the recorded results
    python -m backend.scale_experiment baselines # only re-measure Face, TOUCH, and TDBase (no GPU); then run loop
    python -m backend.scale_experiment pierce    # only re-measure Pierce's CLI medians
    python -m backend.scale_experiment loop      # only re-measure Pierce's back-to-back queries (see measure_loops)

The page shows the recorded results; POST /api/experiments/scale re-runs one point live.
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import sys
from tempfile import TemporaryDirectory

from .paths import demo_dir
from .runner import DemoError, ROOT, PierceRunner, pierce_executable

DATA = demo_dir() / "scale"
RECORDED = ROOT / "frontend/src/scale-experiment.json"
DISTRO = os.environ.get("PIERCE_WSL_DISTRO", "Ubuntu-24.04")
SYSTEMS = ("pierce", "face", "touch", "tdbase")
GRID_CELL_SIZE = 5  # measured sweep on 200k x 200k cubes; also the paper's sphere setting
BASELINE_RUNS = 7  # scale_wsl.SLOW_RUNS (3) when a run exceeds 10 s
# Face and TOUCH run with each OpenMP thread count and keep the faster median. Under WSL on the 32-thread laptop,
# 32 threads win on heavy inputs; on small ones waking all of them costs more than the join (about 15 ms).
THREAD_OPTIONS = (16, 32)
TIMEOUT_S = 300
# Live re-runs skip a system whose recorded median exceeds this and show the recorded value instead.
LIVE_LIMIT_MS = 15_000

POINTS = [
    *({"id": f"cubes-{n // 1000}k", "axis": "objects", "label": f"{n // 1000}k × {n // 1000}k cubes",
       "kind": "cubes", "objects": n, "tdbase": True} for n in (10_000, 50_000, 100_000, 200_000)),
    # TDBase tiles for stages 3-4 are not packed: packing stage 2 alone takes ~9 minutes.
    *({"id": f"spheres-{stage}", "axis": "complexity", "label": f"Stage {stage} spheres",
       "kind": "spheres", "stage": stage, "objects": 500, "tdbase": stage <= 2} for stage in (1, 2, 3, 4)),
]
BY_ID = {point["id"]: point for point in POINTS}


def wsl_path(path):
    path = Path(path).resolve()
    return f"/mnt/{path.drive[0].lower()}/{path.as_posix()[3:]}"


def wsl(*args, timeout=None, script="scale_wsl.py"):
    """Run one command of a WSL-side script in backend/ and return the JSON object it prints last."""
    command = ["wsl.exe", "-d", DISTRO, "--", "python3", wsl_path(ROOT / "backend" / script), *map(str, args)]
    try:
        result = subprocess.run(command, capture_output=True, encoding="utf-8", errors="replace", timeout=timeout)
    except subprocess.TimeoutExpired as error:
        raise DemoError("A WSL baseline exceeded the experiment time limit.", 504) from error
    except OSError as error:
        raise DemoError(f"Cannot start WSL: {error}", 503) from error
    if result.returncode:
        detail = (result.stderr or result.stdout).replace("\0", "").strip()[-600:]
        raise DemoError(f"WSL baseline step failed: {detail}", 503)
    return json.loads(result.stdout.strip().splitlines()[-1])


def run_checked(command, cwd, log):
    with open(log, "w", encoding="utf-8") as output:
        result = subprocess.run([str(c) for c in command], cwd=cwd, stdout=output, stderr=subprocess.STDOUT)
    if result.returncode:
        raise RuntimeError(f"{Path(command[0]).name} failed; see {log}")


def triangles(pre):
    with open(pre, "rb") as stream:
        return int.from_bytes(stream.read(56)[40:48], "little")  # header field totalTriangles


def prepare_point(point, preprocessor):
    directory = DATA / point["id"]
    done = directory / "prepared.json"
    if done.is_file():
        return json.loads(done.read_text())
    directory.mkdir(parents=True, exist_ok=True)
    if point["kind"] == "cubes":
        n = str(point["objects"])
        # Same generator and parameters as the large cube workload (backend/prepare.py), only the count varies.
        run_checked([sys.executable, ROOT / "Pierce/pierce/scripts/generate_cubes_by_selectivity.py",
                     "--num-cubes-a", n, "--num-cubes-b", n, "--min-size", "1", "--max-size", "2",
                     "--selectivity", "0.000025", "--seed", "42", "--streaming-threshold", "0",
                     "--reservoir-size", "100000", "--verify-samples", "100000",
                     "--output-a", directory / "a.obj", "--output-b", directory / "b.obj"], directory, directory / "generate.log")
    else:
        # The paper's mesh-complexity sweep: 500 x 500 tessellated spheres, sizes 1-5, selectivity 0.0005, seed 42.
        templates = ROOT / "Pierce/benchmarks/overlap/data/single_obj_files"
        wsl("generate-spheres", wsl_path(ROOT / "Pierce/pierce/scripts/cpp_generator/generate_spheres"),
            wsl_path(templates / f"Sphere_Stage_{point['stage']}.obj"), wsl_path(directory))
    for side in "ab":
        run_checked([preprocessor, "--dataset", directory / f"{side}.obj", "--output-geometry", directory / f"{side}.pre",
                     "--output-timing", directory / f"{side}-preprocess.json", "--generate-grid",
                     "--grid-cell-size", GRID_CELL_SIZE], directory, directory / f"{side}-preprocess.log")
    wsl("stage", point["id"], wsl_path(directory))
    packed = None
    if point["tdbase"]:
        packed = wsl("pack-tdbase", point["id"], wsl_path(directory), point["objects"])["packedSeconds"]
    for side in "ab":
        (directory / f"{side}.obj").unlink()
    info = {"trianglesPerSide": triangles(directory / "a.pre"), "tdbasePackSeconds": packed}
    done.write_text(json.dumps(info), encoding="utf-8")
    return info


def prepare():
    preprocessor = pierce_executable(ROOT / "Pierce/pierce", "preprocess", "pierce_preprocess")
    wsl("build-baselines", wsl_path(ROOT / "Pierce/baselines/face"))
    for point in POINTS:
        print(f"Preparing {point['id']}...", flush=True)
        print(f"  {prepare_point(point, preprocessor)}", flush=True)


def run_pierce(point):
    """pierce_overlap CLI: 3 warm-ups, 5 runs; query = selectivity estimation + hash query + download."""
    directory = DATA / point["id"]
    if not (directory / "prepared.json").is_file():
        raise DemoError(f"{point['label']} is not prepared. Run python -m backend.scale_experiment prepare.", 503)
    exe = pierce_executable(ROOT / "Pierce/pierce", "query", "pierce_overlap")
    with TemporaryDirectory(prefix="pierce-scale-") as temporary:
        timing, pairs = Path(temporary) / "q.json", Path(temporary) / "q.csv"
        try:
            result = subprocess.run([str(exe), "--mesh1", directory / "a.pre", "--mesh2", directory / "b.pre",
                                     "--ptx", exe.parent / "mesh_overlap_edges.ptx", "--warmup-runs", "3", "--runs", "5",
                                     "--output", timing, "--pairs-output", pairs],
                                    cwd=temporary, capture_output=True, text=True, errors="replace", timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired as error:
            raise DemoError("Pierce exceeded the experiment time limit.", 504) from error
        if result.returncode:
            raise DemoError(f"Pierce exited with code {result.returncode}. {(result.stderr or result.stdout)[-600:]}")
        phases = json.loads(timing.read_text())["phases"]
        runs = [sum(phases[f"{name}_{i}"]["duration_us"] for name in
                    ("selectivity estimation", "execute hash query", "download results")) / 1000 for i in range(1, 6)]
        with pairs.open() as stream:
            count = sum(1 for _ in stream) - 1
    # The CLI writes one pair file for all runs, so Pierce has a single pair count.
    return {"status": "measured", "medianMs": statistics.median(runs), "runsMs": runs, "pairsRuns": [count]}, count


def run_baseline(system, point_id):
    """TDBase once; Face and TOUCH once per THREAD_OPTIONS entry, keeping the faster median and both results."""
    def run(threads=0):
        return wsl("run", system, point_id, BASELINE_RUNS, TIMEOUT_S, threads, timeout=TIMEOUT_S * (BASELINE_RUNS + 2))
    if system == "tdbase":
        return run()
    by_threads = {str(threads): run(threads) for threads in THREAD_OPTIONS}
    measured = {threads: result for threads, result in by_threads.items() if result["status"] == "measured"}
    if not measured:
        return by_threads[str(THREAD_OPTIONS[-1])]
    threads = min(measured, key=lambda key: measured[key]["medianMs"])
    return {**measured[threads], "threads": int(threads),
            "byThreads": {key: {k: v for k, v in result.items() if k != "pairsRuns"} for key, result in by_threads.items()}}


def run_point(point_id, recorded=None):
    """Measure one point. With `recorded`, slow systems keep their recorded result instead of re-running."""
    point = BY_ID.get(point_id)
    if point is None:
        raise DemoError("Unknown scale point.", 422)
    systems, pairs = {}, None
    systems["pierce"], pairs = run_pierce(point)
    for system in SYSTEMS[1:]:
        previous = (recorded or {}).get(system)
        if previous and previous.get("status") == "measured" and previous["medianMs"] > LIVE_LIMIT_MS:
            systems[system] = {**previous, "source": "recorded"}
            continue
        if system == "tdbase" and not point["tdbase"]:
            systems[system] = {"status": "not-prepared"}
            continue
        systems[system] = run_baseline(system, point_id)
    for result in systems.values():
        result.setdefault("source", "live")
    return {"id": point_id, "pairs": pairs, "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "systems": systems}


def live(point_id):
    recorded = {p["id"]: p for p in json.loads(RECORDED.read_text(encoding="utf-8"))["points"]}
    return run_point(point_id, recorded.get(point_id, {}).get("systems"))


LOOP_WARMUP_S = 1.0


def measure_loops(points, save=None):
    """Pierce answers each point's query back to back until the query times add up to the slowest baseline's time.

    Only native query time counts (no worker request or reply), and every query in the sum was run and timed, so
    "while TOUCH answered once, Pierce answered N times" is a measured count, not a ratio of medians. One worker
    (pierce_worker) loads the inputs, runs the loop for LOOP_WARMUP_S so the GPU clock ramps up, then the window.
    """
    runner = PierceRunner()
    try:
        for point in points:
            baselines = [result["medianMs"] for system, result in point["systems"].items()
                         if system != "pierce" and result.get("status") == "measured"]
            if not baselines:
                point.pop("pierceLoop", None)
                continue
            window = max(baselines)
            directory = DATA / point["id"]
            print(f"Pierce back to back on {point['id']} for {window / 1000:.1f} s...", flush=True)
            loop = runner.repeat_query(f"scale-{point['id']}", (directory / "a.pre", directory / "b.pre"),
                                       (point["objects"], point["objects"]), window, LOOP_WARMUP_S)
            if loop["resultCount"] != point["pairs"]:
                raise DemoError(f"{point['id']}: the worker found {loop['resultCount']} pairs, the CLI {point['pairs']}.")
            point["pierceLoop"] = {
                "windowMs": window, "completedMs": [round(value, 2) for value in loop["completedMs"]],
                "queryMedianMs": statistics.median(loop["nativeMs"]) if loop["nativeMs"] else None,
                "warmupS": LOOP_WARMUP_S, "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            print(f"  {len(loop['completedMs'])} answers in {window / 1000:.1f} s", flush=True)
            if save:
                save()
    finally:
        runner.close()


def loop():
    output = json.loads(RECORDED.read_text(encoding="utf-8"))
    output["method"]["loop"] = LOOP_METHOD

    def save():
        RECORDED.write_text(json.dumps(output, indent=1) + "\n", encoding="utf-8")

    measure_loops(output["points"], save)
    print(f"Wrote {RECORDED}")


LOOP_METHOD = (f"Pierce's answer count: pierce_worker runs the query back to back (after {LOOP_WARMUP_S:g} s of the same "
               "loop to warm the GPU up) until the measured query times add up to the slowest baseline's time. Only "
               "query time counts, not the request to the worker; the stopwatch counts each answer when the running "
               "sum reaches it.")


BASELINES_METHOD = (f"Face, TOUCH, TDBase: median of {BASELINE_RUNS} runs after one warm-up (3 runs, warm-up kept, "
                    "when a run exceeds 10 s); query time without index construction. Face and TOUCH run with "
                    + " and ".join(map(str, THREAD_OPTIONS)) + " threads; each point shows the faster. TDBase: "
                    "compressed tiles, index + compute + evaluate. TDBase tiles for the two finest sphere meshes are not packed.")


def baselines():
    """Re-measure only Face, TOUCH, and TDBase on every point (CPU and WSL; no GPU); Pierce's results stay.

    Saves after each point and skips points already measured this way (Face has a thread count), so an
    interrupted run resumes. Run `loop` afterwards: Pierce's answer windows follow the slowest baseline.
    """
    output = json.loads(RECORDED.read_text(encoding="utf-8"))
    output["method"]["baselines"] = BASELINES_METHOD
    for point in output["points"]:
        if point.get("baselinesMeasuredAt") and "threads" in point["systems"]["face"]:
            print(f"Keeping the baselines on {point['id']} from {point['baselinesMeasuredAt']}", flush=True)
            continue
        print(f"Measuring the baselines on {point['id']}...", flush=True)
        for system in SYSTEMS[1:]:
            point["systems"][system] = {**(run_baseline(system, point["id"]) if system != "tdbase" or BY_ID[point["id"]]["tdbase"]
                                           else {"status": "not-prepared"}), "source": "live"}
        point["baselinesMeasuredAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        print(f"  {({k: v.get('medianMs', v['status']) for k, v in point['systems'].items()})}", flush=True)
        RECORDED.write_text(json.dumps(output, indent=1) + "\n", encoding="utf-8")
    print(f"Wrote {RECORDED}")


def pierce():
    """Re-measure only Pierce's CLI medians on every point (GPU); the baselines and answer loops stay.

    Each point's measuredAt becomes the time of this run, and a different pair count stops the run.
    """
    output = json.loads(RECORDED.read_text(encoding="utf-8"))
    for point in output["points"]:
        print(f"Measuring Pierce on {point['id']}...", flush=True)
        result, pairs = run_pierce(BY_ID[point["id"]])
        if pairs != point["pairs"]:
            raise DemoError(f"{point['id']}: Pierce found {pairs} pairs, the recorded run {point['pairs']}.")
        point["systems"]["pierce"] = {**result, "source": "live"}
        point["measuredAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
        print(f"  {result['medianMs']} ms", flush=True)
        RECORDED.write_text(json.dumps(output, indent=1) + "\n", encoding="utf-8")
    output["measuredAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    RECORDED.write_text(json.dumps(output, indent=1) + "\n", encoding="utf-8")
    print(f"Wrote {RECORDED}")


def record():
    gpu = subprocess.check_output(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], text=True).strip()
    points = []
    for point in POINTS:
        print(f"Measuring {point['id']}...", flush=True)
        info = json.loads((DATA / point["id"] / "prepared.json").read_text())
        result = run_point(point["id"])
        points.append({**{k: point[k] for k in ("id", "axis", "label", "objects")}, **info, **result})
        summary = {k: v.get("medianMs", v["status"]) for k, v in result["systems"].items()}
        print(f"  {summary}", flush=True)
    output = {"measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "hardware": {"gpu": gpu, **wsl("hardware")},
              "method": {"pierce": "Median of 5 runs after 3 warm-ups (pierce_overlap CLI); query time is "
                                   "selectivity estimation, hash query, and result download.",
                         "baselines": BASELINES_METHOD,
                         "pairs": "Result pairs per run as each system reports them: Pierce's pair file, Face and "
                                  "TOUCH 'Total Overlaps', TDBase 'results'.",
                         "missing": "Points marked missing were not measured."},
              "points": points}
    measure_loops(points)
    output["method"]["loop"] = LOOP_METHOD
    RECORDED.write_text(json.dumps(output, indent=1) + "\n", encoding="utf-8")
    print(f"Wrote {RECORDED}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=["prepare", "record", "baselines", "pierce", "loop"])
    args = parser.parse_args()
    {"prepare": prepare, "record": record, "baselines": baselines, "pierce": pierce, "loop": loop}[args.command]()
