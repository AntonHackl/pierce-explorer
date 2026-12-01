"""IFC pilot assets and live joins over the Sixty5 clash matrix."""
import json
import re
import struct
from functools import lru_cache

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import FileResponse

from .runner import ROOT, DemoError

router = APIRouter(prefix="/api/ifc")
IFC_ROOT = ROOT / ".demo" / "ifc"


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
    return bundle(pointer["id"])[1]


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
    return (f"ifc-{bundle_id}-{a}-{b}", paths, (len(manifest["elements"][a]), len(manifest["elements"][b])))


@router.post("/{bundle_id}/live/matrix")
def live_matrix(bundle_id: str, request: Request):
    directory, manifest = matrix_bundle(bundle_id)
    jobs = [live_cell(bundle_id, directory, manifest, entry) for entry in manifest["cells"]]
    try:
        results = request.app.state.pierce_runner.run_ifc_matrix(jobs)
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    return {"cells": [{"a": entry["a"], "b": entry["b"], **result}
                      for entry, result in zip(manifest["cells"], results)]}


@router.post("/{bundle_id}/live/{a}/{b}")
def live(bundle_id: str, a: str, b: str, request: Request):
    directory, manifest = matrix_bundle(bundle_id)
    entry = cell(manifest, a, b)
    try:
        [result] = request.app.state.pierce_runner.run_ifc_matrix([live_cell(bundle_id, directory, manifest, entry)])
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    return {"a": a, "b": b, **result}


@router.post("/live/reset")
def reset_live(request: Request):
    try:
        request.app.state.pierce_runner.reset_ifc()
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    return {"ok": True}
