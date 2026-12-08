"""IFC pilot assets and live joins over the Sixty5 clash matrix."""
import json
import re
import struct
import threading
from functools import lru_cache

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse

from .paths import demo_dir
from .runner import ROOT, DemoError

router = APIRouter(prefix="/api/ifc")
IFC_ROOT = demo_dir() / "ifc"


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


def read_pairs(directory, entry):
    return list(struct.iter_unpack("<II", (directory / entry["file"]).read_bytes()))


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


@lru_cache(maxsize=16)
def box_candidates(manifest_path, a, b):
    """All (a, b) element pairs whose bounding boxes overlap, found with a sweep along x."""
    elements = read_manifest(manifest_path)["elements"]
    events = sorted([(e["bounds"][0][0], 0, side, e) for side, key in ((0, a), (1, b)) for e in elements[key]],
                    key=lambda event: (event[0], event[1]))
    active, result = ({}, {}), []
    for _, _, side, element in events:
        x_low = element["bounds"][0][0]
        other = active[1 - side]
        for key in [key for key, item in other.items() if item["bounds"][1][0] < x_low]:
            del other[key]
        (_, y0, z0), (_, y1, z1) = element["bounds"]
        for item in other.values():
            (_, oy0, oz0), (_, oy1, oz1) = item["bounds"]
            if oy0 <= y1 and y0 <= oy1 and oz0 <= z1 and z0 <= oz1:
                result.append((element["id"], item["id"]) if side == 0 else (item["id"], element["id"]))
        active[side][element["id"]] = element
    return sorted(result)


@router.get("/{bundle_id}/candidates/{a}/{b}")
def candidates(bundle_id: str, a: str, b: str, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=1000)):
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    found = box_candidates(directory / "manifest.json", a, b)
    confirmed = set(read_pairs(directory, entry))
    return {"total": len(found), "pairs": [
        {"pair": pair, "confirmed": pair in confirmed} for pair in found[offset:offset + limit]
    ]}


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
