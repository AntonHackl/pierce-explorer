"""IFC pilot assets and live joins over the Sixty5 clash matrix."""
from collections import Counter
import json
import re
import struct
import threading
from functools import lru_cache

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse

from .paths import demo_dir
from .runner import ROOT, DemoError, traced_hits

router = APIRouter(prefix="/api/ifc")
IFC_ROOT = demo_dir() / "ifc"
# backend.ifc_pair_hits: totals per cell in <bundle>/pair-hits.json, one row per pair in <bundle>/pair-hits/<a>-<b>.json.
PAIR_HITS_DIR = "pair-hits"
# Rays that miss are drawn only where they pass within this many metres of the box both elements share.
RAY_MARGIN = 0.25


@lru_cache(maxsize=8)
def read_manifest(path):
    return json.loads(path.read_text(encoding="utf-8"))


def bundle(bundle_id):
    if not re.fullmatch(r"[a-f0-9]{32}", bundle_id):
        raise HTTPException(404, "IFC bundle not found.")
    directory = IFC_ROOT / "runs" / bundle_id
    try:
        manifest = read_manifest(directory / "manifest.json")
    except FileNotFoundError as error:
        raise HTTPException(404, "IFC bundle not found.") from error
    return directory, manifest


def matrix_bundle(bundle_id):
    directory, manifest = bundle(bundle_id)
    if manifest.get("scope") != "building" or not isinstance(manifest.get("cells"), list):
        raise HTTPException(404, "The clash matrix needs the five-discipline building bundle. "
                                 "Run python -m backend.prepare_ifc_building first.")
    return directory, manifest


def cell(manifest, a, b):
    for entry in manifest["cells"]:
        if (entry["a"], entry["b"]) == (a, b):
            return entry
    raise HTTPException(404, f"{a} x {b} is not a cell of the clash matrix.")


@router.get("/building")
def building():
    try:
        pointer = json.loads((IFC_ROOT / "building.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    directory, _ = bundle(pointer["id"])
    # The manifest is ~18 MB of JSON; sending the file skips re-encoding it on every page load.
    return FileResponse(directory / "manifest.json", media_type="application/json", headers={"Cache-Control": "no-cache"})


@router.get("/{bundle_id}/mesh/{name}")
def mesh(bundle_id: str, name: str):
    directory, manifest = bundle(bundle_id)
    if name not in {chunk["file"] for chunk in manifest["chunks"]}:
        raise HTTPException(404, "IFC mesh chunk not found.")
    return FileResponse(directory / name, media_type="application/octet-stream",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})


@router.get("/{bundle_id}/pairs/{a}/{b}")
def pairs(bundle_id: str, a: str, b: str, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=1000)):
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    total = entry["pairCount"]
    if offset >= total:
        return {"total": total, "pairs": []}
    with (directory / entry["file"]).open("rb") as stream:
        stream.seek(offset * 8)
        data = stream.read(min(limit, total - offset) * 8)
    return {"total": total, "pairs": list(struct.iter_unpack("<II", data))}


@router.get("/{bundle_id}/baselines")
def baselines(bundle_id: str):
    """Recorded TOUCH, Face and Pierce times and work totals per cell, or null before the first recording."""
    directory, _ = matrix_bundle(bundle_id)
    path = directory / "baselines.json"
    if not path.is_file():
        return None
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "no-cache"})


@router.get("/{bundle_id}/baselines/{a}/{b}")
def baseline_cell(bundle_id: str, a: str, b: str):
    """TOUCH's work in one cell: per element of the probing discipline and per candidate pair."""
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    path = directory / "baselines" / f"{entry['a']}-{entry['b']}.json"
    if not path.is_file():
        raise HTTPException(404, "TOUCH's work has not been recorded. Run python -m backend.ifc_baselines.")
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "no-cache"})


@router.get("/{bundle_id}/pair-hits")
def pair_hits(bundle_id: str):
    """Pierce's exact hits, rays and duplicates per cell (backend.ifc_pair_hits), or null before the first recording."""
    directory, _ = matrix_bundle(bundle_id)
    path = directory / "pair-hits.json"
    if not path.is_file():
        return None
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "no-cache"})


@router.get("/{bundle_id}/pair-hits/{a}/{b}")
def pair_hits_cell(bundle_id: str, a: str, b: str):
    """One row per pair of the cell: how many hits and rays of each side found it."""
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    path = directory / PAIR_HITS_DIR / f"{entry['a']}-{entry['b']}.json"
    if not path.is_file():
        raise HTTPException(404, "Pierce's hits per pair have not been recorded. Run python -m backend.ifc_pair_hits.")
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "no-cache"})


def _near(ray, low, high):
    """Whether the segment of `ray` [edge, x0, y0, z0, x1, y1, z1] passes through the box low..high."""
    enter, leave = 0.0, 1.0
    for axis in range(3):
        start, delta = ray[1 + axis], ray[4 + axis] - ray[1 + axis]
        if delta == 0:
            if not low[axis] <= start <= high[axis]:
                return False
            continue
        first, second = sorted(((low[axis] - start) / delta, (high[axis] - start) / delta))
        enter, leave = max(enter, first), min(leave, second)
        if enter > leave:
            return False
    return True


@router.post("/{bundle_id}/rays/{a}/{b}/{first}/{second}")
def pair_rays(bundle_id: str, a: str, b: str, first: int, second: int, request: Request):
    """Pierce's rays for one pair, live on the GPU: every ray of both elements that hits the other one, with the
    number of its hits, the rays that miss near the crossing, and every hit point. One untimed pair-hits query (the
    join's rays and BVHs restricted to the two elements); the counts on the page come from the recording.
    It never loads the join: a join that is not on the GPU answers 409, so unloading leaves the next live run cold."""
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    elements = manifest["elements"]
    if not (0 <= first < len(elements[a]) and 0 <= second < len(elements[b])):
        raise HTTPException(422, f"{a} x {b} has no element pair {first}, {second}.")
    try:
        found = request.app.state.pierce_runner.pair_hits(live_cell(bundle_id, directory, manifest, entry), first, second,
                                                          load=False)
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    rays, hits = traced_hits(found)
    bounds = [elements[a][first]["bounds"], elements[b][second]["bounds"]]
    low = [max(box[0][axis] for box in bounds) - RAY_MARGIN for axis in range(3)]
    high = [min(box[1][axis] for box in bounds) + RAY_MARGIN for axis in range(3)]
    counts = {side: Counter(hit["edge"] for hit in hits if hit["from"] == side) for side in ("a", "b")}
    shown = {side: [[*ray, counts[side][ray[0]]] for ray in rays[side] if counts[side][ray[0]] or _near(ray, low, high)]
             for side in ("a", "b")}
    return {"a": a, "b": b, "pair": [first, second], "found": found["found"],
            "traced": {side: len(rays[side]) for side in ("a", "b")}, "rays": shown,
            "hits": [{"from": hit["from"], "edge": hit["edge"], "point": hit["point"]} for hit in hits],
            "hitCount": found["hitCount"], "truncated": found["truncated"], "limit": found["limit"]}


def live_cell(bundle_id, directory, manifest, entry):
    a, b = entry["a"], entry["b"]
    paths = (directory / f"{a}.pre", directory / f"{b}.pre")
    if not all(path.is_file() for path in paths):
        raise HTTPException(503, "Prepared Sixty5 files are missing.")
    # Pierce's grid estimate undershoots joins with large structural elements by up to 27x, and a hash table
    # that is too small makes the trace retry with slow, nearly full probing. The prepared bundle records the
    # exact pair count of every cell, so the live join sizes its table from that instead.
    return (f"ifc-{bundle_id}-{a}-{b}", paths, (len(manifest["elements"][a]), len(manifest["elements"][b])),
            entry.get("pairCount") or None)


@router.post("/{bundle_id}/live/matrix")
def live_matrix(bundle_id: str, request: Request):
    directory, manifest = matrix_bundle(bundle_id)
    jobs = [live_cell(bundle_id, directory, manifest, entry) for entry in manifest["cells"]]
    try:
        results, warmup = request.app.state.pierce_runner.time_ifc_matrix(jobs)
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    warm_job.mark_ready(bundle_id)
    return {"cells": [{"a": entry["a"], "b": entry["b"], **result}
                      for entry, result in zip(manifest["cells"], results)], "warmup": warmup}


@router.post("/{bundle_id}/live/{a}/{b}")
def live(bundle_id: str, a: str, b: str, request: Request):
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    try:
        # The whole matrix warms the GPU up: one small join alone does not raise its clock.
        [result], warmup = request.app.state.pierce_runner.time_ifc_matrix(
            [live_cell(bundle_id, directory, manifest, entry)],
            warmup_jobs=[live_cell(bundle_id, directory, manifest, other) for other in manifest["cells"]])
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    return {"a": a, "b": b, **result, "warmup": warmup}


@router.post("/live/reset")
def reset_live(request: Request):
    try:
        request.app.state.pierce_runner.reset_ifc()
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    warm_job.reset()
    return {"ok": True}


class WarmJob:
    """Loads the matrix onto the GPU and warms the GPU up in the background, so the first live run is not cold.

    States: "cold" (nothing done yet), "warming", "ready", "error". The page disables its run buttons while warming.
    """

    def __init__(self):
        self.guard = threading.Lock()
        self.state = {"state": "cold", "bundleId": None, "error": None}

    def snapshot(self, bundle_id):
        with self.guard:
            if self.state["bundleId"] == bundle_id:
                return dict(self.state)
            return {"state": "cold", "bundleId": bundle_id, "error": None}

    def mark_ready(self, bundle_id):
        with self.guard:
            if self.state["state"] != "warming":
                self.state = {"state": "ready", "bundleId": bundle_id, "error": None}

    def reset(self):
        with self.guard:
            if self.state["state"] != "warming":
                self.state = {"state": "cold", "bundleId": None, "error": None}

    def start(self, bundle_id, runner, jobs):
        with self.guard:
            if self.state["bundleId"] == bundle_id and self.state["state"] in ("warming", "ready"):
                return dict(self.state)
            self.state = {"state": "warming", "bundleId": bundle_id, "error": None}

        def work():
            state, error = "ready", None
            try:
                runner.time_ifc_matrix(jobs, runs=0)
            except DemoError as failure:
                # Busy means another run or a memory measurement holds the GPU; that run warms up on its own.
                state, error = ("cold", None) if failure.status_code == 409 else ("error", str(failure))
            except Exception as failure:  # noqa: BLE001 - the page must never wait on a dead job
                state, error = "error", f"Unexpected failure: {failure}"
            with self.guard:
                self.state = {"state": state, "bundleId": bundle_id, "error": error}

        threading.Thread(target=work, daemon=True, name="ifc-warmup").start()
        return self.snapshot(bundle_id)


warm_job = WarmJob()


@router.get("/{bundle_id}/live/state")
def live_state(bundle_id: str):
    matrix_bundle(bundle_id)
    return warm_job.snapshot(bundle_id)


@router.post("/{bundle_id}/live/prepare")
def prepare_live(bundle_id: str, request: Request):
    directory, manifest = matrix_bundle(bundle_id)
    jobs = [live_cell(bundle_id, directory, manifest, entry) for entry in manifest["cells"]]
    return warm_job.start(bundle_id, request.app.state.pierce_runner, jobs)


class MemoryJob:
    """At most one background memory measurement; it holds the runner lock so no live run disturbs it."""

    def __init__(self):
        self.guard = threading.Lock()
        self.state = {"running": False, "bundleId": None, "step": 0, "total": 0, "label": "", "error": None}

    def snapshot(self, bundle_id):
        with self.guard:
            return dict(self.state) if self.state["bundleId"] == bundle_id else {
                "running": False, "bundleId": bundle_id, "step": 0, "total": 0, "label": "", "error": None}

    def update(self, **fields):
        with self.guard:
            self.state.update(fields)


memory_job = MemoryJob()


def read_measurement(directory):
    try:
        return json.loads((directory / "memory.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None


@router.get("/{bundle_id}/memory")
def memory(bundle_id: str):
    directory, _ = matrix_bundle(bundle_id)
    return {"measurement": read_measurement(directory), "job": memory_job.snapshot(bundle_id)}


@router.post("/{bundle_id}/memory/measure", status_code=202)
def measure_memory(bundle_id: str, request: Request):
    matrix_bundle(bundle_id)
    from .ifc_memory_profile import MeasurementError, measure

    runner = request.app.state.pierce_runner
    with memory_job.guard:
        if memory_job.state["running"]:
            raise HTTPException(409, "A memory measurement is already running.")
        if not runner.lock.acquire(blocking=False):
            raise HTTPException(409, "Pierce is busy. Wait for the current operation to finish.")
        memory_job.state = {"running": True, "bundleId": bundle_id, "step": 0, "total": 0,
                            "label": "Starting", "error": None}

    def work():
        error = None
        try:
            measure(bundle_id, progress=lambda step, total, label: memory_job.update(step=step, total=total, label=label))
        except (MeasurementError, OSError, ValueError, KeyError) as failure:
            error = str(failure)
        except Exception as failure:  # noqa: BLE001 - the job must always release the runner lock
            error = f"Unexpected failure: {failure}"
        finally:
            runner.lock.release()
            memory_job.update(running=False, error=error, label="")

    threading.Thread(target=work, daemon=True, name="ifc-memory").start()
    return memory_job.snapshot(bundle_id)
