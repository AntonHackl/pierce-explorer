"""IFC pilot assets and live joins."""
import json
import re
import struct
from bisect import bisect_right
from functools import lru_cache

from typing import Literal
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


@router.get("/current")
def current():
    try:
        pointer = json.loads((IFC_ROOT / "current.json").read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise HTTPException(404, "Prepare an IFC pilot bundle with python -m backend.prepare_ifc.") from error
    return bundle(pointer["id"])[1]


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


@router.get("/{bundle_id}/pairs")
def pairs(bundle_id: str, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
    directory, manifest = bundle(bundle_id)
    total = manifest["pairCount"]
    if offset >= total:
        return {"total": total, "pairs": []}
    with (directory / "pairs.bin").open("rb") as stream:
        stream.seek(offset * 8)
        data = stream.read(min(limit, total - offset) * 8)
    return {"total": total, "pairs": list(struct.iter_unpack("<II", data))}


@lru_cache(maxsize=4)
def ventilation_candidates(manifest_path):
    elements = read_manifest(manifest_path)["elements"]
    ventilation = sorted(elements["ventilation"], key=lambda element: element["bounds"][0][0])
    starts = [element["bounds"][0][0] for element in ventilation]
    result = []
    for structure in elements["structure"]:
        (ax, ay, az), (bx, by, bz) = structure["bounds"]
        overlapping = []
        for element in ventilation[:bisect_right(starts, bx)]:
            (_, y, z), (vx, vy, vz) = element["bounds"]
            if vx >= ax and y <= by and vy >= ay and z <= bz and vz >= az:
                overlapping.append(element["id"])
        result.extend((structure["id"], vent_id) for vent_id in sorted(overlapping))
    return result


@router.get("/{bundle_id}/ventilation/candidates")
def candidates(bundle_id: str, offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=100)):
    directory, manifest = bundle(bundle_id)
    if manifest.get("scope") != "building":
        raise HTTPException(404, "The filter-and-refine walkthrough uses the whole-building bundle.")
    candidates = ventilation_candidates(directory / "manifest.json")
    confirmed = set(struct.iter_unpack("<II", (directory / "pairs.bin").read_bytes()))
    return {"total": len(candidates), "pairs": [
        {"pair": pair, "confirmed": pair in confirmed} for pair in candidates[offset:offset + limit]
    ]}


def electrical_view(directory, generation):
    if not re.fullmatch(r"[a-f0-9]{32}", generation):
        raise HTTPException(404, "Electrical generation not found.")
    try:
        return json.loads((directory / generation / "viewer.json").read_text(encoding="utf-8"))
    except FileNotFoundError as error:
        raise HTTPException(404, "Prepare the electrical viewer geometry again.") from error


def electrical_scene(directory, generation):
    view = electrical_view(directory, generation)
    view["chunks"] = [{**chunk, "file": f"{generation}/{chunk['file']}"} for chunk in view["chunks"]]
    return view


@router.get("/{bundle_id}/electrical")
def electrical_layer(bundle_id: str):
    directory, manifest = bundle(bundle_id)
    if manifest.get("scope") == "building":
        return None  # Building manifests already include the electrical layer.
    try:
        electrical = json.loads((directory / "electrical.json").read_text())
    except FileNotFoundError:
        return None
    return electrical_scene(directory, electrical["generation"])


@router.get("/{bundle_id}/mesh/{generation}/{name}")
def electrical_mesh(bundle_id: str, generation: str, name: str):
    directory, _ = bundle(bundle_id)
    view = electrical_view(directory, generation)
    if name not in {chunk["file"] for chunk in view["chunks"]}:
        raise HTTPException(404, "Electrical mesh chunk not found.")
    return FileResponse(directory / generation / name, media_type="application/octet-stream",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})


@router.post("/{bundle_id}/live/{discipline}")
def live(bundle_id: str, discipline: Literal["ventilation", "electrical"], request: Request):
    directory, manifest = bundle(bundle_id)
    vent = f"ifc-{bundle_id}-ventilation"
    view = None
    if manifest.get("scope") == "building":
        key = f"ifc-{bundle_id}-{discipline}"
        target = directory / f"{discipline}.pre"
        count = len(manifest["elements"][discipline])
    elif discipline == "electrical":
        try:
            electrical = json.loads((directory / "electrical.json").read_text())
        except FileNotFoundError as error:
            raise HTTPException(503, "Prepare the electrical model with backend.prepare_ifc_electrical.") from error
        generation = electrical["generation"]
        view = electrical_scene(directory, generation)
        key = f"ifc-{bundle_id}-electrical-{generation}"
        target = directory / generation / "electrical.pre"
        count = electrical["count"]
    else:
        key = vent
        target = directory / "ventilation.pre"
        count = len(manifest["elements"]["ventilation"])
    structure = directory / "structure.pre"
    if not structure.is_file() or not target.is_file():
        raise HTTPException(503, "Prepared Sixty5 files are missing.")
    try:
        result = request.app.state.pierce_runner.run_ifc(
            key, f"ifc-{bundle_id}-", (structure, target), (len(manifest["elements"]["structure"]), count),
            collect_all_hits=discipline == "electrical" and manifest.get("scope") == "building")
        return {**result, "scene": view}
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error


@router.post("/live/reset")
def reset_live(request: Request):
    try:
        request.app.state.pierce_runner.reset_ifc()
    except DemoError as error:
        raise HTTPException(error.status_code, str(error)) from error
    return {"ok": True}
