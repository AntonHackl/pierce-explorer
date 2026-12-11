"""WSL side of the IFC baseline recording: builds and runs TOUCH and Face on the Sixty5 clash matrix.

Runs under WSL's python3 with the standard library only and prints one JSON object.
Called by backend/ifc_baselines.py; never imported by the FastAPI process.

Both come from one source tree with backend/baseline_counters.patch applied. The patch adds exact work counters
and per-phase timers to TOUCH and a tree-build timer to Face, and leaves both algorithms unchanged. The build lives apart
from the scale experiment's, which keeps the unpatched baselines, in this checkout's own folder under
scale_wsl.CHECKOUT_BUILDS. The staged inputs are shared between checkouts.

Every command except `hardware` holds scale_wsl's benchmark lock while it runs, and builds use at most
scale_wsl.BUILD_JOBS compilers, so checkouts queue instead of sharing the CPU or the VM's memory.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys

from scale_wsl import BUILD_JOBS, CHECKOUT_BUILDS, bench_lock

HOME = Path(os.environ.get("PIERCE_IFC_WSL_HOME", str(Path.home() / "pierce-ifc")))
SOURCE = CHECKOUT_BUILDS / "ifc-face-src"
BUILD = CHECKOUT_BUILDS / "ifc-face-build"
STAMP = BUILD / "source.sha256"
TIMEOUT_S = 900


def lf(path):
    path.write_bytes(path.read_bytes().replace(b"\r\n", b"\n"))


def fingerprint(face_source, patch):
    digest = hashlib.sha256(Path(patch).read_bytes().replace(b"\r\n", b"\n"))
    for path in sorted(Path(face_source).rglob("*")):
        if path.is_file():
            digest.update(path.relative_to(face_source).as_posix().encode())
            digest.update(path.read_bytes().replace(b"\r\n", b"\n"))
    return digest.hexdigest()


def build(face_source, patch):
    """Copy Face/TOUCH, apply the work-counter patch and build. Skipped when sources and patch are unchanged."""
    stamp = fingerprint(face_source, patch)
    binaries = [BUILD / "face_overlap", BUILD / "touch_overlap"]
    if STAMP.is_file() and STAMP.read_text() == stamp and all(path.is_file() for path in binaries):
        return {"built": False}
    shutil.rmtree(SOURCE, ignore_errors=True)
    shutil.copytree(face_source, SOURCE)
    # The Windows checkout may use CRLF; the patch is made against LF sources.
    for name in ("touch_query.cpp", "overlap_query.cpp"):
        lf(SOURCE / "src" / name)
    patch_text = Path(patch).read_bytes().replace(b"\r\n", b"\n")
    result = subprocess.run(["patch", "-p1", "--forward", "--batch"], cwd=SOURCE, input=patch_text, capture_output=True)
    if result.returncode:
        raise SystemExit("Baseline counter patch does not apply: " + (result.stdout + result.stderr).decode(errors="replace")[-800:])
    cmake_lists = SOURCE / "CMakeLists.txt"
    # CMake 3.28 (Ubuntu 24.04) lacks policy CMP0167.
    cmake_lists.write_text(cmake_lists.read_text().replace(
        "cmake_policy(SET CMP0167 NEW)", "if(POLICY CMP0167)\n    cmake_policy(SET CMP0167 NEW)\nendif()"))
    subprocess.run(["cmake", "-S", SOURCE, "-B", BUILD, "-DCMAKE_BUILD_TYPE=Release"], check=True, capture_output=True)
    result = subprocess.run(["cmake", "--build", BUILD, "-j", BUILD_JOBS], capture_output=True, text=True)
    if result.returncode:
        raise SystemExit("Face/TOUCH build failed: " + (result.stdout + result.stderr)[-1500:])
    STAMP.write_text(stamp)
    return {"built": True}


def stage(bundle_dir, bundle_id, *names):
    """Copy the prepared .pre files to WSL's own disk; unchanged files are kept."""
    target = HOME / "data" / bundle_id
    target.mkdir(parents=True, exist_ok=True)
    for name in names:
        source, copy = Path(bundle_dir) / f"{name}.pre", target / f"{name}.pre"
        if not copy.is_file() or copy.stat().st_size != source.stat().st_size:
            shutil.copyfile(source, copy)
    return {"staged": list(names)}


def stage_moved(bundle_id, key, moved_source, moved, fixed):
    """A data folder `key` with a translated copy of `moved` and the staged, unmoved `fixed` (hard-linked)."""
    target = HOME / "data" / key
    shutil.rmtree(target, ignore_errors=True)
    target.mkdir(parents=True)
    shutil.copyfile(moved_source, target / f"{moved}.pre")
    os.link(HOME / "data" / bundle_id / f"{fixed}.pre", target / f"{fixed}.pre")
    return {"staged": [moved, fixed]}


def microseconds(label, text):
    match = re.search(rf"^{label}: (\d+) us", text, re.M)
    if not match:
        raise SystemExit(f"Output lacks '{label}'. Output ends with: {text[-1200:]}")
    return int(match.group(1)) / 1000


def timed(command, runs, parse):
    """One warm-up, then `runs` measured runs. Returns the parsed runs and the last run's output."""
    measured, text = [], ""
    for attempt in range(runs + 1):
        try:
            result = subprocess.run(command, capture_output=True, text=True, errors="replace", timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            raise SystemExit(f"{Path(command[0]).name} exceeded {TIMEOUT_S} s")
        text = result.stdout + result.stderr
        if result.returncode:
            raise SystemExit(f"{Path(command[0]).name} exited with {result.returncode}: {text[-800:]}")
        if attempt:
            measured.append(parse(text))
    return measured, text


def run_touch(bundle_id, tree, probe, runs, out_dir):
    """TOUCH with its tree on `tree` and the other dataset (`probe`) assigned to it."""
    data = HOME / "data" / bundle_id
    prefix = HOME / f"touch-{tree}-{probe}"
    command = [str(BUILD / "touch_overlap"), str(data / f"{tree}.pre"), str(data / f"{probe}.pre"),
               "--work-output", str(prefix)]

    def parse(text):
        return {name: microseconds(label, text) for name, label in (
            ("queryMs", "Query Time"), ("filterMs", "Filter Time"), ("refineMs", "Refine Time"),
            ("treeBuildMs", "Tree Build Time"), ("objectTreesMs", "Object Trees Time"))}

    measured, text = timed(command, runs, parse)
    counters = re.search(r"^Counters: (.*)$", text, re.M)
    if not counters:
        raise SystemExit("TOUCH output lacks work counters; is the patch applied?")
    out_dir = Path(out_dir)
    for kind in ("candidates", "objects"):
        shutil.copyfile(f"{prefix}-{kind}.csv", out_dir / f"touch-{kind}.csv")
    return {"runs": measured, "counters": {key: int(value) for key, value in
                                           (item.split("=") for item in counters.group(1).split())}}


def run_face(bundle_id, a, b, runs, out_dir):
    data = HOME / "data" / bundle_id
    pairs = HOME / f"face-{a}-{b}.csv"
    command = [str(BUILD / "face_overlap"), str(data / f"{a}.pre"), str(data / f"{b}.pre"), "--output-csv", str(pairs)]
    measured, _ = timed(command, runs, lambda text: {"queryMs": microseconds("Query Time", text),
                                                       "treeBuildMs": microseconds("Tree Build Time", text)})
    shutil.copyfile(pairs, Path(out_dir) / "face-pairs.csv")
    queries = [run["queryMs"] for run in measured]
    return {"runsMs": queries, "medianMs": statistics.median(queries),
            "treeBuildRunsMs": [run["treeBuildMs"] for run in measured],
            "treeBuildMedianMs": statistics.median(run["treeBuildMs"] for run in measured)}


def hardware():
    model = next((line.split(":", 1)[1].strip() for line in
                  subprocess.check_output(["lscpu"], text=True).splitlines() if line.startswith("Model name")), "")
    return {"cpu": model, "threads": os.cpu_count()}


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    commands = {
        "build": lambda: build(*args),
        "stage": lambda: stage(*args),
        "stage-moved": lambda: stage_moved(*args),
        "touch": lambda: run_touch(args[0], args[1], args[2], int(args[3]), args[4]),
        "face": lambda: run_face(args[0], args[1], args[2], int(args[3]), args[4]),
    }
    if command == "hardware":
        output = hardware()
    elif command in commands:
        with bench_lock(f"ifc_baselines {command}"):
            output = commands[command]()
    else:
        raise SystemExit(f"unknown command {command}")
    print(json.dumps(output))
