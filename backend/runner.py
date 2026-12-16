"""Small native Pierce runner; all paths are relative to the checkout, not cwd."""

import json
import math
import logging
from pathlib import Path
import re
from statistics import median
import subprocess
import sys
import tempfile
import threading
import queue
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
# A worker response is one JSON line; a pair list or a sweep can take tens of megabytes.
MAX_RESPONSE_LINE = 64 << 20
sys.path.insert(0, str(ROOT / "Pierce"))
from benchmarks.common.executables import pierce_executable
from .catalog import CATALOG, prepared_workload, workload_paths
from .paths import demo_dir


class DemoError(Exception):
    def __init__(self, message: str, status_code: int = 500, code=None, details=None):
        super().__init__(message)
        self.status_code = status_code
        self.code, self.details = code, details


def parse_metrics(data: dict, stdout: str) -> dict:
    """Use microseconds to avoid rounding small GPU phases to zero milliseconds."""
    def duration(value):
        if not isinstance(value, dict):
            raise ValueError("Missing timing measurement")
        result = value.get("duration_us")
        if isinstance(result, bool) or not isinstance(result, (int, float)):
            raise ValueError("Missing or nonnumeric duration_us")
        if not math.isfinite(result) or result < 0:
            raise ValueError("Invalid duration_us")
        return result

    try:
        total = duration(data["total"])
        phases = {}
        for key, measurement in data["phases"].items():
            name = re.sub(r"_\d+$", "", key.lower())
            phases[name] = phases.get(name, 0) + duration(measurement)
        raytrace = [value for key, value in phases.items() if key.startswith("raytrace_")]
        if not raytrace or "gpu deduplication" not in phases or "download results" not in phases:
            raise ValueError("Expected two-pass query phases are missing")
        query = sum(raytrace) + phases["gpu deduplication"] + phases["download results"]
        matches = re.findall(r"^Unique object pairs:\s*(\d+)\s*$", stdout, re.MULTILINE)
        if len(matches) != 1:
            raise ValueError("Expected one Unique object pairs summary")
        return {"overallTimeMs": total / 1000, "queryTimeMs": query / 1000,
                "resultCount": int(matches[0])}
    except (KeyError, TypeError, AttributeError, ValueError, OverflowError) as error:
        raise DemoError(f"Invalid Pierce output: {error}. See the run files in .demo/runs.") from error


class PierceRunner:
    """Own one native worker; its reader threads never perform GPU operations."""

    def __init__(self, root: Path = ROOT, timeout: float = 120):
        self.root = root.resolve()
        self.executable = pierce_executable(self.root / "Pierce" / "pierce", "query", "pierce_worker")
        self.data_dir = demo_dir(self.root) / "data"
        self.runs_dir = self.root / ".demo" / "runs"
        self.timeout = timeout
        self.lock = threading.Lock()
        self.process = None
        self.responses = None
        self.readers = []
        self.session_dir = None
        self.operation = None
        self.operation_workload = None
        self.resident = {}
        self.ifc_counts = {}
        self.ifc_paths = {}
        self.memory = None
        self.checkpoints = []
        self.workload_errors = {}
        self.last_error = None
        self.runtime_initialization_ms = 0
        self.last_status = None
        self.last_gpu_end = None
        self.last_directions = {}

    def _invalidate(self):
        self.last_status = None
        self.last_gpu_end = None
        self.resident = {}
        self.memory = None
        self.checkpoints = []
        self.runtime_initialization_ms = 0

    def health(self) -> dict:
        issues = []
        if not self.executable.is_file():
            issues.append("Pierce worker missing. Rebuild Pierce query with .\\Pierce\\build_windows.ps1 -Only query.")
        elif not self.ptx_path():
            issues.append("mesh_overlap_edges.ptx missing. Rebuild Pierce query and keep PTX files in place.")
        alive = self.process is not None and self.process.poll() is None
        if self.process is not None and not alive:
            self._invalidate()
            self.last_error = "Pierce worker stopped. Load a workload to start it again."
        return {"ready": not issues, "running": self.lock.locked(), "issues": issues,
                "workerAvailable": alive, "operation": self.operation,
                "operationWorkload": self.operation_workload, "memory": self.memory,
                "checkpoints": self.checkpoints, "lastError": self.last_error}

    def workloads(self):
        self.health()
        return [self.workload(workload_id) for workload_id in CATALOG]

    def workload(self, workload_id):
        info = prepared_workload(self.root, workload_id)
        resident = self.resident.get(workload_id)
        return {**info, "loaded": resident is not None,
                "loadInfo": {"datasetLoadMs": resident["datasetLoadMs"],
                             "runtimeInitializationMs": self.runtime_initialization_ms} if resident else None,
                "completedQueries": resident["completedQueries"] if resident else 0,
                "datasetGpuBytes": resident["datasetGpuBytes"] if resident else 0,
                "lastResult": resident["lastResult"] if resident else None,
                "lastError": self.workload_errors.get(workload_id)}

    def ptx_path(self) -> Path | None:
        return next((directory / "mesh_overlap_edges.ptx" for directory in
                     (self.executable.parent, self.executable.parent.parent, self.executable.parent.parent.parent)
                     if (directory / "mesh_overlap_edges.ptx").is_file()), None)

    def containment_available(self) -> bool:
        """Whether the worker can run containment and intersection: runtime_containment.ptx lies next to the overlap
        module (plan A5; RUNTIME.md, Containment and intersection)."""
        ptx = self.ptx_path()
        return ptx is not None and (ptx.parent / "runtime_containment.ptx").is_file()

    BUILD_COMMAND = ". .\\.worktree-env.ps1; .\\Pierce\\build_windows.ps1 -Environment $env:PIERCE_CONDA_ENV -Only query"

    def _start(self):
        if self.process is not None and self.process.poll() is None:
            return
        if not self.executable.is_file():
            raise DemoError(f"The Pierce worker is not built: {self.executable} is missing. Build it with "
                            f"{self.BUILD_COMMAND}", 503)
        if not self.ptx_path():
            raise DemoError(f"mesh_overlap_edges.ptx is missing next to {self.executable}. Rebuild with "
                            f"{self.BUILD_COMMAND}", 503)
        self._stop()
        self.runs_dir.mkdir(parents=True, exist_ok=True)
        self.session_dir = Path(tempfile.mkdtemp(prefix="worker-", dir=self.runs_dir))
        responses = queue.Queue()
        try:
            process = subprocess.Popen([str(self.executable), "--ptx", str(self.ptx_path())],
                                       cwd=self.session_dir, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="strict",
                                       bufsize=1)
        except OSError as error:
            raise DemoError(f"Could not launch {self.executable}: {error}. If a DLL is missing, load .worktree-env.ps1 "
                            "first: it activates the Conda env that holds the worker's DLLs.") from error
        self.process, self.responses = process, responses

        def read_responses():
            try:
                while True:
                    line = process.stdout.readline(MAX_RESPONSE_LINE)
                    if not line:
                        break
                    if not line.endswith("\n"):
                        raise ValueError("Worker response exceeded framing limit")
                    responses.put(line)
            except (OSError, UnicodeError, ValueError) as error:
                responses.put(error)
            finally:
                responses.put(EOFError("Pierce worker closed its output"))
                process.stdout.close()

        def read_diagnostics():
            try:
                with (self.session_dir / "stderr.log").open("w", encoding="utf-8") as log:
                    while True:
                        chunk = process.stderr.read(4096)
                        if not chunk:
                            break
                        log.write(chunk)
                        log.flush()
            except (OSError, UnicodeError):
                pass
            finally:
                process.stderr.close()

        self.readers = [threading.Thread(target=read_responses, daemon=True),
                        threading.Thread(target=read_diagnostics, daemon=True)]
        for thread in self.readers:
            thread.start()

    def _stop(self):
        process, self.process = self.process, None
        self._invalidate()
        if process is not None:
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
            if process.stdin:
                try:
                    process.stdin.close()
                except OSError:
                    pass
        for thread in self.readers:
            thread.join(timeout=5)
        self.readers = []
        self.responses = None

    def _exchange(self, command, version=3, **arguments):
        request_id = uuid.uuid4().hex
        request = {"version": version, "id": request_id, "command": command, **arguments}
        start = time.perf_counter()
        response = None
        try:
            if self.process is None or self.process.poll() is not None:
                raise EOFError("Pierce worker is unavailable")
            self.process.stdin.write(json.dumps(request) + "\n")
            self.process.stdin.flush()
            try:
                line = self.responses.get(timeout=self.timeout)
            except queue.Empty as error:
                raise TimeoutError("Pierce operation timed out") from error
            if isinstance(line, Exception):
                raise line
            response = json.loads(line)
            if (not isinstance(response, dict) or type(response.get("version")) is not int or
                    response["version"] != version or response.get("id") != request_id or
                    type(response.get("ok")) is not bool):
                raise ValueError("Invalid worker response or request ID")
            if not response["ok"]:
                if not isinstance(response.get("error"), str):
                    raise ValueError("Invalid worker error")
                if isinstance(response.get("data"), dict):
                    self._apply_status(response["data"])
                if response.get("code") == "memory_budget_exceeded":
                    details = response.get("details")
                    if not isinstance(details, dict):
                        raise ValueError("Memory error details missing")
                    for key in ("requiredBytes", "availableBytes", "reservedBytes"):
                        self._number(details, key, integer=True)
                    raise DemoError(response["error"], 422, "memory_budget_exceeded", details)
                if response.get("code") == "not_available":  # a protocol-4 option this build cannot run
                    raise DemoError(response["error"], 422, "not_available")
                raise DemoError(response["error"])
            if not isinstance(response.get("data"), dict):
                raise ValueError("Worker response data missing")
            self._apply_status(response["data"])
            return response["data"]
        except DemoError:
            raise
        except (OSError, UnicodeError, ValueError, EOFError, TimeoutError) as error:
            self._stop()
            status = 504 if isinstance(error, TimeoutError) else 500
            raise DemoError(f"{error}. Load cubes to restart Pierce. Logs: {self.session_dir}", status) from error
        finally:
            self._log("requests.jsonl", {"request": request, "response": self._loggable(response),
                                         "backendOperationMs": (time.perf_counter() - start) * 1000})

    @staticmethod
    def _loggable(response):
        """The response without its pair list and pair hits: logging every pair cost more than the query itself."""
        data = response.get("data") if isinstance(response, dict) else None
        if not isinstance(data, dict):
            return response
        if isinstance(data.get("resultPairs"), list):
            data = {**data, "resultPairs": f"{len(data['resultPairs'])} pairs (not logged)"}
            if isinstance(data.get("resultFlags"), list):
                data["resultFlags"] = f"{len(data['resultFlags'])} flags (not logged)"
        hits = data.get("pairHits")
        if isinstance(hits, dict):
            data = {**data, "pairHits": {**hits, **{key: f"{len(hits[key])} rows (not logged)"
                                                    for key in ("hits", "raysA", "raysB") if isinstance(hits.get(key), list)}}}
        return {**response, "data": data} if data is not response["data"] else response

    def _log(self, name, record):
        if self.session_dir:
            try:
                with (self.session_dir / name).open("a", encoding="utf-8") as log:
                    log.write(json.dumps(record) + "\n")
            except OSError:
                logging.exception("Could not write Pierce diagnostic log")

    @staticmethod
    def _number(data, key, integer=False):
        value = data.get(key)
        if (type(value) not in (int, float) or not math.isfinite(value) or value < 0 or
                (integer and type(value) is not int)):
            raise ValueError(f"Invalid worker measurement: {key}")
        return value

    def _apply_status(self, data):
        pairs = data.get("pairs")
        if not isinstance(pairs, list):
            raise ValueError("Worker pair registry missing")
        initialization = self._number(data, "runtimeInitializationUs") / 1000
        memory = data.get("memory")
        if memory is not None:
            if not isinstance(memory, dict) or not isinstance(memory.get("device"), str):
                raise ValueError("Invalid GPU snapshot")
            for key in ("totalBytes", "freeBytes", "reservedBytes"):
                self._number(memory, key, integer=True)
        checkpoints = data.get("checkpoints")
        if not isinstance(checkpoints, list):
            raise ValueError("Invalid allocation checkpoints")
        resident = {}
        handles = set()
        for pair in pairs:
            if not isinstance(pair, dict):
                raise ValueError("Invalid pair status")
            key, handle = pair.get("key"), pair.get("pairHandle")
            if (key not in CATALOG and key not in self.ifc_counts) or key in resident or not isinstance(handle, str) or not handle or handle in handles:
                raise ValueError("Invalid workload key or pair handle")
            handles.add(handle)
            result = raw = pair.get("lastResult")
            count = self._number(pair, "completedQueries", integer=True)
            if result is not None:
                if not isinstance(result, dict):
                    raise ValueError("Invalid query metrics")
                result_count = self._number(result, "resultCount", integer=True)
                phases = result.get("phaseTimingsUs")
                if not isinstance(phases, dict):
                    raise ValueError("Invalid query phase timings")
                phase_timings = {name: self._number(phases, name, integer=True) / 1000
                                 for name in ("estimation", "trace", "compaction", "download")}
                for name in ("masks", "containment"):  # protocol 4; containment from plan A5 on
                    if name in phases:
                        phase_timings[name] = self._number(phases, name, integer=True) / 1000
                # Workers built before the trace was split by direction report only its total.
                trace_directions = None
                if "traceAToB" in phases or "traceBToA" in phases:
                    trace_directions = [self._number(phases, name, integer=True) / 1000 for name in ("traceAToB", "traceBToA")]
                counts = self.ifc_counts[key] if key in self.ifc_counts else (CATALOG[key]["countA"], CATALOG[key]["countB"])
                result = {"workloadId": key, "queryExecutionMs": self._number(result, "queryExecutionUs") / 1000,
                          "benchmarkPhaseSumMs": self._number(result, "benchmarkPhaseSumUs") / 1000,
                          "phaseTimingsMs": phase_timings, "traceDirectionsMs": trace_directions,
                          "resultCount": result_count, "completedQueries": count,
                          "actualSelectivity": result_count / (counts[0] * counts[1]),
                          "rawHitCount": self._number(result, "rawHitCount", integer=True),
                          "estimatedPairCount": self._number(result, "estimatedPairCount", integer=True),
                          # Older workers size only from the estimate and do not report this field.
                          "sizedPairCount": self._number(result, "sizedPairCount", integer=True)
                          if "sizedPairCount" in result else self._number(result, "estimatedPairCount", integer=True),
                          "hashAttempts": self._number(result, "hashAttempts", integer=True) if "hashAttempts" in result else 1,
                          "hashTableBytes": self._number(result, "hashTableBytes", integer=True),
                          "resultBufferBytes": self._number(result, "resultBufferBytes", integer=True),
                          **self._v4_result(raw)}
            if bool(count) != (result is not None):
                raise ValueError("Query count and metrics disagree")
            resident[key] = {"pairHandle": handle, "datasetLoadMs": self._number(pair, "datasetLoadUs") / 1000,
                             "datasetGpuBytes": self._number(pair, "datasetGpuBytes", integer=True),
                             "completedQueries": count, "lastResult": result}
        self.resident, self.memory, self.checkpoints = resident, memory, checkpoints
        self.runtime_initialization_ms = initialization
        self.last_status = data

    @classmethod
    def _v4_result(cls, raw):
        """The fields a protocol-4 reply adds to lastResult (RUNTIME.md), validated; empty for a version-3 reply."""
        if "program" not in raw:
            return {}

        def pair_of(key, kind, nullable=False):
            value = raw.get(key)
            if value is None and nullable:
                return None
            if not isinstance(value, list) or len(value) != 2:
                raise ValueError(f"Invalid worker measurement: {key}")
            if kind is str:
                if not all(isinstance(item, str) for item in value):
                    raise ValueError(f"Invalid worker measurement: {key}")
                return value
            return [cls._number({key: item}, key, integer=True) for item in value]

        for key in ("predicate", "directions", "program"):
            if not isinstance(raw.get(key), str):
                raise ValueError(f"Invalid worker measurement: {key}")
        offset = raw.get("offset")  # the move the query applied; [0, 0, 0] without one
        if offset is not None and (not isinstance(offset, list) or len(offset) != 3 or not all(
                type(v) in (int, float) and math.isfinite(v) for v in offset)):
            raise ValueError("Invalid worker measurement: offset")
        return {"predicate": raw["predicate"], "directions": raw["directions"], "program": raw["program"],
                "selectedObjects": pair_of("selectedObjects", int), "sourceSelection": pair_of("sourceSelection", str),
                "activeEdges": pair_of("activeEdges", int),
                "rawHitsByDirection": pair_of("rawHitsByDirection", int, nullable=True),
                "offset": None if offset is None else [float(v) for v in offset],
                "containment": cls._containment(raw) if raw["predicate"] != "overlap" else None}

    CONTAINMENT_COUNTS = ("containees", "containers", "containersSkipped", "inside", "ambiguous", "reruns", "overflow")

    @classmethod
    def _containment(cls, raw):
        """lastResult.containment of a containment or intersection query (RUNTIME.md), validated, times in ms.

        Per tested direction (`bInA`: B's objects inside A's, `aInB`; null when not tested): containees (selected,
        with triangles), containers (selected and closed), containersSkipped (selected, with triangles, not closed),
        inside, ambiguous, reruns (containees rerun with 512 slots), overflow (containees whose pairs are missing)."""
        block = raw.get("containment")
        if not isinstance(block, dict) or block.get("direction") not in ("bInA", "aInB", "both"):
            raise ValueError("Invalid worker measurement: containment")
        tested = {}
        for name in ("bInA", "aInB"):
            stats = block.get(name)
            if stats is None:
                tested[name] = None
                continue
            if not isinstance(stats, dict):
                raise ValueError(f"Invalid worker measurement: containment.{name}")
            tested[name] = {**{key: cls._number(stats, key, integer=True) for key in cls.CONTAINMENT_COUNTS},
                            "ms": cls._number(stats, "us") / 1000}
        expected = {"bInA": ("bInA",), "aInB": ("aInB",), "both": ("bInA", "aInB")}[block["direction"]]
        if tuple(name for name in ("bInA", "aInB") if tested[name] is not None) != expected:
            raise ValueError("Invalid worker measurement: containment directions")
        return {"direction": block["direction"],
                "overlapPairCount": cls._number(block, "overlapPairCount", integer=True),
                "setupMs": cls._number(block, "setupUs") / 1000, **tested,
                "ambiguous": cls._number(raw, "containmentAmbiguous", integer=True),
                "overflow": cls._number(raw, "containmentOverflow", integer=True)}

    def run_ifc_matrix(self, jobs):
        """Load (if needed) and query each `(key, (pathA, pathB), (countA, countB), expectedPairs)` job under one lock.

        `expectedPairs` (or None) sizes the hash table instead of Pierce's estimate; the result pairs are the same.
        A job may carry a fifth element, `options`: a dict of protocol-4 query fields (`maskA`, `maskB`). A job
        with options, even an empty dict, is sent as protocol 4; one without is sent exactly as before (version 3).

        The worker shares a dataset between pairs that name the same file, so a cell only reads, uploads
        and indexes the files that no resident IFC pair holds yet. The native counters must confirm that.
        """
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            self._start()
            return [self._run_ifc_cell(*job) for job in jobs]
        finally:
            self.lock.release()

    # A laptop GPU idles at a low clock, and one matrix pass is only ~20 ms of GPU work: a pass right after a pause
    # ends before the clock ramps up (measured 154 ms instead of 18 ms for the Sixty5 matrix). Timed passes
    # therefore follow untimed warm-up passes, which repeat until three in a row agree.
    WARMUP_MIN_S = 0.5
    WARMUP_MAX_S = 4.0
    WARMUP_TOLERANCE = 1.15

    def time_ifc_matrix(self, jobs, runs=5, warmup_jobs=None, warm_hold_s=None, short_warmup_s=None, phases="last"):
        """Warm the GPU up with untimed passes over `warmup_jobs` (default `jobs`), then time `runs` passes over
        `jobs`, all under one lock. Repeating one ~2 ms join keeps the GPU too idle to raise its clock (measured: it
        settles at 5.8 ms instead of 2 ms), so a single join warms up with the whole matrix.

        Returns (results, warmup). Each result is the last pass's, with queryExecutionMs replaced by the median
        of the timed passes (queryRunsMs keeps them all). Datasets load during the warm-up, so its loading
        counters are part of `warmup`. With runs=0 it only loads and warms up.

        When every job is resident, the time since the GPU last finished work picks the warm-up (`kind`): under
        `warm_hold_s` seconds none (the clock is still up), under `short_warmup_s` a short one over `jobs` alone
        that stops as soon as three passes agree, otherwise the full one. Without either option it is always full.
        `phases="median"` reports the phases (and every other field) of the pass whose time is the median, so they
        add up to the reported query time; "last" keeps the last pass's.
        """
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            self._start()
            warmup = self._warm_up(jobs, warmup_jobs, warm_hold_s, short_warmup_s)
            passes = [[self._run_ifc_cell(*job) for job in jobs] for _ in range(runs)]
            self.last_gpu_end = time.perf_counter()
        finally:
            self.lock.release()
        if not passes:
            return [], warmup
        results = []
        for index, last in enumerate(passes[-1]):
            times = [timed[index]["queryExecutionMs"] for timed in passes]
            chosen = last
            if phases == "median":
                order = sorted(range(len(passes)), key=lambda p: times[p])
                chosen = passes[order[len(order) // 2]][index]
            results.append({**chosen, "queryExecutionMs": median(times), "queryRunsMs": times})
        return results, warmup

    def _warm_up(self, jobs, warmup_jobs, warm_hold_s, short_warmup_s):
        """The warm-up `time_ifc_matrix` describes, run under the caller's lock."""
        idle = None if self.last_gpu_end is None else time.perf_counter() - self.last_gpu_end
        resident = idle is not None and all(job[0] in self.resident for job in jobs)
        if resident and warm_hold_s is not None and idle < warm_hold_s:
            warmup = {"kind": "none", "passes": 0, "ms": 0.0, "settled": None,
                      "datasetReads": 0, "datasetUploads": 0, "indexBuilds": 0, "loadMs": 0.0}
        elif resident and short_warmup_s is not None and idle < short_warmup_s:
            warmup = {"kind": "short", **self._warm_ifc(jobs, min_s=0.0)}
        else:
            warmup = {"kind": "full", **self._warm_ifc(warmup_jobs or jobs)}
        warmup["idleMs"] = None if idle is None else idle * 1000
        return warmup

    def sweep_ifc(self, job, offsets, runs=3, warmup_jobs=None, warm_hold_s=None, short_warmup_s=None):
        """Count one IFC job's pairs at many offsets with the worker's `sweep` (protocol 4), `runs` times.

        `job` is a runner job whose options hold its masks (no offset); `offsets` are [dx, dy, dz] moves of the
        job's A side. The warm-up is time_ifc_matrix's, over the job queried without a move. Returns (sweeps,
        warmup): one parsed sweep per run (`_sweep_result`), in run order.
        """
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            self._start()
            warmup = self._warm_up([job], warmup_jobs, warm_hold_s, short_warmup_s)
            key, _, _, expected_pairs, *rest = job
            options = rest[0] if rest else {}
            sizing = {"expectedPairCount": expected_pairs} if expected_pairs else {}
            sweeps = []
            for _ in range(runs):
                data = self._exchange("sweep", version=4, pairHandle=self.resident[key]["pairHandle"],
                                      offsets=offsets, collectAllHits=True, **sizing, **options)
                sweeps.append(self._sweep_result(data.get("sweep"), len(offsets)))
            self.last_gpu_end = time.perf_counter()
        finally:
            self.lock.release()
        return sweeps, warmup

    @classmethod
    def _sweep_result(cls, sweep, count):
        """A worker sweep reply (RUNTIME.md, Sweep) validated, with times in ms; raises DemoError if malformed."""
        try:
            if not isinstance(sweep, dict) or not isinstance(sweep.get("points"), list) or len(sweep["points"]) != count:
                raise ValueError("sweep points missing")
            if type(sweep.get("estimateCached")) is not bool:
                raise ValueError("estimateCached")
            fields = cls._v4_result({**sweep, "program": "sweep", "rawHitsByDirection": None})
            points = []
            for point in sweep["points"]:
                offset = point.get("offset") if isinstance(point, dict) else None
                if (not isinstance(offset, list) or len(offset) != 3
                        or not all(type(v) in (int, float) and math.isfinite(v) for v in offset)
                        or not isinstance(point.get("program"), str)):
                    raise ValueError("sweep point")
                points.append({"offset": [float(v) for v in offset],
                               "resultCount": cls._number(point, "resultCount", integer=True),
                               "queryMs": cls._number(point, "queryUs") / 1000,
                               "traceMs": cls._number(point, "traceUs") / 1000,
                               "hashAttempts": cls._number(point, "hashAttempts", integer=True),
                               "sizedPairCount": cls._number(point, "sizedPairCount", integer=True),
                               "hashTableBytes": cls._number(point, "hashTableBytes", integer=True),
                               "program": point["program"]})
            return {"sweepMs": cls._number(sweep, "sweepUs") / 1000,
                    "estimationMs": cls._number(sweep, "estimationUs") / 1000,
                    "estimateCached": sweep["estimateCached"], "masksMs": cls._number(sweep, "masksUs") / 1000,
                    "estimatedPairCount": cls._number(sweep, "estimatedPairCount", integer=True),
                    "sizedPairCount": cls._number(sweep, "sizedPairCount", integer=True),
                    "predicate": fields["predicate"], "directions": fields["directions"],
                    "selectedObjects": fields["selectedObjects"], "activeEdges": fields["activeEdges"],
                    "sourceSelection": fields["sourceSelection"], "points": points}
        except ValueError as error:
            raise DemoError(f"Worker returned an invalid sweep ({error}). Rebuild pierce_worker if needed.") from error

    def pair_hits(self, job, object_a, object_b, offset=None, limit=None, load=True):
        """Every edge ray of two objects and every hit between them: one diagnostic query (protocol 4,
        `collectPairHits`), not a timed join. `job` names the pair (its options are not sent: masks must not go
        with pair hits); `offset` moves the job's A side. Returns the validated `pairHits`, whether the join finds
        the pair, and the query's lastResult. Coordinates are in the worker's frame: A moved by `offset`.
        With `load=False` a job that is not resident fails (409) instead of being loaded, and no worker is started.
        """
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            key, paths, counts, expected_pairs, *_ = job
            if not (0 <= object_a < counts[0] and 0 <= object_b < counts[1]):
                raise DemoError("Pair hits need object ids of the pair's datasets.", 422)
            if not load and key not in self.resident:
                raise DemoError("The join is not on the GPU. Run it to load it.", 409)
            self._start()
            if key not in self.resident:
                self._run_ifc_cell(key, paths, counts, expected_pairs, {})
            collect = {"objectA": object_a, "objectB": object_b, **({"limit": limit} if limit else {})}
            # Restricted to one object per side, the query finds at most this one pair.
            data = self._exchange("query", version=4, pairHandle=self.resident[key]["pairHandle"], includePairs=True,
                                  expectedPairCount=1, collectPairHits=collect,
                                  **({"offset": offset} if offset else {}))
            self.last_gpu_end = time.perf_counter()
            pairs = data.get("resultPairs")
            if pairs not in ([], [[object_a, object_b]]):
                raise DemoError("Worker returned another pair than the one asked for.")
            hits = self._pair_hits_result(data.get("pairHits"), object_a, object_b)
            return {**hits, "found": bool(pairs), "result": self.resident[key]["lastResult"]}
        finally:
            self.lock.release()

    @staticmethod
    def _pair_hits_result(hits, object_a, object_b):
        """A worker `pairHits` reply (RUNTIME.md, Pair hits) validated; raises DemoError if malformed."""
        def rows(value, width, name):
            if not isinstance(value, list) or any(
                    not isinstance(row, list) or len(row) != width
                    or not all(type(v) in (int, float) and math.isfinite(v) for v in row) for row in value):
                raise DemoError(f"Worker returned invalid pair hits ({name}).")
            return value

        if (not isinstance(hits, dict) or hits.get("objectA") != object_a or hits.get("objectB") != object_b
                or type(hits.get("hitCount")) is not int or type(hits.get("truncated")) is not bool
                or type(hits.get("limit")) is not int):
            raise DemoError("Worker returned invalid pair hits.")
        found = rows(hits.get("hits"), 13, "hits")
        if any(row[0] not in (0, 1) for row in found):
            raise DemoError("Worker returned invalid pair hits (direction).")
        return {"raysA": rows(hits.get("raysA"), 7, "raysA"), "raysB": rows(hits.get("raysB"), 7, "raysB"),
                "hits": found, "hitCount": hits["hitCount"], "truncated": hits["truncated"], "limit": hits["limit"]}

    def repeat_query(self, key, paths, counts, window_ms, warmup_s=1.0, expected_pairs=None, collect_all_hits=None):
        """Load a pair and query it back to back until the queries' own time fills `window_ms`.

        Each query is one worker request doing the full native query (the result is copied to the host; only the
        pair list stays out of the reply). Only the native query time counts: the clock is the running sum of the
        queries' measured queryExecutionMs, so the request to the worker and the reply add nothing. Before the
        window, `warmup_s` of the same loop lets the GPU clock ramp up. The pair is unloaded afterwards. Returns
        when each query finished on that clock, the native time of each query, and the result count.

        `expected_pairs` sizes every query's hash table (an exact count gives one attempt) and `collect_all_hits`
        picks the hit mode; left out, the queries are exactly the scale page's (worker defaults). The extra fields
        (load time, attempts, sizing) are only read from the worker's replies.
        """
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            self._start()
            self.ifc_counts[key] = counts  # registers the pair with the runner, as for IFC cells
            self._exchange("load", key=key, mesh1=str(paths[0]), mesh2=str(paths[1]))
            handle, load_ms = self.resident[key]["pairHandle"], self.resident[key]["datasetLoadMs"]
            query = {**({"expectedPairCount": expected_pairs} if expected_pairs else {}),
                     **({"collectAllHits": collect_all_hits} if collect_all_hits is not None else {})}
            warm_until = time.perf_counter() + warmup_s
            warmup = 0
            while time.perf_counter() < warm_until:
                self._exchange("query", pairHandle=handle, **query)
                warmup += 1
            completed, native, attempts = [], [], []
            elapsed = 0.0
            while True:
                self._exchange("query", pairHandle=handle, **query)
                attempts.append(self.resident[key]["lastResult"]["hashAttempts"])
                query_ms = self.resident[key]["lastResult"]["queryExecutionMs"]
                if query_ms <= 0:
                    raise DemoError("Pierce reported a query time of zero; the loop cannot count answers.", 500)
                elapsed += query_ms
                if elapsed > window_ms:
                    break
                completed.append(elapsed)
                native.append(query_ms)
            last = self.resident[key]["lastResult"]
            result_count = last["resultCount"]
            self._exchange("unload", pairHandle=handle)
            # Only once the worker no longer holds the pair; a still-resident pair must stay registered.
            self.ifc_counts.pop(key, None)
        finally:
            self.lock.release()
        return {"completedMs": completed, "nativeMs": native, "resultCount": result_count, "warmupQueries": warmup,
                "loadMs": load_ms, "hashAttempts": max(attempts), "sizedPairCount": last["sizedPairCount"],
                "estimatedPairCount": last["estimatedPairCount"]}

    def _warm_ifc(self, jobs, min_s=None):
        min_s = self.WARMUP_MIN_S if min_s is None else min_s
        started = time.perf_counter()
        totals, loads = [], {"datasetReads": 0, "datasetUploads": 0, "indexBuilds": 0, "loadMs": 0.0}
        while True:
            results = [self._run_ifc_cell(*job) for job in jobs]
            for result in results:
                for field in loads:
                    loads[field] += result[field]
            totals.append(sum(result["queryExecutionMs"] for result in results))
            elapsed = time.perf_counter() - started
            recent = totals[-3:]
            settled = len(recent) == 3 and max(recent) <= self.WARMUP_TOLERANCE * min(recent)
            if (settled and elapsed >= min_s) or elapsed >= self.WARMUP_MAX_S:
                return {"passes": len(totals), "ms": elapsed * 1000, "settled": settled, **loads}

    def _run_ifc_cell(self, key, paths, counts, expected_pairs=None, options=None):
        start = time.perf_counter()
        self.ifc_counts[key] = counts
        pair = self.resident.get(key)
        if pair is not None and self.last_status is not None:
            # Every worker response carries the full status, so a resident pair needs no status round trip.
            prior = loaded = self.last_status
        else:
            prior = self._exchange("status")
            pair = self.resident.get(key)
            loaded = prior
        resident_files = {path for other, files in self.ifc_paths.items() if other in self.resident for path in files}
        new_files = {path.resolve() for path in paths} - resident_files
        if pair is None:
            loaded = self._exchange("load", key=key, mesh1=str(paths[0]), mesh2=str(paths[1]))
            pair = self.resident[key]
            self.ifc_paths[key] = {path.resolve() for path in paths}
        deltas = {field: loaded[field] - prior[field] for field in ("datasetReads", "datasetUploads", "indexBuilds")}
        expected = 0 if loaded is prior else len(new_files)
        if any(value != expected for value in deltas.values()):
            raise DemoError("Native load counters did not confirm Sixty5 dataset reuse.")
        # Any-hit collection reports every target along an edge, so coincident faces cannot hide a pair.
        # An unshifted masked query never finds more than the whole join, so the recorded count still bounds it.
        sizing = {"expectedPairCount": expected_pairs} if expected_pairs else {}
        query = self._exchange("query", version=3 if options is None else 4, pairHandle=pair["pairHandle"],
                               includePairs=True, collectAllHits=True, **sizing, **(options or {}))
        result = self.resident[key]["lastResult"]
        flags = ambiguous = None
        if result.get("containment") is not None:
            # Containment and intersection: a flag per pair (4 A inside B, 8 B inside A, 0 an overlap pair) when
            # asked for, and always the ambiguous pairs, which are not in the result.
            ambiguous = self._valid_ambiguous(query.get("ambiguousPairs"), counts)
            if ambiguous is None or len(ambiguous) != result["containment"]["ambiguous"]:
                raise DemoError("Worker returned invalid ambiguous pairs. Rebuild pierce_worker if needed.")
            if (options or {}).get("includeFlags"):
                flags = query.get("resultFlags")
                if not isinstance(flags, list) or not isinstance(query.get("resultPairs"), list) or len(flags) != len(
                        query["resultPairs"]) or any(type(flag) is not int or flag not in (0, 4, 8, 12) for flag in flags):
                    raise DemoError("Worker returned invalid result flags. Rebuild pierce_worker if needed.")
        pairs = self._valid_pairs(query.get("resultPairs"), result["resultCount"], counts, flags)
        if pairs is None:
            raise DemoError("Worker returned invalid live pair IDs. Rebuild pierce_worker if needed.")
        if flags is not None:
            pairs, flags = pairs
        return {
            **result, **deltas, "pairs": pairs, "flags": flags, "ambiguousPairs": ambiguous,
            "loadMs": pair["datasetLoadMs"] if loaded is not prior else 0,
            "runtimeInitializationMs": (loaded["runtimeInitializationUs"] - prior["runtimeInitializationUs"]) / 1000,
            "inputReused": loaded is prior,
            "addedGpuBytes": loaded["datasetGpuBytes"] - prior["datasetGpuBytes"],
            "residentGpuBytes": loaded["datasetGpuBytes"],
            "backendMs": (time.perf_counter() - start) * 1000,
        }

    @staticmethod
    def _valid_pairs(pairs, result_count, counts, flags=None):
        """The pairs sorted, or None if they are not `result_count` pairs of integer ids below `counts`. With
        `flags` (one per pair, already validated) returns (pairs, flags), both in the sorted order."""
        if not isinstance(pairs, list) or len(pairs) != result_count:
            return None
        try:
            import numpy as np
        except ImportError:  # pragma: no cover - the demo environment has numpy
            if any(not isinstance(pair, list) or len(pair) != 2 or any(
                    type(index) is not int or not 0 <= index < limit for index, limit in zip(pair, counts))
                    for pair in pairs):
                return None
            order = sorted(range(len(pairs)), key=lambda i: pairs[i])
            ordered = [pairs[i] for i in order]
            return ordered if flags is None else (ordered, [flags[i] for i in order])
        try:
            array = np.array(pairs)
        except ValueError:  # ragged
            return None
        if not len(pairs):
            return [] if flags is None else ([], [])
        if array.dtype.kind != "i" or array.ndim != 2 or array.shape[1] != 2 or array.min() < 0 \
                or array[:, 0].max() >= counts[0] or array[:, 1].max() >= counts[1]:
            return None
        order = np.lexsort((array[:, 1], array[:, 0]))
        return array[order].tolist() if flags is None else (array[order].tolist(), np.asarray(flags)[order].tolist())

    @staticmethod
    def _valid_ambiguous(rows, counts):
        """ambiguousPairs ([a, b, flag], flag 4 or 8: the direction tested) validated, or None if malformed."""
        if not isinstance(rows, list) or any(
                not isinstance(row, list) or len(row) != 3 or any(type(v) is not int for v in row)
                or not (0 <= row[0] < counts[0] and 0 <= row[1] < counts[1]) or row[2] not in (4, 8) for row in rows):
            return None
        return sorted(rows)

    def ifc_directions(self, jobs):
        """Which side's edges find each pair: two untimed single-direction runs per job (plan A2).

        Takes the same jobs as `run_ifc_matrix` (with their masks) and returns {key: (pairs found from A's edges,
        pairs found from B's edges)}, each a sorted list. A pair that is not resident yet is loaded first. These
        runs never enter a reported timing, and the timed query keeps running both directions with no extra work.
        `last_directions[key]` keeps what the runs measured per direction: `rawHitsByDirection` (protocol 4 only,
        else None) and `traceDirectionsMs`.
        """
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            self._start()
            found = {}
            for key, paths, counts, expected_pairs, *rest in jobs:
                options = rest[0] if rest else None
                if key not in self.resident:
                    self._run_ifc_cell(key, paths, counts, expected_pairs, options)
                # Containment and intersection trace both directions by definition: the direction runs are overlap
                # runs with the same masks and move, and attribute the overlap pairs.
                if options is not None:
                    options = {name: value for name, value in options.items()
                               if name not in ("predicate", "containment", "includeFlags")}
                # The full query's count bounds each direction's, so the table never regrows.
                sizing = {"expectedPairCount": expected_pairs} if expected_pairs else {}
                sides, raw_hits, trace = [], [], []
                for index, direction in enumerate(("aToB", "bToA")):
                    query = self._exchange("query", version=3 if options is None else 4,
                                           pairHandle=self.resident[key]["pairHandle"], includePairs=True,
                                           collectAllHits=True, directions=direction, **sizing, **(options or {}))
                    result = self.resident[key]["lastResult"]
                    by_direction = result.get("rawHitsByDirection")
                    raw_hits.append(by_direction[index] if by_direction else None)
                    trace.append(result["traceDirectionsMs"][index] if result.get("traceDirectionsMs") else None)
                    pairs = query.get("resultPairs")
                    if not isinstance(pairs, list) or any(
                            not isinstance(pair, list) or len(pair) != 2 or any(
                                type(index) is not int or not 0 <= index < limit for index, limit in zip(pair, counts))
                            for pair in pairs):
                        raise DemoError("Worker returned invalid pair IDs for a single-direction run.")
                    sides.append(sorted(pairs))
                found[key] = tuple(sides)
                self.last_directions[key] = {"rawHitsByDirection": None if None in raw_hits else raw_hits,
                                             "traceDirectionsMs": None if None in trace else trace}
            self.last_gpu_end = time.perf_counter()
            return found
        finally:
            self.lock.release()

    def unload_ifc_except(self, marker):
        """Unload the resident IFC pairs whose key does not contain `marker` (a bundle id). Returns their keys."""
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            others = [key for key in set(self.resident).intersection(self.ifc_counts) if marker not in key]
            for key in others:
                self._exchange("unload", pairHandle=self.resident[key]["pairHandle"])
                self.ifc_counts.pop(key, None)
                self.ifc_paths.pop(key, None)
            return sorted(others)
        finally:
            self.lock.release()

    def reset_ifc(self):
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        try:
            self.health()
            for key in set(self.resident).intersection(self.ifc_counts):
                self._exchange("unload", pairHandle=self.resident[key]["pairHandle"])
            self.ifc_counts.clear()
            self.ifc_paths.clear()
        finally:
            self.lock.release()

    def _operate(self, operation, workload_id):
        if workload_id not in CATALOG:
            raise DemoError("Unknown workload", 422)
        if not self.lock.acquire(blocking=False):
            raise DemoError("Pierce is busy. Wait for the current operation to finish.", 409)
        self.operation, self.operation_workload = operation, workload_id
        operation_start = time.perf_counter()
        try:
            health = self.health()
            pair = self.resident.get(workload_id)
            if operation == "load":
                if not pair:
                    info = self.workload(workload_id)
                    if not health["ready"] or not info["prepared"]:
                        raise DemoError(" ".join(health["issues"] + info["issues"]), 503)
                    paths = workload_paths(self.root, workload_id)
                    self._start()
                    self._exchange("load", key=workload_id, mesh1=str(paths[0]), mesh2=str(paths[1]))
                    if workload_id not in self.resident:
                        raise ValueError("Load did not publish requested workload")
            elif operation == "unload":
                if pair:
                    self._exchange("unload", pairHandle=pair["pairHandle"])
                    if workload_id in self.resident:
                        raise ValueError("Unload did not remove requested workload")
            else:
                if not pair:
                    raise DemoError("Load this workload before running a query.", 409)
                prior_count = pair["completedQueries"]
                self._exchange("query", pairHandle=pair["pairHandle"])
                if workload_id not in self.resident or self.resident[workload_id]["completedQueries"] != prior_count + 1:
                    raise ValueError("Query did not update requested workload")
            self.workload_errors.pop(workload_id, None)
            self.last_error = None
            return self.resident[workload_id]["lastResult"] if operation == "query" else self.workload(workload_id)
        except ValueError as error:
            self._stop()
            self.last_error = str(error)
            raise DemoError(f"Invalid Pierce output: {error}. Load workloads to restart Pierce.") from error
        except DemoError as error:
            if error.status_code != 409:
                self.workload_errors[workload_id] = str(error)
            if error.status_code >= 500:
                self.last_error = str(error)
            raise
        finally:
            self._log("operations.jsonl", {"operation": operation, "workloadId": workload_id,
                                          "backendOperationMs": (time.perf_counter() - operation_start) * 1000})
            self.operation, self.operation_workload = None, None
            self.lock.release()

    def load(self, workload_id):
        return self._operate("load", workload_id)

    def run(self, workload_id):
        return self._operate("query", workload_id)

    def unload(self, workload_id):
        return self._operate("unload", workload_id)

    def close(self):
        with self.lock:
            try:
                if self.process is not None and self.process.poll() is None:
                    saved_timeout = self.timeout
                    try:
                        self.timeout = min(self.timeout, 3)
                        self._exchange("shutdown")
                        self.process.wait(timeout=3)
                    finally:
                        self.timeout = saved_timeout
            except (DemoError, subprocess.TimeoutExpired):
                pass
            finally:
                self._stop()


def traced_hits(found, shift=(0.0, 0.0, 0.0)):
    """A worker's pair hits, shifted by `shift`: each side's edge rays ("a", "b": the job's order) and every hit with
    the point where the edge crosses the other side's triangle (Pierce's t along the ray)."""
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
