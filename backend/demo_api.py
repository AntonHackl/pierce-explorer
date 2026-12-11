"""Demo API: the "Ask the building" rule cards over the demo bundle and its fire datasets (plan C3/C5, first slice).

POST /api/demo/rule runs a rule card. With source "replay" the joins come from the bundle's verified pair files;
with "live" the resident worker runs them (warm GPU, median of the timed passes) and the live pairs are compared
with the recorded ones. Every step says whether Pierce or the backend did it.
"""
import json
import re
import time
from functools import lru_cache
from typing import List, Literal, Optional

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict

from . import demo_rules as rules
from .paths import demo_dir
from .prepare_ifc import ATTRIBUTION
from .runner import DemoError

router = APIRouter(prefix="/api/demo")
IFC_ROOT = demo_dir() / "ifc"
LIVE_RUNS = 5
Service = Literal["ventilation", "plumbing", "electrical"]


class RuleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    rule: Literal["through-rated-no-opening", "openings-use"]
    minRating: Literal[20, 30, 60, 120] = 60
    services: List[Service] = list(rules.SERVICES)
    groups: Optional[List[Literal["wall", "slab", "board/cladding"]]] = None
    source: Literal["replay", "live"] = "replay"


@lru_cache(maxsize=4)
def _read(path, stamp):
    return json.loads(path.read_text(encoding="utf-8"))


def read(path):
    try:
        return _read(path, path.stat().st_mtime_ns)
    except FileNotFoundError as error:
        raise HTTPException(503, f"{path.name} is missing. Run python -m backend.prepare_ifc_fire.") from error


def demo_bundle():
    pointer = IFC_ROOT / "demo-building.json"
    if not pointer.is_file():
        raise HTTPException(503, "No demo bundle. Run python -m backend.prepare_ifc_building --include-open.")
    bundle_id = json.loads(pointer.read_text(encoding="utf-8"))["id"]
    if not re.fullmatch(r"[a-f0-9]{32}", bundle_id):
        raise HTTPException(503, "The demo bundle pointer is invalid.")
    directory = IFC_ROOT / "runs" / bundle_id
    return bundle_id, directory, read(directory / "manifest.json"), read(directory / rules.FIRE_DIR / "manifest.json")


@router.get("/building")
def building():
    bundle_id, _, manifest, fire = demo_bundle()
    return {"bundleId": bundle_id, "attribution": ATTRIBUTION, "floors": manifest.get("floors", []),
            "fire": {"ratedElements": sum(len(v) for v in fire["ratings"].values()),
                     "fireDampers": len(fire["fireDampers"]),
                     "skins": len(fire["datasets"]["skins"]["elements"]),
                     "openings": len(fire["datasets"]["openings"]["elements"]),
                     "skinRule": fire["skinRule"]}}


def _cells(fire, request):
    datasets = ("skins", "openings") if request.rule == "through-rated-no-opening" else ("openings",)
    return [cell for cell in fire["cells"] if cell["a"] in datasets and cell["b"] in request.services]


def _live_joins(runner, bundle_id, directory, manifest, fire, cells):
    counts = {**{k: len(v) for k, v in manifest["elements"].items()},
              **{k: len(v["elements"]) for k, v in fire["datasets"].items()}}
    jobs = [(f"fire-{bundle_id}-{c['a']}-{c['b']}", (directory / rules.FIRE_DIR / f"{c['a']}.pre",
                                                     directory / f"{c['b']}.pre"),
             (counts[c["a"]], counts[c["b"]]), c["pairCount"]) for c in cells]
    import numpy as np

    results, warmup = runner.time_ifc_matrix(jobs, LIVE_RUNS)
    joins, metrics = {}, {}
    for cell, result in zip(cells, results):
        joins[(cell["a"], cell["b"])] = np.asarray(result["pairs"], dtype=np.int64).reshape(-1, 2)
        metrics[(cell["a"], cell["b"])] = {
            "queryMs": result["queryExecutionMs"], "runsMs": result["queryRunsMs"],
            "resultCount": result["resultCount"], "hashAttempts": result.get("hashAttempts"),
            "datasetReads": result["datasetReads"], "residentGpuBytes": result["residentGpuBytes"]}
    return joins, metrics, warmup


def _element(manifest, discipline, element_id):
    element = manifest["elements"][discipline][element_id]
    return {"discipline": discipline, "id": element_id, "name": element["name"], "class": element["class"],
            "storey": element.get("storey")}


@router.post("/rule")
def rule(body: RuleRequest, request: Request):
    import numpy as np

    bundle_id, directory, manifest, fire = demo_bundle()
    cells = _cells(fire, body)
    recorded = rules.recorded_joins(directory)
    metrics, warmup = {}, None
    if body.source == "live":
        try:
            joins, metrics, warmup = _live_joins(request.app.state.pierce_runner, bundle_id, directory, manifest,
                                                 fire, cells)
        except DemoError as error:
            raise HTTPException(error.status_code, str(error)) from error
        same = all(np.array_equal(joins[key], recorded[key]) for key in joins)
    else:
        joins, same = {key: recorded[key] for key in ((c["a"], c["b"]) for c in cells)}, True

    started = time.perf_counter()
    if body.rule == "through-rated-no-opening":
        result = rules.r1(fire, joins, min_rating=body.minRating, services=body.services,
                          groups=set(body.groups) if body.groups else None)
    else:
        result = rules.r3(fire, joins, min_rating=body.minRating, services=body.services)
    backend_ms = (time.perf_counter() - started) * 1000

    for step in result["steps"]:
        if step["kind"] == "pierce":
            dataset = "skins" if "skins" in step["label"] else "openings"
            used = [(dataset, s) for s in body.services]
            step["cells"] = [{"a": a, "b": b, **metrics.get((a, b), {})} for a, b in used]
            step["ms"] = sum(metrics[key]["queryMs"] for key in used) if metrics else None
            # The worker has no query-time masks yet (plan A4): each join runs whole, and the backend keeps the
            # pairs inside the masks. Said so in the response instead of presenting a masked query.
            step["masksAppliedBy"] = "backend filter on the whole join"

    if body.rule == "through-rated-no-opening":
        for row in result["rows"]:
            row["service"] = _element(manifest, row["service"]["discipline"], row["service"]["id"])
            row["host"] = _element(manifest, row["host"]["discipline"], row["host"]["id"])
        check = directory / "fire-check.json"
        verifier = None
        if check.is_file():
            expected = rules.verifier_r1(read(check), min_rating=body.minRating, services=body.services,
                                         groups=set(body.groups) if body.groups else None)
            found = [{"service": {"discipline": r["service"]["discipline"], "id": r["service"]["id"]},
                      "host": {"discipline": r["host"]["discipline"], "id": r["host"]["id"]}} for r in result["rows"]]
            verifier = {"source": "fire-check.json", **rules.compare(found, expected)}
        result["verifier"] = verifier
    return {**result, "bundleId": bundle_id, "source": body.source, "livePairsEqualRecorded": same,
            "backendMs": backend_ms, "warmup": warmup}
