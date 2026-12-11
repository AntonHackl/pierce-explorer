"""Recorded sweeps of the What-if presets, so a replay backend can answer POST /api/demo/sweep for them.

`python -m backend.demo_sweeps` starts the backend in this process, warms the demo up and asks the live route
for each preset (the E3 presets: the moved discipline, its axis, 41 offsets from -1 to +1 m) twice: the first
sweep only teaches the backend the counts along the range, so the recorded second one is sized from them
(`sizing.source` "nearest-offset", as any sweep after the first) instead of regrowing its table. It stores each
answer as `<bundle>/sweeps/<stored a>-<stored b>-<moved stored side>-<axis>.json` with the date, the GPU and the
Pierce commit. Replay serves an answer only for exactly the recorded request (same cell, moved side, axis,
range and steps, no masks) and labels it with its recording date. Runs the GPU: only when asked.
"""
import argparse
import json
import shutil
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

SWEEPS_DIR = "sweeps"
# (a, b, moved, axis) in request order: the E3 presets agreed with the data chat on 2026-12-11.
PRESETS = (("structure", "ventilation", "b", "z"), ("structure", "plumbing", "b", "x"),
           ("architecture", "electrical", "b", "y"))
START, STOP, STEPS = -1.0, 1.0, 41


def file_name(cell, moves_stored_a, axis):
    return f"{cell['a']}-{cell['b']}-{'a' if moves_stored_a else 'b'}-{axis}.json"


def find(directory, cell, moves_stored_a, axis, start, stop, steps):
    """The recorded answer for exactly this sweep, or None."""
    path = Path(directory) / SWEEPS_DIR / file_name(cell, moves_stored_a, axis)
    if not path.is_file():
        return None
    recording = json.loads(path.read_text(encoding="utf-8"))
    request = recording["request"]
    if (request["from"], request["to"], request["steps"]) != (start, stop, steps):
        return None
    return recording


def _pierce_commit(root):
    try:
        return subprocess.run(["git", "-C", str(root / "Pierce"), "rev-parse", "HEAD"], capture_output=True,
                              text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def record(force=False):
    from fastapi.testclient import TestClient

    from . import demo_api, demo_query
    from .main import app
    from .runner import ROOT

    bundle_id, directory, manifest, _ = demo_api.demo_bundle()
    target = directory / SWEEPS_DIR
    if target.exists() and not force:
        raise SystemExit(f"{target} exists; pass --force to record again.")
    pending = directory / (SWEEPS_DIR + ".pending")
    shutil.rmtree(pending, ignore_errors=True)
    pending.mkdir()
    with TestClient(app) as client:
        client.post("/api/demo/prepare")
        for _ in range(900):
            state = client.get("/api/demo/state").json()
            if state["state"] in ("ready", "error"):
                break
            time.sleep(0.2)
        if state["state"] != "ready":
            raise SystemExit(f"The demo did not warm up: {state}")
        runner = app.state.pierce_runner
        for a, b, moved, axis in PRESETS:
            request = {"bundleId": bundle_id, "a": {"discipline": a}, "b": {"discipline": b}, "moved": moved,
                       "axis": axis, "from": START, "to": STOP, "steps": STEPS}
            client.post("/api/demo/sweep", json={**request, "source": "live"})  # sizing only, not recorded
            response = client.post("/api/demo/sweep", json={**request, "source": "live"})
            if response.status_code != 200:
                raise SystemExit(f"{a} x {b}: {response.status_code} {response.text}")
            answer = response.json()
            if answer.get("zeroEqualsRecorded") is False:
                raise SystemExit(f"{a} x {b}: the count at offset 0 differs from the recorded pairs.")
            cell, _ = demo_query.stored_cell(manifest, a, b)
            moves_a = demo_query.moves_stored_a(manifest, {"discipline": a}, {"discipline": b}, moved)
            memory = runner.memory if isinstance(runner.memory, dict) else {}
            recording = {**answer, "request": request, "recordedAt": datetime.now(timezone.utc).isoformat(),
                         "device": memory.get("device"), "pierceCommit": _pierce_commit(ROOT)}
            (pending / file_name(cell, moves_a, axis)).write_text(json.dumps(recording, indent=1), encoding="utf-8")
            print(f"{a} x {b}, {b if moved == 'b' else a} along {axis}: {STEPS} offsets in "
                  f"{answer['nativeMs']:.1f} ms, counts {min(answer['counts'])}..{max(answer['counts'])}", flush=True)
    if target.exists():
        shutil.rmtree(target)
    pending.rename(target)
    print(f"Wrote {target}")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--force", action="store_true", help="replace existing recordings")
    record(parser.parse_args(argv).force)


if __name__ == "__main__":
    sys.exit(main())
