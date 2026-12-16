"""Demo API over the demo bundle and its fire datasets (plan C3). Its contract is frontend/src/demo/api.ts.

Assets: GET /building (summary), /manifest (the bundle manifest), /fire (the fire manifest), /fire/mesh/{name},
/what-if/baselines (the recorded What-if baselines), /touch/{discipline}/{id}/{service} (TOUCH's recorded candidates
against one element).
Questions: POST /rule runs a rule card (C5), POST /query a free overlap query between two disciplines (C2),
POST /passage-hits the rays that find one passage of the Fire check.

Every question can be answered from recordings ("replay": the bundle's verified pair files and the recorded
direction runs, no GPU) or by the resident worker ("live": warm GPU, median of the timed passes, live pairs
compared with the recorded ones). PIERCE_DEMO_SOURCE=replay forces replay for the whole backend. Each response
says which one answered, and every step says whether Pierce or the backend did it.

Errors are {"detail": text, "code": "busy" | "memory_budget_exceeded" | "not_available" | "stale_bundle" | null}.
"""
import gc
import json
import os
import re
import time
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import List, Literal, Optional

from fastapi import APIRouter, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.routing import APIRoute
from pydantic import BaseModel, ConfigDict, Field

from . import demo_containment, demo_query, demo_recordings as recordings, demo_rules as rules, demo_sweeps
from .demo_directions import flags_for, load_flags, recording as direction_recording
from .paths import demo_dir
from .prepare_ifc import ATTRIBUTION
from .ifc_api import WarmJob
from .runner import ROOT, DemoError

IFC_ROOT = demo_dir() / "ifc"
# The paper's nuclei x vessel blocks (plan F2: <block>/a.pre vessels, b.pre nuclei, blocks.json) and the recorded race
# (plan F4), which the page imports. Only the 1^3 and 3^3 blocks run live; 5^3 is shown recorded only.
PAPER_SCALE_ROOT = demo_dir() / "paper-scale"
PAPER_SCALE_RECORDED = ROOT / "frontend" / "src" / "demo" / "paper-scale.json"
PAPER_SCALE_WARMUP_S = 1.0
LIVE_RUNS = 5
# A sweep runs this many times and reports the run with the median time; its counts must agree across runs.
SWEEP_RUNS = 3
# Recorded /pair-hits answers (one JSON per pair, in the stored cell's order), written by a live run with record=true.
PAIR_HITS_DIR = "pair-hits"
# Recorded /passage-hits answers (one JSON per service and host), written the same way.
PASSAGE_HITS_DIR = "passage-hits"
MAX_SWEEP_STEPS = 201
# How long the GPU clock stays up after work, measured on the RTX 5070 Laptop (2026-12-11, R1's six joins; the time
# of a pass after idling, as a multiple of a warm pass): up to 0.25 s idle a pass is as fast as a warm one (median
# 0.95-0.98, worst 1.09), so a live request skips the warm-up. From 0.5 to 3 s it is 1.13-1.22x (worst 1.53); a
# short warm-up over the request's own joins (3-6 passes, 55-470 ms) brings it back to 0.75-1.17x. From 5 s on it
# is 4-7x, and the request gets the full warm-up over the whole matrix.
WARM_HOLD_S = 0.25
SHORT_WARMUP_S = 3.0
Discipline = Literal["structure", "architecture", "ventilation", "plumbing", "electrical"]
Service = Literal["ventilation", "plumbing", "electrical"]
Source = Literal["replay", "live"]


class DemoApiError(Exception):
    def __init__(self, status, detail, code=None):
        super().__init__(detail)
        self.status, self.detail, self.code = status, detail, code


class DemoRoute(APIRoute):
    """Turns DemoApiError and the runner's DemoError into the contract's error body."""

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def route(request):
            try:
                return await handler(request)
            except DemoApiError as error:
                return JSONResponse({"detail": error.detail, "code": error.code}, error.status)
            except DemoError as error:
                code = error.code or ("busy" if error.status_code == 409 else None)
                return JSONResponse({"detail": str(error), "code": code, **({"details": error.details}
                                                                            if error.details else {})},
                                    error.status_code)

        return route


router = APIRouter(prefix="/api/demo", route_class=DemoRoute)


class Side(BaseModel):
    model_config = ConfigDict(extra="forbid")
    discipline: Discipline
    classes: Optional[List[str]] = None
    floors: Optional[List[int]] = None
    # Element indices of this discipline (e.g. the one element a What-if moves); a mask like classes and floors.
    ids: Optional[List[int]] = Field(default=None, max_length=10_000)


class Move(BaseModel):
    """Moves one side of the request by a vector in metres (the bundle frame, z up)."""
    model_config = ConfigDict(extra="forbid")
    side: Literal["a", "b"]
    vector: List[float] = Field(min_length=3, max_length=3)


class QueryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bundleId: Optional[str] = None
    a: Side
    b: Side
    predicate: Literal["overlap", "containment", "intersection"] = "overlap"
    # Containment only, in request order: "bInA" = b's elements inside a's (the default), "aInB" the other way.
    containment: Optional[Literal["bInA", "aInB"]] = None
    offset: Optional[Move] = None
    source: Source = "replay"
    # False: live, one untimed pass for the pairs only (no warm-up, no timed passes, no direction runs). The pairs
    # are the same; the response carries no query time (metrics.timed is false).
    timed: bool = True


class ElementRef(BaseModel):
    model_config = ConfigDict(extra="forbid")
    discipline: Discipline
    id: int = Field(ge=0)


class PaperScaleRequest(BaseModel):
    """Pierce live on a paper-scale block: queries back to back until their own time fills `windowMs`."""
    model_config = ConfigDict(extra="forbid")
    block: Literal["1x1x1", "3x3x3"] = "3x3x3"
    windowMs: float = Field(default=3000, ge=100, le=10000)


class PairHitsRequest(BaseModel):
    """One pair of elements, optionally with one side moved: every edge ray of both and every hit between them."""
    model_config = ConfigDict(extra="forbid")
    bundleId: Optional[str] = None
    a: ElementRef
    b: ElementRef
    offset: Optional[Move] = None
    limit: Optional[int] = Field(default=None, ge=1, le=1_000_000)
    source: Source = "replay"
    # Live only, without a move: also write the answer to <bundle>/pair-hits/, which replay then serves.
    record: bool = False


class SweepRequest(BaseModel):
    """Pair counts while the `moved` side slides along `axis` from `from` to `to` metres in `steps` offsets."""
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    bundleId: Optional[str] = None
    a: Side
    b: Side
    predicate: Literal["overlap", "containment", "intersection"] = "overlap"
    moved: Literal["a", "b"]
    axis: Literal["x", "y", "z"]
    start: float = Field(alias="from")
    stop: float = Field(alias="to")
    steps: int = Field(ge=1, le=MAX_SWEEP_STEPS)
    source: Source = "replay"


class RuleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bundleId: Optional[str] = None
    rule: Literal["through-rated-no-opening", "openings-use", "embedded-in-rated"]
    minRating: Literal[20, 30, 60, 120] = 60
    services: List[Service] = Field(default_factory=lambda: list(rules.SERVICES))
    # R1 and R2 filter their rated hosts by group (ifc_fire_check.group); R3 ignores it.
    groups: Optional[List[Literal["wall", "slab", "board/cladding", "column", "beam", "door", "window"]]] = None
    floors: Optional[List[int]] = None
    source: Source = "replay"


@lru_cache(maxsize=4)
def _read(path, stamp):
    parsed = json.loads(path.read_text(encoding="utf-8"))
    # The parsed manifests live as long as the server: keep the garbage collector from rescanning their millions of
    # objects whenever a request builds its rows.
    gc.freeze()
    return parsed


def read(path, prepare="backend.prepare_ifc_fire"):
    try:
        return _read(path, path.stat().st_mtime_ns)
    except FileNotFoundError as error:
        raise DemoApiError(503, f"{path.name} is missing. Run python -m {prepare}.", "not_available") from error


def floor_index(directory, wanted):
    """The bundle's floors.json (plan B3) when a request filters by floor, else None."""
    return read(directory / "floors.json", "backend.prepare_ifc_floors") if wanted else None


def demo_bundle(expected=None):
    pointer = IFC_ROOT / "demo-building.json"
    if not pointer.is_file():
        raise DemoApiError(503, "No demo bundle. Run python -m backend.prepare_ifc_building --include-open.",
                           "not_available")
    bundle_id = json.loads(pointer.read_text(encoding="utf-8"))["id"]
    if not re.fullmatch(r"[a-f0-9]{32}", bundle_id):
        raise DemoApiError(503, "The demo bundle pointer is invalid.")
    if expected is not None and expected != bundle_id:
        raise DemoApiError(409, "The demo bundle has changed. Reload the page.", "stale_bundle")
    directory = IFC_ROOT / "runs" / bundle_id
    return bundle_id, directory, read(directory / "manifest.json"), read(directory / rules.FIRE_DIR / "manifest.json")


def source_of(requested):
    return "replay" if os.environ.get("PIERCE_DEMO_SOURCE") == "replay" else requested


# --- assets ---------------------------------------------------------------------------------------------------

@router.get("/building")
def building():
    bundle_id, _, manifest, fire = demo_bundle()
    return {"bundleId": bundle_id, "attribution": ATTRIBUTION, "floors": manifest.get("floors", []),
            "fire": {"ratedElements": sum(len(v) for v in fire["ratings"].values()),
                     "fireDampers": len(fire["fireDampers"]),
                     "skins": len(fire["datasets"]["skins"]["elements"]),
                     "openings": len(fire["datasets"]["openings"]["elements"]),
                     "skinRule": fire["skinRule"]},
            "forcedSource": "replay" if source_of("live") == "replay" else None}


@router.get("/manifest")
def manifest_file():
    """The demo bundle's manifest (elements, floors, chunks, cells), sent as a file: it is ~18 MB of JSON.
    Its mesh chunks load through /api/ifc/{bundleId}/mesh/{name}."""
    _, directory, _, _ = demo_bundle()
    return FileResponse(directory / "manifest.json", media_type="application/json",
                        headers={"Cache-Control": "no-cache"})


@router.get("/fire")
def fire_file():
    """The fire manifest: ratings, fire dampers, the skins and openings datasets, their chunks and cells."""
    _, directory, _, _ = demo_bundle()
    return FileResponse(directory / rules.FIRE_DIR / "manifest.json", media_type="application/json",
                        headers={"Cache-Control": "no-cache"})


@router.get("/what-if/baselines")
def what_if_baselines():
    """The What-if baselines (plan E3, backend.ifc_baselines_whatif): Pierce's offset query, TOUCH and Face at five
    recorded offsets per preset, one session. 404 not_recorded until it has been recorded."""
    _, directory, _, _ = demo_bundle()
    path = directory / "whatif-baselines.json"
    if not path.is_file():
        raise DemoApiError(404, "The What-if baselines are not recorded (python -m backend.ifc_baselines_whatif).",
                           "not_recorded")
    return FileResponse(path, media_type="application/json", headers={"Cache-Control": "no-cache"})


@router.get("/fire/mesh/{name}")
def fire_mesh(name: str):
    _, directory, _, fire = demo_bundle()
    if name not in {chunk["file"] for chunk in fire["chunks"]}:
        raise DemoApiError(404, "Fire mesh chunk not found.")
    return FileResponse(directory / rules.FIRE_DIR / name, media_type="application/octet-stream",
                        headers={"Cache-Control": "public, max-age=86400, immutable"})


# --- live helpers ---------------------------------------------------------------------------------------------

def _job(bundle_id, directory, manifest, cell, fire=None, options=None, expected=None):
    """A runner job for a bundle cell, or for a fire cell when `fire` is given. Demo jobs always speak protocol 4
    (`options`: its query fields, the masks), so the worker reports active edges and the program it ran; with no
    mask the worker runs the plain program, as for a version-3 query. The recorded count sizes the hash table:
    it bounds every masked query of the cell exactly; a moved query passes its own `expected`."""
    options = {} if options is None else options
    if expected is not None:
        cell = {**cell, "pairCount": expected}
    if fire is None:
        counts = (len(manifest["elements"][cell["a"]]), len(manifest["elements"][cell["b"]]))
        return (f"ifc-{bundle_id}-{cell['a']}-{cell['b']}", (directory / f"{cell['a']}.pre",
                                                             directory / f"{cell['b']}.pre"), counts, cell["pairCount"],
                options)
    counts = (len(fire["datasets"][cell["a"]]["elements"]), len(manifest["elements"][cell["b"]]))
    return (f"fire-{bundle_id}-{cell['a']}-{cell['b']}", (directory / rules.FIRE_DIR / f"{cell['a']}.pre",
                                                          directory / f"{cell['b']}.pre"), counts, cell["pairCount"],
            options)


MASKED_BY_WORKER = "worker (query-time masks)"
MASKED_BY_BACKEND = "backend filter of the recorded pairs"


def _metrics(result, runner, source="live", directions=None, sizing="recorded"):
    """DemoMetrics for one live join. Fields the worker cannot report yet are null (see api.ts).

    `directions` is what the two untimed single-direction runs measured (runner.last_directions[key]); the timed
    query traces both directions with one set of counters, so only those runs split the raw hits."""
    memory = getattr(runner, "memory", None)
    memory = memory if isinstance(memory, dict) else {}
    by_direction = result.get("rawHitsByDirection") or (directions or {}).get("rawHitsByDirection")
    return {"queryMs": result["queryExecutionMs"], "runsMs": result.get("queryRunsMs"),
            "phasesMs": result.get("phaseTimingsMs"), "traceDirectionsMs": result.get("traceDirectionsMs"),
            "rawHits": result.get("rawHitCount"), "rawHitsByDirection": by_direction,
            "activeEdges": result.get("activeEdges"), "selectedObjects": result.get("selectedObjects"),
            "sourceSelection": result.get("sourceSelection"), "program": result.get("program"),
            "offset": result.get("offset"),
            "resultCount": result["resultCount"], "gridEstimate": result.get("estimatedPairCount"),
            "sizing": {"source": sizing, "pairs": result.get("sizedPairCount")},
            "slots": (result["hashTableBytes"] // 8) if result.get("hashTableBytes") is not None else None,
            "hashAttempts": result.get("hashAttempts"), "hashTableBytes": result.get("hashTableBytes"),
            "resultBufferBytes": result.get("resultBufferBytes"), "reads": result.get("datasetReads"),
            "uploads": result.get("datasetUploads"), "builds": result.get("indexBuilds"),
            "residentGpuBytes": result.get("residentGpuBytes"),
            "device": {key: memory.get(key) for key in ("totalBytes", "freeBytes", "reservedBytes")} if memory else None,
            # Containment and intersection (plan A5): the test's counts per direction, and the containment data the
            # worker holds besides the datasets (built once per dataset, outside the timer).
            "containment": result.get("containment"),
            "containmentGpuBytes": _status_number(runner, "containmentGpuBytes") if result.get("containment") else None,
            "source": source}


def _status_number(runner, name):
    status = getattr(runner, "last_status", None)
    value = status.get(name) if isinstance(status, dict) else None
    return value if type(value) is int else None


def _live(request, jobs, warmup_jobs=None, warm_hold_s=WARM_HOLD_S):
    try:
        return request.app.state.pierce_runner.time_ifc_matrix(jobs, LIVE_RUNS, warmup_jobs=warmup_jobs,
                                                               warm_hold_s=warm_hold_s, short_warmup_s=SHORT_WARMUP_S,
                                                               phases="median")
    except DemoError as error:
        if error.status_code == 409 and not error.code:
            error.code = "busy"
        raise


def _untimed(request, job):
    """One pass of one job, under the runner's lock: no warm-up, no timed passes (QueryRequest.timed false)."""
    try:
        [result] = request.app.state.pierce_runner.run_ifc_matrix([job])
    except DemoError as error:
        if error.status_code == 409 and not error.code:
            error.code = "busy"
        raise
    return result


# Pair counts seen at moved positions, per job key and masks: {(key, masks): {worker offset: count}}. The recorded
# count bounds an unmoved query exactly, but a move can find more pairs (the grid estimate ignores moves), so a
# moved query is sized from the count at the nearest offset already run when that is larger (plan C2).
_observed = {}


def _mask_key(options):
    """Only the masks: every predicate sizes the same overlap table (containment keeps its pairs apart)."""
    return tuple(sorted((name, value) for name, value in options.items() if name in ("maskA", "maskB")))


def _recorded_offsets(directory, cell):
    """Pierce's overlap counts at the What-if baselines' offsets of this cell (E3, whatif-baselines.json), as {worker
    offset: count}. They bound a masked query at the same offset too: masks only remove pairs."""
    path = directory / "whatif-baselines.json"
    if not path.is_file():
        return {}
    seen = {}
    for preset in read(path).get("presets", []):
        if (preset.get("a"), preset.get("b")) != (cell["a"], cell["b"]):
            continue
        for point in preset.get("offsets", []):
            applied = (point.get("pierce") or {}).get("offsetApplied")
            if point.get("samePairs") and isinstance(applied, list) and len(applied) == 3:
                seen[tuple(round(float(v), 6) for v in applied)] = int(point["pairs"])
    return seen


def _sizing(key, options, offsets, recorded, seeded=None):
    """(pair count to size the table for, "recorded" | "nearest-offset") for queries at `offsets`. The offsets
    already run are this process's (per masks) and `seeded`, the E3 recording's."""
    seen = {**(seeded or {}), **_observed.get((key, _mask_key(options)), {})}
    best, source = recorded, "recorded"
    for offset in offsets:
        if not seen:
            break
        nearest = min(seen, key=lambda known: sum((x - y) ** 2 for x, y in zip(known, offset)))
        if seen[nearest] > best:
            best, source = seen[nearest], "nearest-offset"
    return best, source


def _observe(key, options, offset, count):
    _observed.setdefault((key, _mask_key(options)), {})[tuple(round(v, 6) for v in offset)] = count


def _all_jobs(bundle_id, directory, manifest, fire):
    return ([_job(bundle_id, directory, manifest, cell) for cell in manifest["cells"]]
            + [_job(bundle_id, directory, manifest, cell, fire) for cell in fire["cells"]])


def _masks_warmer(bundle_id, directory, manifest, fire):
    """A masked job for warm-ups: the extended program with both source selections, a sparse list (skins of slabs
    rated 120 min) and a dense mask (ventilation without its fire dampers). Their first use in a worker process
    costs once (measured 2026-12-11: about 0.2 s for the extended program, 0.29 s for the first edge list, then
    6 ms), which belongs in the untimed warm-up, not in a timed pass."""
    cell = next(c for c in fire["cells"] if (c["a"], c["b"]) == ("skins", "ventilation"))
    masks = rules.join_masks(fire, "through-rated-no-opening", min_rating=120, groups={"slab"},
                             services=("ventilation",),
                             service_counts={"ventilation": len(manifest["elements"]["ventilation"])})
    return _job(bundle_id, directory, manifest, cell, fire, demo_query.worker_masks(*masks[("skins", "ventilation")]))


class DemoWarmJob(WarmJob):
    """Loads every cell of the demo bundle and its fire cells, after unloading other IFC bundles (the pilot's), and
    warms the GPU up. "ready" also requires that every cell is still resident: a reset elsewhere makes it cold."""

    def start(self, bundle_id, runner, jobs):
        def unload_then_warm(jobs, runs):
            from .ifc_api import warm_job as pilot

            if runner.unload_ifc_except(bundle_id):
                pilot.reset()
            return runner.time_ifc_matrix(jobs, runs=runs)

        return super().start(bundle_id, _Delegate(unload_then_warm), jobs)


class _Delegate:
    def __init__(self, time_ifc_matrix):
        self.time_ifc_matrix = time_ifc_matrix


demo_warm = DemoWarmJob()


def _warm_state(bundle_id, runner, jobs):
    state = demo_warm.snapshot(bundle_id)
    if state["state"] == "ready" and not all(job[0] in getattr(runner, "resident", {}) for job in jobs):
        state = {**state, "state": "cold"}
    return state


@router.get("/state")
def state(request: Request):
    """Whether the demo's cells are resident and the GPU is warm: cold, warming, ready or error."""
    bundle_id, directory, manifest, fire = demo_bundle()
    if source_of("live") == "replay":
        return {"state": "replay", "bundleId": bundle_id, "error": None}
    return _warm_state(bundle_id, request.app.state.pierce_runner, _all_jobs(bundle_id, directory, manifest, fire))


@router.post("/prepare")
def prepare(request: Request):
    """Start loading the demo's cells onto the GPU in the background; poll GET /state."""
    bundle_id, directory, manifest, fire = demo_bundle()
    if source_of("live") == "replay":
        return {"state": "replay", "bundleId": bundle_id, "error": None}
    runner = request.app.state.pierce_runner
    jobs = _all_jobs(bundle_id, directory, manifest, fire)
    if _warm_state(bundle_id, runner, jobs)["state"] == "cold":
        demo_warm.reset()
    extra = [_masks_warmer(bundle_id, directory, manifest, fire)]
    if runner.containment_available():
        # One intersection query per cell builds the containment module and every dataset's containment data once
        # per worker process (outside the timer; 2 ms to 2.9 s per dataset), before the first live question.
        extra += [_job(bundle_id, directory, manifest, cell, options={"predicate": "intersection"})
                  for cell in manifest["cells"]]
    demo_warm.start(bundle_id, runner, jobs + extra)
    return _warm_state(bundle_id, runner, jobs)


# --- questions ------------------------------------------------------------------------------------------------

def _with_recordings(route, body, request, answer, prefer_recorded=False):
    """Answer a question, with the live answers recorded for replay (demo_recordings).

    Live: the answer, also written to <bundle>/answers/ when PIERCE_DEMO_RECORD=1. Replay: the usual replay answer;
    where replay has none (422 not_recorded), the recorded live answer of exactly this request. `prefer_recorded`
    serves that recording first (the Fire check: it carries the query times the replay of the pairs cannot have),
    as long as its pairs equalled the recorded ones."""
    _, directory, _, _ = demo_bundle(body.bundleId)
    if source_of(body.source) != "live":
        if prefer_recorded:
            recorded = recordings.load(directory, route, body)
            if recorded is not None and recorded.get("livePairsEqualRecorded") is True:
                return recorded
        try:
            return answer()
        except DemoApiError as error:
            recorded = recordings.load(directory, route, body) if error.code == "not_recorded" else None
            if recorded is None:
                raise
            return recorded
    result = answer()
    runner = getattr(request.app.state, "pierce_runner", None)
    memory = getattr(runner, "memory", None)
    recordings.save(directory, route, body, result, device=memory.get("device") if isinstance(memory, dict) else None)
    return result


@router.post("/query")
def query(body: QueryRequest, request: Request):
    return _with_recordings("query", body, request, lambda: _query(body, request))


def _query(body: QueryRequest, request: Request):
    """Pairs between two disciplines by one predicate, with masks; overlap pairs carry the side whose edges found
    them, inside pairs (containment, intersection) the direction."""
    import numpy as np

    started = time.perf_counter()
    bundle_id, directory, manifest, fire = demo_bundle(body.bundleId)
    predicate, containing = body.predicate, body.predicate != "overlap"
    if body.containment is not None and predicate != "containment":
        raise DemoApiError(422, "containment (bInA or aInB) applies to the containment predicate only.")
    direction = (body.containment or "bInA") if predicate == "containment" else None
    a, b = body.a.model_dump(), body.b.model_dump()
    move = body.offset.model_dump() if body.offset else None
    floors = floor_index(directory, a["floors"] or b["floors"])
    try:
        cell, swapped = demo_query.stored_cell(manifest, a["discipline"], b["discipline"])
        demo_query.side_mask(manifest, a, floors), demo_query.side_mask(manifest, b, floors)
        offset = demo_query.stored_offset(manifest, a, b, move) if move else None
        stored_direction = demo_query.stored_containment(direction, swapped) if direction else None
    except demo_query.QueryError as error:
        raise DemoApiError(422, str(error), error.code) from error
    recorded = np.fromfile(directory / cell["file"], dtype="<u4").reshape(-1, 2).astype(np.int64)
    masks = demo_query.stored_masks(manifest, a, b, floors)
    options = demo_query.worker_masks(*masks)
    source = source_of(body.source)
    if move and source != "live":
        raise DemoApiError(422, "Moved queries run live only: replay has no recorded pairs for a move.",
                           "not_recorded")
    # The stored directions tested: bInA (B's objects inside A's, A contains) and aInB.
    tested = (("bInA", "aInB") if predicate == "intersection" else (stored_direction,)) if containing else ()
    stored = demo_containment.load(directory, cell["a"], cell["b"]) if containing else None
    if containing and source != "live" and stored is None:
        raise DemoApiError(422, "Replay has no containment recording for this cell (python -m "
                                "backend.demo_containment).", "not_recorded")
    metrics, same, active_edges, recorded_at = {"source": "replay"}, None, None, None
    ambiguous = containers_skipped = directions_known = None
    if source == "live":
        runner = request.app.state.pierce_runner
        if containing and not runner.containment_available():
            raise DemoApiError(422, "This Pierce build has no containment module (runtime_containment.ptx). "
                                    "Rebuild Pierce.", "not_available")
        key = _job(bundle_id, directory, manifest, cell)[0]
        # Every predicate sizes the overlap table only: the recorded overlap count bounds it under any mask.
        expected, sizing = (_sizing(key, options, [offset], cell["pairCount"], _recorded_offsets(directory, cell))
                            if move else (None, "recorded"))
        query_options = {**options, **({"offset": offset} if move else {}),
                         **({"predicate": predicate, "includeFlags": True} if containing else {}),
                         **({"containment": stored_direction} if predicate == "containment" else {})}
        job = _job(bundle_id, directory, manifest, cell, options=query_options, expected=expected)
        everything = [_job(bundle_id, directory, manifest, other) for other in manifest["cells"]]
        warmers = [job, _masks_warmer(bundle_id, directory, manifest, fire)]
        # A pair's first containment query builds its containment data (up to 2.9 s per dataset, outside the timer):
        # never skip the warm-up before it.
        hold = WARM_HOLD_S if not containing or _containment_built(runner, job) else 0.0
        if body.timed:
            [result], warmup = _live(request, [job], warmup_jobs=everything + warmers, warm_hold_s=hold)
        else:
            # The fast path for the pairs alone: one untimed pass, nothing warmed up, timed or attributed.
            result, warmup = _untimed(request, job), None
        pairs = np.asarray(result["pairs"], dtype=np.int64).reshape(-1, 2)
        flags = np.asarray(result["flags"], dtype=np.uint8) if containing else None
        if predicate != "containment" and body.timed:
            # Two more runs, one per direction, untimed: overlap runs that attribute each overlap pair. They never
            # enter a timing.
            from_a, from_b = runner.ifc_directions([job])[job[0]]
            overlap = flags == 0 if containing else np.ones(len(pairs), dtype=bool)
            try:
                bits = flags_for(pairs[overlap], from_a, from_b)
            except ValueError as error:
                raise DemoApiError(500, f"The single-direction runs disagree with the full query: {error}") from error
            if containing:
                flags[overlap] |= bits
            else:
                flags = bits
            directions_known = True
        if containing:
            ambiguous = np.asarray(result["ambiguousPairs"], dtype=np.int64).reshape(-1, 3)
            block = result["containment"]
            containers_skipped = [block[name]["containersSkipped"] if block[name] else None
                                  for name in ("bInA", "aInB")]
        if move:
            _observe(key, options, offset,
                     result["containment"]["overlapPairCount"] if containing else result["resultCount"])
        elif not containing:
            # A masked query must equal the recorded whole join, filtered (the worker's contract).
            same = bool(np.array_equal(pairs, demo_query.inside(recorded, *masks)))
        elif stored is not None:
            expected_rows, expected_ambiguous = _recorded_inside(stored, tested, masks)
            live_rows = np.column_stack([pairs, flags & (demo_query.INSIDE_A | demo_query.INSIDE_B)])
            inside_part = live_rows[live_rows[:, 2] != 0]
            same = (np.array_equal(inside_part, expected_rows) and np.array_equal(ambiguous, expected_ambiguous)
                    and (predicate == "containment"
                         or np.array_equal(pairs[live_rows[:, 2] == 0], demo_query.inside(recorded, *masks))))
        active_edges = result.get("activeEdges")
        directions = getattr(runner, "last_directions", None)
        directions = directions.get(job[0]) if isinstance(directions, dict) and predicate != "containment" else None
        metrics = {**_metrics(result, runner, directions=directions, sizing=sizing), "warmup": warmup}
        if not body.timed:
            # One cold pass: its time is no measurement, so none is reported.
            metrics.update(queryMs=None, runsMs=None, phasesMs=None, traceDirectionsMs=None, timed=False)
        elif predicate != "containment":
            metrics["directionRuns"] = "two extra untimed overlap runs, one per direction"
    elif containing:
        rows, ambiguous = _recorded_inside(stored, tested, None)
        flags_a, flags_b = stored[2], stored[3]
        containers_skipped = [demo_containment.skipped(flags_a, masks[0]) if "bInA" in tested else None,
                              demo_containment.skipped(flags_b, masks[1]) if "aInB" in tested else None]
        pairs, flags = rows[:, :2], rows[:, 2].astype(np.uint8)
        if predicate == "intersection":
            overlap_flags = load_flags(directory, cell["a"], cell["b"], len(recorded))
            directions_known = overlap_flags is not None
            pairs = np.concatenate([recorded, pairs])
            flags = np.concatenate([overlap_flags if directions_known else np.zeros(len(recorded), np.uint8), flags])
            order = np.lexsort((pairs[:, 1], pairs[:, 0]))
            pairs, flags = pairs[order], flags[order]
        recorded_at = demo_containment.recording(directory)["recordedAt"]
    else:
        pairs, flags = recorded, load_flags(directory, cell["a"], cell["b"], len(recorded))
        # The direction runs reproduced the verified pairs exactly, so their date stands for the replayed answer.
        directions = direction_recording(directory) if flags is not None else None
        recorded_at = directions["recordedAt"] if directions else None
    masked_by = None if not options else demo_query.WORKER if source == "live" else demo_query.BACKEND
    answer = demo_query.answer(manifest, a, b, pairs, flags, floors, masked_by=masked_by, active_edges=active_edges,
                               move=move, predicate=predicate, containment=direction, ambiguous=ambiguous,
                               containers_skipped=containers_skipped, directions_known=directions_known)
    metrics["backendMs"] = (time.perf_counter() - started) * 1000
    metrics["masksAppliedBy"] = {demo_query.WORKER: MASKED_BY_WORKER, demo_query.BACKEND: MASKED_BY_BACKEND,
                                 None: None}[masked_by]
    return {"bundleId": bundle_id, "pairs": answer["pairs"], "counts": answer["counts"],
            "ambiguousPairs": answer["ambiguous"], "selection": answer["selection"], "query": answer["query"],
            "metrics": metrics, "cell": {"a": cell["a"], "b": cell["b"], "swapped": answer["swapped"]},
            "predicate": predicate, "containment": direction, "move": move,
            "livePairsEqualRecorded": same, "recordedAt": recorded_at, "source": source}


def _recorded_inside(stored, tested, masks):
    """The recorded inside rows [a, b, flags] and ambiguous rows of the tested stored directions, inside `masks`
    (stored order; None keeps all)."""
    rows, ambiguous = stored[0], stored[1]
    bits = sum({"bInA": demo_query.INSIDE_B, "aInB": demo_query.INSIDE_A}[name] for name in tested)
    rows = rows[rows[:, 2] & bits != 0].copy()
    rows[:, 2] &= bits
    ambiguous = ambiguous[ambiguous[:, 2] & bits != 0]
    if masks is not None:
        rows, ambiguous = (part[demo_query.inside_rows(part, *masks)] for part in (rows, ambiguous))
    return rows, ambiguous


def _containment_built(runner, job):
    """Whether the worker holds the containment data of both of the job's datasets (status `datasets`)."""
    status = getattr(runner, "last_status", None)
    datasets = status.get("datasets") if isinstance(status, dict) else None
    if not isinstance(datasets, list):
        return False
    built = {Path(entry["path"]).resolve() for entry in datasets
             if isinstance(entry, dict) and entry.get("containment") and isinstance(entry.get("path"), str)}
    return all(Path(path).resolve() in built for path in job[1])


@router.post("/pair-hits")
def pair_hits(body: PairHitsRequest, request: Request):
    """How the join finds one pair: the two elements' edge rays and every hit between them (one diagnostic run)."""
    started = time.perf_counter()
    bundle_id, directory, manifest, _ = demo_bundle(body.bundleId)
    a, b = body.a.model_dump(), body.b.model_dump()
    move = body.offset.model_dump() if body.offset else None
    try:
        cell, swapped = demo_query.stored_cell(manifest, a["discipline"], b["discipline"])
        for side in (a, b):
            if side["id"] >= len(manifest["elements"][side["discipline"]]):
                raise demo_query.QueryError(f"{side['discipline']} has no element {side['id']}.")
        offset = demo_query.stored_offset(manifest, a, b, move) if move else None
    except demo_query.QueryError as error:
        raise DemoApiError(422, str(error), error.code) from error
    stored_a, stored_b = (b, a) if swapped else (a, b)
    recording = directory / PAIR_HITS_DIR / f"{cell['a']}-{stored_a['id']}-{cell['b']}-{stored_b['id']}.json"
    if source_of(body.source) != "live":
        if move or not recording.is_file():
            raise DemoApiError(422, "No recorded rays and hits for this pair: pair hits run live, or from a recording "
                                    "made with record=true.", "not_recorded")
        recorded = read(recording)
        answer = _swap_pair_hits(recorded) if swapped else dict(recorded)
        return {**answer, "bundleId": bundle_id, "cell": {"a": cell["a"], "b": cell["b"], "swapped": swapped},
                "metrics": {**recorded["metrics"], "source": "replay",
                            "backendMs": (time.perf_counter() - started) * 1000}, "source": "replay"}
    runner = request.app.state.pierce_runner
    found = _pair_hits_run(runner, _job(bundle_id, directory, manifest, cell), stored_a["id"], stored_b["id"], offset,
                           body.limit)
    # The worker's frame moves the stored A side by `offset`. The scene moves the request's moved side by its vector
    # and keeps the other one: when that side is the stored B, everything shifts by the vector.
    shift = move["vector"] if move and not demo_query.moves_stored_a(manifest, a, b, move["side"]) else [0.0] * 3
    rays, hits = _traced(found, shift)
    if swapped:
        other = {"a": "b", "b": "a"}
        rays = {"a": rays["b"], "b": rays["a"]}
        hits = [{**hit, "from": other[hit["from"]]} for hit in hits]
    result = found["result"] or {}
    answer = {"bundleId": bundle_id, "cell": {"a": cell["a"], "b": cell["b"], "swapped": swapped}, "a": a, "b": b,
            "move": move, "found": found["found"], "rays": rays, "hits": hits,
            "counts": {"fromA": sum(hit["from"] == "a" for hit in hits),
                       "fromB": sum(hit["from"] == "b" for hit in hits)},
            "hitCount": found["hitCount"], "truncated": found["truncated"], "limit": found["limit"],
            "metrics": {"source": "live", "queryMs": result.get("queryExecutionMs"), "rawHits": result.get("rawHitCount"),
                        "activeEdges": result.get("activeEdges"), "program": result.get("program"),
                        "diagnostic": "one run of a query restricted to these two elements, plus writing every "
                                      "hit; not a timed join",
                        "backendMs": (time.perf_counter() - started) * 1000},
            "source": "live"}
    if body.record and not move:
        stored = _swap_pair_hits(answer) if swapped else answer
        recording.parent.mkdir(exist_ok=True)
        recording.write_text(json.dumps({**stored, "recordedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}),
                             encoding="utf-8")
    return answer


def _swap_pair_hits(answer):
    """A pair-hits answer with its sides swapped (request order <-> the stored cell's order)."""
    other = {"a": "b", "b": "a"}
    return {**answer, "a": answer["b"], "b": answer["a"], "rays": {"a": answer["rays"]["b"], "b": answer["rays"]["a"]},
            "hits": [{**hit, "from": other[hit["from"]]} for hit in answer["hits"]],
            "counts": {"fromA": answer["counts"]["fromB"], "fromB": answer["counts"]["fromA"]}}


def _pair_hits_run(runner, job, object_a, object_b, offset=None, limit=None):
    try:
        return runner.pair_hits(job, object_a, object_b, offset, limit)
    except DemoError as error:
        if error.status_code == 409 and not error.code:
            error.code = "busy"
        raise


def _traced(found, shift=(0.0, 0.0, 0.0)):
    """A worker's pair hits, shifted by `shift`: each side's edge rays ("a", "b": the job's order) and every hit with
    the point where the edge crosses the other side's triangle (Pierce's t along the ray)."""
    import math

    def moved(x, y, z):
        return [x + shift[0], y + shift[1], z + shift[2]]

    rays = {name: [[int(row[0]), *moved(*row[1:4]), *moved(*row[4:7])] for row in found[key]]
            for name, key in (("a", "raysA"), ("b", "raysB"))}
    by_edge = {name: {row[0]: row for row in rows} for name, rows in rays.items()}
    hits = []
    for direction, edge, triangle, t, *vertices in found["hits"]:
        side = "a" if direction == 0 else "b"
        ray = by_edge[side].get(int(edge))
        point = None
        if ray is not None:
            start, end = ray[1:4], ray[4:7]
            length = math.dist(start, end)
            point = [s0 + t * (e0 - s0) / length for s0, e0 in zip(start, end)] if length else list(start)
        hits.append({"from": side, "edge": int(edge), "triangle": int(triangle), "t": t, "point": point,
                     "vertices": [moved(*vertices[i:i + 3]) for i in (0, 3, 6)]})
    return rays, hits


class PassageRequest(BaseModel):
    """One passage of the Fire check: a service and the rated element it passes through."""
    model_config = ConfigDict(extra="forbid")
    bundleId: Optional[str] = None
    service: ElementRef
    host: ElementRef
    source: Source = "replay"
    # Live only: also write the answer to <bundle>/passage-hits/, which replay then serves.
    record: bool = False


_faces = {}


def _host_faces(fire):
    """The fire skins (an element's two faces) by host: {(discipline, id): [skin, ...]}, cached per fire manifest."""
    key = id(fire)
    if key not in _faces:
        index = {}
        for skin in fire["datasets"]["skins"]["elements"]:
            if skin.get("host"):
                index.setdefault((skin["host"]["discipline"], skin["host"]["id"]), []).append(skin)
        _faces.clear()
        _faces[key] = (fire, index)  # holds the manifest, so its id stays its own
    return _faces[key][1]


@router.post("/passage-hits")
def passage_hits(body: PassageRequest, request: Request):
    """How Pierce finds one passage: the service against each face of its host, as the Fire check's first join
    (overlap of the faces and the services) sees them. Per face: every edge ray of the face and of the service and
    every hit between them. One diagnostic run per face, restricted to the two objects: not a timed join."""
    started = time.perf_counter()
    bundle_id, directory, manifest, fire = demo_bundle(body.bundleId)
    service, host = body.service.model_dump(), body.host.model_dump()
    if service["discipline"] not in rules.SERVICES:
        raise DemoApiError(422, "A passage's service is ventilation, plumbing or electrical.")
    if service["id"] >= len(manifest["elements"][service["discipline"]]):
        raise DemoApiError(422, f"{service['discipline']} has no element {service['id']}.")
    faces = _host_faces(fire).get((host["discipline"], host["id"]))
    if not faces:
        raise DemoApiError(422, "This element has no faces in the fire datasets.", "no_faces")
    recording = (directory / PASSAGE_HITS_DIR
                 / f"{service['discipline']}-{service['id']}-{host['discipline']}-{host['id']}.json")
    if source_of(body.source) != "live":
        if not recording.is_file():
            raise DemoApiError(422, "No recorded rays for this passage: they run live, or from a recording made with "
                                    "record=true.", "not_recorded")
        recorded = json.loads(recording.read_text(encoding="utf-8"))
        return {**recorded, "metrics": {**recorded["metrics"], "source": "replay",
                                        "backendMs": (time.perf_counter() - started) * 1000}, "source": "replay"}
    cell = next(c for c in fire["cells"] if c["a"] == "skins" and c["b"] == service["discipline"])
    job = _job(bundle_id, directory, manifest, cell, fire)
    runner = request.app.state.pierce_runner
    traced = []
    for face in sorted(faces, key=lambda skin: skin["id"]):
        found = _pair_hits_run(runner, job, face["id"], service["id"])
        rays, hits = _traced(found)
        hits = [{"from": "face" if hit["from"] == "a" else "service", "edge": hit["edge"], "point": hit["point"]}
                for hit in hits]
        traced.append({"face": face["id"], "side": face.get("side"), "found": found["found"],
                       "rays": {"face": rays["a"], "service": rays["b"]}, "hits": hits,
                       "counts": {"fromFace": sum(hit["from"] == "face" for hit in hits),
                                  "fromService": sum(hit["from"] == "service" for hit in hits)},
                       "hitCount": found["hitCount"], "truncated": found["truncated"], "limit": found["limit"]})
    answer = {"bundleId": bundle_id, "service": service, "host": host, "faces": traced,
              "metrics": {"source": "live", "diagnostic": "one run per face of a query restricted to the face and the "
                                                          "service, plus writing every hit; not a timed join",
                          "backendMs": (time.perf_counter() - started) * 1000},
              "source": "live"}
    if body.record:
        recording.parent.mkdir(exist_ok=True)
        recording.write_text(json.dumps({**answer, "recordedAt": datetime.now(timezone.utc).isoformat(timespec="seconds")}),
                             encoding="utf-8")
    return answer


@lru_cache(maxsize=9)
def _touch_cell(path, stamp):
    return json.loads(path.read_text(encoding="utf-8"))


@router.get("/touch/{discipline}/{host_id}/{service}")
def touch_candidates(discipline: Literal["structure", "architecture"], host_id: int, service: Service):
    """TOUCH's recorded work against one element for one service discipline (backend.ifc_baselines, the element join
    of the two disciplines): every candidate pair, i.e. every service whose bounding box overlaps the element's, as
    [service id, crossings TOUCH accepted, triangle tests]."""
    bundle_id, directory, manifest, _ = demo_bundle()
    try:
        cell, swapped = demo_query.stored_cell(manifest, discipline, service)
    except demo_query.QueryError as error:
        raise DemoApiError(422, str(error), error.code) from error
    if not 0 <= host_id < len(manifest["elements"][discipline]):
        raise DemoApiError(422, f"{discipline} has no element {host_id}.")
    path = directory / "baselines" / f"{cell['a']}-{cell['b']}.json"
    summary = directory / "baselines.json"
    if not path.is_file() or not summary.is_file():
        raise DemoApiError(404, "TOUCH's work has not been recorded. Run python -m backend.ifc_baselines.",
                           "not_recorded")
    work = _touch_cell(path, path.stat().st_mtime_ns)
    host_column, service_column = (1, 0) if swapped else (0, 1)
    rows = [[row[service_column], row[2], row[3]] for row in work["candidates"] if row[host_column] == host_id]
    return {"bundleId": bundle_id, "host": {"discipline": discipline, "id": host_id}, "service": service,
            "treeSide": work["treeSide"], "measuredAt": _touch_cell(summary, summary.stat().st_mtime_ns)["measuredAt"],
            "candidates": rows, "counts": {"candidates": len(rows), "cross": sum(row[1] > 0 for row in rows)}}


@router.post("/sweep")
def sweep(body: SweepRequest, request: Request):
    return _with_recordings("sweep", body, request, lambda: _sweep(body, request))


def _sweep(body: SweepRequest, request: Request):
    """Pair counts of one discipline pair while one side slides along an axis: one worker sweep, no pairs."""
    import numpy as np

    started = time.perf_counter()
    bundle_id, directory, manifest, fire = demo_bundle(body.bundleId)
    if body.predicate != "overlap":
        raise DemoApiError(422, "A sweep counts overlap pairs only: the worker's sweep runs no containment test.",
                           "not_available")
    a, b = body.a.model_dump(), body.b.model_dump()
    floors = floor_index(directory, a["floors"] or b["floors"])
    try:
        cell, swapped = demo_query.stored_cell(manifest, a["discipline"], b["discipline"])
        masks = demo_query.stored_masks(manifest, a, b, floors)
        displacements, offsets = demo_query.sweep_offsets(manifest, a, b, body.moved, body.axis, body.start,
                                                          body.stop, body.steps)
    except demo_query.QueryError as error:
        raise DemoApiError(422, str(error), error.code) from error
    moves_a = demo_query.moves_stored_a(manifest, a, b, body.moved)
    options = demo_query.worker_masks(*masks)
    step = (body.stop - body.start) / (body.steps - 1) if body.steps > 1 else 0.0
    translate = [0.0, 0.0, 0.0]
    translate[demo_query.AXES[body.axis]] = 1.0
    vector = ", ".join("t" if v else "0" for v in translate)
    where = demo_query._filters("a", a) + demo_query._filters("b", b)
    other = "b" if body.moved == "a" else "a"
    query = {"sql": (f"SELECT t, COUNT(*)\nFROM generate_series({body.start:g}, {body.stop:g}, {step:g}) t,\n     "
                     f"{a['discipline']} a JOIN {b['discipline']} b\n     ON OVERLAPS(TRANSLATE({body.moved}.geom, "
                     f"{vector}), {other}.geom)" + (f"\nWHERE {' AND '.join(where)}" if where else "")
                     + "\nGROUP BY t"),
             "plan": [f"Pierce: one sweep of {body.steps} offsets over the stored cell {cell['a']} × {cell['b']}"
                      f"{' with query-time masks' if options else ''}: rays moved, nothing rebuilt; one hash "
                      "table, cleared between offsets" + (" (answered in the other order)" if swapped else "")]}
    source = source_of(body.source)
    if source != "live":
        recording = None if options else demo_sweeps.find(directory, cell, moves_a, body.axis, body.start, body.stop,
                                                          body.steps)
        if recording is None:
            raise DemoApiError(422, "Replay has recorded sweeps for the What-if presets only, without masks "
                                    "(python -m backend.demo_sweeps).", "not_recorded")
        # The recording may have been asked in the other order: the counts and offsets are the same, the labels
        # and the query text follow this request.
        return {**{k: v for k, v in recording.items() if k not in ("request", "warmup")}, "bundleId": bundle_id,
                "cell": {"a": cell["a"], "b": cell["b"], "swapped": swapped}, "moved": body.moved, "axis": body.axis,
                "query": query, "source": "replay", "backendMs": (time.perf_counter() - started) * 1000}

    runner = request.app.state.pierce_runner
    key = _job(bundle_id, directory, manifest, cell)[0]
    expected, sizing = _sizing(key, options, offsets, cell["pairCount"], _recorded_offsets(directory, cell))
    job = _job(bundle_id, directory, manifest, cell, options=options, expected=expected)
    everything = [_job(bundle_id, directory, manifest, other) for other in manifest["cells"]]
    warmers = [job, _masks_warmer(bundle_id, directory, manifest, fire)]
    try:
        sweeps, warmup = runner.sweep_ifc(job, offsets, runs=SWEEP_RUNS, warmup_jobs=everything + warmers,
                                          warm_hold_s=WARM_HOLD_S, short_warmup_s=SHORT_WARMUP_S)
    except DemoError as error:
        if error.status_code == 409 and not error.code:
            error.code = "busy"
        raise
    counts = [point["resultCount"] for point in sweeps[0]["points"]]
    if any([point["resultCount"] for point in run["points"]] != counts for run in sweeps[1:]):
        raise DemoApiError(500, "Repeated sweeps of the same offsets returned different pair counts.")
    chosen = sorted(sweeps, key=lambda run: run["sweepMs"])[len(sweeps) // 2]
    for point in chosen["points"]:
        _observe(key, options, point["offset"], point["resultCount"])
    axis, sign = demo_query.AXES[body.axis], 1.0 if moves_a else -1.0
    zero = [index for index, value in enumerate(displacements) if value == 0.0]
    recorded = np.fromfile(directory / cell["file"], dtype="<u4").reshape(-1, 2).astype(np.int64)
    return {"bundleId": bundle_id, "cell": {"a": cell["a"], "b": cell["b"], "swapped": swapped},
            "moved": body.moved, "axis": body.axis,
            # The moved side's displacement, from the float32 offsets the worker applied.
            "offsets": [sign * point["offset"][axis] for point in chosen["points"]],
            "counts": counts, "queryMs": [point["queryMs"] for point in chosen["points"]],
            "traceMs": [point["traceMs"] for point in chosen["points"]],
            "attempts": [point["hashAttempts"] for point in chosen["points"]],
            "nativeMs": chosen["sweepMs"], "runsMs": [run["sweepMs"] for run in sweeps],
            "estimationMs": chosen["estimationMs"], "estimateCached": chosen["estimateCached"],
            "masksMs": chosen["masksMs"], "sizing": {"source": sizing, "pairs": chosen["sizedPairCount"]},
            "gridEstimate": chosen["estimatedPairCount"], "selectedObjects": chosen["selectedObjects"],
            "activeEdges": chosen["activeEdges"], "sourceSelection": chosen["sourceSelection"],
            "masksAppliedBy": MASKED_BY_WORKER if options else None,
            # At offset 0 the sweep must count exactly the recorded pairs inside the masks.
            "zeroEqualsRecorded": (counts[zero[0]] == len(demo_query.inside(recorded, *masks))) if zero else None,
            "query": query, "warmup": warmup, "source": "live",
            "backendMs": (time.perf_counter() - started) * 1000}


def _cells(fire, body):
    datasets = ("skins", "openings") if body.rule == "through-rated-no-opening" else ("openings",)
    return [cell for cell in fire["cells"] if cell["a"] in datasets and cell["b"] in body.services]


def _element(manifest, discipline, element_id):
    element = manifest["elements"][discipline][element_id]
    return {"discipline": discipline, "id": element_id, "name": element["name"], "class": element["class"],
            "storey": element.get("storey")}


def _rule_r2(body, request, bundle_id, directory, manifest, fire, floors, wanted):
    """R2: services inside elements with a recorded fire rating, from two containment joins per service."""
    import numpy as np

    services = list(dict.fromkeys(body.services))
    groups = set(body.groups) if body.groups else None
    masks = rules.r2_masks(manifest, fire, min_rating=body.minRating, services=services, groups=groups,
                           floors=wanted, floor_index=floors)
    cells = [cell for host in rules.HOSTS for service in services for cell in manifest["cells"]
             if (cell["a"], cell["b"]) == (host, service)]
    stored = {(c["a"], c["b"]): demo_containment.load(directory, c["a"], c["b"]) for c in cells}
    source = source_of(body.source)
    if source != "live" and any(value is None for value in stored.values()):
        raise DemoApiError(422, "Replay has no containment recording (python -m backend.demo_containment).",
                           "not_recorded")

    def recorded(key):
        rows = stored[key][0]
        return rows[rows[:, 2] & demo_query.INSIDE_B != 0][:, :2]

    metrics, warmup, joins, doubtful, skipped, same = {}, None, {}, {}, {}, True
    if source == "live":
        runner = request.app.state.pierce_runner
        if not runner.containment_available():
            raise DemoApiError(422, "This Pierce build has no containment module (runtime_containment.ptx). "
                                    "Rebuild Pierce.", "not_available")
        containment = {"predicate": "containment", "containment": "bInA", "includeFlags": True}
        jobs = [_job(bundle_id, directory, manifest, c, options={**demo_query.worker_masks(*masks[(c["a"], c["b"])]),
                                                                 **containment}) for c in cells]
        hold = WARM_HOLD_S if all(_containment_built(runner, job) for job in jobs) else 0.0
        results, warmup = _live(request, jobs, warmup_jobs=jobs, warm_hold_s=hold)
        for cell, result in zip(cells, results):
            key = (cell["a"], cell["b"])
            joins[key] = np.asarray(result["pairs"], dtype=np.int64).reshape(-1, 2)
            doubtful[key] = np.asarray([row[:2] for row in result["ambiguousPairs"]], dtype=np.int64).reshape(-1, 2)
            metrics[key] = _metrics(result, runner)
            skipped[cell["a"]] = result["containment"]["bInA"]["containersSkipped"]
            # A masked join must equal the recorded join, filtered (the worker's contract).
            if stored[key] is not None:
                same = same and bool(np.array_equal(joins[key], rules.keep(recorded(key), masks[key])))
            else:
                same = None
    else:
        joins = {key: rules.keep(recorded(key), masks[key]) for key in stored}
        doubtful = {key: rules.keep(stored[key][1][:, :2], masks[key]) for key in stored}
        for cell in cells:
            skipped[cell["a"]] = demo_containment.skipped(stored[(cell["a"], cell["b"])][2],
                                                          masks[(cell["a"], cell["b"])][0])
    rules.prepare(manifest, fire)  # the per-dataset indexes, once per bundle: not part of a request's set operations
    started = time.perf_counter()
    result = rules.r2(manifest, fire, joins, masks, skipped, services=services, ambiguous=doubtful)
    backend_ms = (time.perf_counter() - started) * 1000
    for step in result["steps"]:
        used = [(step["host"], service) for service in services if (step["host"], service) in joins]
        step["cells"] = [{"a": a, "b": b, "metrics": metrics.get((a, b))} for a, b in used]
        step["ms"] = sum(metrics[key]["queryMs"] for key in used) if metrics else None
        step["masksAppliedBy"] = MASKED_BY_WORKER if source == "live" else MASKED_BY_BACKEND
    result["query"]["plan"] = [f"Pierce: {s['label']}" for s in result["steps"]]
    for row in result["rows"] + result["ambiguous"]:
        row["service"] = _element(manifest, row["service"]["discipline"], row["service"]["id"])
        row["host"] = _element(manifest, row["host"]["discipline"], row["host"]["id"])
    verifier = None
    check = directory / "containment-check.json"
    if check.is_file():
        expected, open_hosts = rules.verifier_r2(read(check), masks, services=services)
        verifier = {"source": "containment-check.json", **rules.compare(result["rows"], expected, "embedded"),
                    "openHosts": open_hosts}
    recording = demo_containment.recording(directory)
    return {**result, "verifier": verifier, "bundleId": bundle_id, "source": source, "livePairsEqualRecorded": same,
            "backendMs": backend_ms, "warmup": warmup,
            "recordedAt": None if source == "live" or recording is None else recording["recordedAt"]}


@router.post("/rule")
def rule(body: RuleRequest, request: Request):
    result = _with_recordings("rule", body, request, lambda: _rule(body, request), prefer_recorded=True)
    return _with_floors(result, body)


def _with_floors(result, body):
    """Each row's floor from floors.json: its host's IFC storey (an opening takes its host's), the floor the
    request's `floors` filter selects by. Added on the way out, so recorded answers carry it too."""
    _, directory, _, _ = demo_bundle(body.bundleId)
    if not (directory / "floors.json").is_file():
        return result
    index = read(directory / "floors.json", "backend.prepare_ifc_floors")
    if body.rule == "openings-use":
        floor_of = lambda row: index["datasets"]["openings"][row["opening"]]
    else:
        floor_of = lambda row: index["elements"][row["host"]["discipline"]][row["host"]["id"]]
    # New dicts: a recorded answer may be cached.
    return {**result, "rows": [{**row, "floor": floor_of(row)} for row in result.get("rows", [])]}


def _rule(body: RuleRequest, request: Request):
    import numpy as np

    bundle_id, directory, manifest, fire = demo_bundle(body.bundleId)
    floors = floor_index(directory, body.floors)
    if body.floors and any(not 0 <= f < len(manifest.get("floors", [])) for f in body.floors):
        raise DemoApiError(422, f"Floors are numbered 0 to {len(manifest.get('floors', [])) - 1}.")
    wanted = set(body.floors) if body.floors else None
    if body.rule == "embedded-in-rated":
        return _rule_r2(body, request, bundle_id, directory, manifest, fire, floors, wanted)
    cells = _cells(fire, body)
    recorded = rules.recorded_joins(directory)
    masks = rules.join_masks(fire, body.rule, service_counts={s: len(manifest["elements"][s]) for s in body.services},
                             min_rating=body.minRating, services=body.services,
                             groups=set(body.groups) if body.groups else None, floors=wanted, floor_index=floors)
    source = source_of(body.source)
    metrics, warmup = {}, None
    if source == "live":
        runner = request.app.state.pierce_runner
        jobs = [_job(bundle_id, directory, manifest, c, fire, demo_query.worker_masks(*masks[(c["a"], c["b"])]))
                for c in cells]
        warmers = [_masks_warmer(bundle_id, directory, manifest, fire)]
        results, warmup = _live(request, jobs, warmup_jobs=jobs + warmers)
        joins = {}
        for cell, result in zip(cells, results):
            joins[(cell["a"], cell["b"])] = np.asarray(result["pairs"], dtype=np.int64).reshape(-1, 2)
            metrics[(cell["a"], cell["b"])] = _metrics(result, runner)
        # Each masked join must equal the recorded whole join, filtered (the worker's contract).
        same = all(np.array_equal(joins[key], rules.keep(recorded[key], masks[key])) for key in joins)
    else:
        joins, same = {key: rules.keep(recorded[key], masks[key]) for key in ((c["a"], c["b"]) for c in cells)}, True

    rules.prepare(manifest, fire)  # the per-dataset indexes, once per bundle: not part of a request's set operations
    started = time.perf_counter()
    if body.rule == "through-rated-no-opening":
        result = rules.r1(fire, joins, min_rating=body.minRating, services=body.services,
                          groups=set(body.groups) if body.groups else None, floors=wanted, floor_index=floors)
    else:
        result = rules.r3(fire, joins, min_rating=body.minRating, services=body.services, floors=wanted,
                          floor_index=floors)
    backend_ms = (time.perf_counter() - started) * 1000

    for step in result["steps"]:
        if step["kind"] == "pierce":
            dataset = "skins" if "skins" in step["label"] else "openings"
            used = [(dataset, s) for s in body.services]
            step["cells"] = [{"a": a, "b": b, "metrics": metrics.get((a, b))} for a, b in used]
            step["ms"] = sum(metrics[key]["queryMs"] for key in used) if metrics else None
            step["masksAppliedBy"] = MASKED_BY_WORKER if source == "live" else MASKED_BY_BACKEND
        else:
            step["ms"] = None
    result["query"]["plan"] = [f"{'Pierce' if s['kind'] == 'pierce' else 'backend'}: {s['label']}"
                               for s in result["steps"]]

    verifier = None
    if body.rule == "through-rated-no-opening":
        for row in result["rows"]:
            row["service"] = _element(manifest, row["service"]["discipline"], row["service"]["id"])
            row["host"] = _element(manifest, row["host"]["discipline"], row["host"]["id"])
        check = directory / "fire-check.json"
        if check.is_file():
            expected = rules.verifier_r1(read(check), min_rating=body.minRating, services=body.services,
                                         groups=set(body.groups) if body.groups else None, floors=wanted,
                                         floor_index=floors)
            found = [{"service": {"discipline": r["service"]["discipline"], "id": r["service"]["id"]},
                      "host": {"discipline": r["host"]["discipline"], "id": r["host"]["id"]}} for r in result["rows"]]
            verifier = {"source": "fire-check.json", **rules.compare(found, expected)}
    else:
        check = directory / "fire-check.json"
        if check.is_file():
            verifier = {"source": "fire-check.json",
                        **rules.verifier_r3(read(check), fire["datasets"]["openings"]["elements"], result["rows"],
                                            services=body.services)}
    return {**result, "verifier": verifier, "bundleId": bundle_id, "source": source, "livePairsEqualRecorded": same,
            "backendMs": backend_ms, "warmup": warmup,
            # Replay: the fire joins were run and verified by Pierce when the fire datasets were prepared.
            "recordedAt": None if source == "live" else fire.get("preparedAt")}


@router.post("/paper-scale/pierce")
def paper_scale_pierce(body: PaperScaleRequest, request: Request):
    """Pierce live on the 1^3 or 3^3 block, in the paper's mode (closest hit per edge ray), every query sized.

    The block is loaded next to whatever the worker holds, warmed up for PAPER_SCALE_WARMUP_S with the same loop, then
    queried back to back until the queries' own native time fills `windowMs`, and unloaded. The answer count is
    counted, not derived. Sized from the recorded race's exact count when it exists (one hash attempt), otherwise
    from the worker's grid estimate. Never compare this run with the recorded baselines: it is a different session.
    """
    import statistics

    started = time.perf_counter()
    if source_of("live") != "live":
        raise DemoApiError(422, "This backend answers from recordings only; the recorded race is in paper-scale.json.",
                           "not_recorded")
    directory = PAPER_SCALE_ROOT / body.block
    paths = (directory / "a.pre", directory / "b.pre")
    blocks = PAPER_SCALE_ROOT / "blocks.json"
    if not blocks.is_file() or not all(path.is_file() for path in paths):
        raise DemoApiError(422, f"The {body.block} block is not prepared (python -m backend.prepare_paper_scale, then "
                                "its .pre files).", "not_available")
    block = read(blocks)["blocks"][body.block]
    counts = (block["vessels"]["objects"], block["nuclei"]["objects"])
    recorded = None
    if PAPER_SCALE_RECORDED.is_file():
        race = read(PAPER_SCALE_RECORDED)
        point = next((p for p in race["points"] if p["id"] == body.block), None)
        if point is not None and point.get("pairs"):
            recorded = {"pairs": point["pairs"], "measuredAt": race["measuredAt"]}
    runner = request.app.state.pierce_runner
    try:
        loop = runner.repeat_query(f"paper-{body.block}", paths, counts, body.windowMs, PAPER_SCALE_WARMUP_S,
                                   expected_pairs=recorded["pairs"] if recorded else None, collect_all_hits=False)
    except DemoError as error:
        if error.status_code == 409 and not error.code:
            error.code = "busy"
        raise
    return {"block": body.block, "vessels": counts[0], "nuclei": counts[1], "windowMs": body.windowMs,
            "warmupS": PAPER_SCALE_WARMUP_S, "warmupQueries": loop["warmupQueries"],
            "completedMs": [round(value, 3) for value in loop["completedMs"]],
            "answered": len(loop["completedMs"]),
            "queryMedianMs": statistics.median(loop["nativeMs"]) if loop["nativeMs"] else None,
            "queryMinMs": min(loop["nativeMs"], default=None), "queryMaxMs": max(loop["nativeMs"], default=None),
            "pairs": loop["resultCount"], "hashAttempts": loop["hashAttempts"],
            "sizing": {"source": "recorded" if recorded else "grid-estimate", "pairs": loop["sizedPairCount"]},
            "gridEstimate": loop["estimatedPairCount"],
            # The recorded race's exact pairs (Pierce = Face = TOUCH there); null before it is recorded.
            "recordedPairs": recorded["pairs"] if recorded else None,
            "pairsEqualRecorded": loop["resultCount"] == recorded["pairs"] if recorded else None,
            "recordedAt": recorded["measuredAt"] if recorded else None,
            "loadMs": loop["loadMs"], "source": "live", "backendMs": (time.perf_counter() - started) * 1000}
