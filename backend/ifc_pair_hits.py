"""Count exactly how Pierce's hits become pairs in every cell of the Sixty5 clash matrix.

    python -m backend.ifc_pair_hits [--bundle ID | --demo] [--cell a-b ...]

In the IFC pilot Pierce traces every edge of both datasets once, as one ray that reports every triangle of the
other dataset it crosses (any-hit, collectAllHits): there are no retraces, and one ray can hit several times. Every
hit inserts its pair into the hash table, so all hits of a pair but one find a pair that is already there: they are
duplicates. Of a pair's H hits from R rays, H - R are a ray crossing the same element again and R - 1 are further
rays on the same pair.

The worker's pair-hits query (protocol 4, collectPairHits) runs the join's rays against the same BVHs, restricted
to one pair's two elements, and writes out every hit with its edge and direction. This recording runs it once per
result pair: an untimed diagnostic, separate from the timed joins (backend/ifc_baselines.py), which it does not
change. Before writing anything it checks, per cell:
- one untimed run of the join returns exactly the bundle's recorded pairs, with the raw hit count baselines.json
  shows (when it exists);
- every pair's query finds its pair and returns all its hits (none cut off by the limit);
- the hits of all pairs add up to the join's raw hit count, so every hit of the join is counted once.

Writes <bundle>/pair-hits.json (totals per cell) and <bundle>/pair-hits/<a>-<b>.json (one row per pair, in the
cell's pair-file order), which /api/ifc/{id}/pair-hits serves.
"""
import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import struct
import time

from .ifc_api import PAIR_HITS_DIR, live_cell
from .ifc_baselines import busy, gpu_name, load_bundle, pre_edges, write_json
from .runner import PierceRunner

FIRST_LIMIT = 10_000
MAX_LIMIT = 1_000_000
# One row per pair: its element ids, then hits and rays from a's edges, from b's edges, the rays with 2+ hits on the
# pair, and the most hits one ray has on it.
PAIR_COLUMNS = ["a", "b", "hitsFromA", "raysFromA", "hitsFromB", "raysFromB", "multiHitRays", "mostHitsOneRay"]


class RecordingError(RuntimeError):
    pass


def pair_row(a, b, hits):
    """The pair's row (PAIR_COLUMNS) from its hit rows [direction, edge, ...] and its rays' hit counts."""
    per_ray = Counter((int(row[0]), int(row[1])) for row in hits)
    hits_a = sum(count for (direction, _), count in per_ray.items() if direction == 0)
    rays_a = sum(direction == 0 for direction, _ in per_ray)
    return [a, b, hits_a, rays_a, len(hits) - hits_a, len(per_ray) - rays_a,
            sum(count > 1 for count in per_ray.values()), max(per_ray.values(), default=0)], per_ray


def cell_totals(rows, rays, edges):
    """A cell's exact totals from its pair rows and every ray's hits over all pairs ({(direction, edge): [hits,
    pairs]}). `edges` are the rays traced per direction (one per unique edge of a, then of b)."""
    hits = sum(row[2] + row[4] for row in rows)
    ray_pairs = sum(row[3] + row[5] for row in rows)
    directions = []
    for direction in (0, 1):
        own = [value for (side, _), value in rays.items() if side == direction]
        directions.append({
            "rays": edges[direction], "raysHit": len(own), "multiHitRays": sum(h > 1 for h, _ in own),
            "raysOnSeveralPairs": sum(p > 1 for _, p in own), "hits": sum(h for h, _ in own),
        })
    per_ray = Counter(h for h, _ in rays.values())
    return {
        "pairs": len(rows), "hits": hits, "duplicates": hits - len(rows),
        # Of a pair's H hits from R rays: H - R are a ray crossing the same element again, R - 1 are further rays.
        "repeatHitsOneRay": hits - ray_pairs, "furtherRays": ray_pairs - len(rows),
        "raysTraced": sum(edges), "raysHit": len(rays), "multiHitRays": sum(h > 1 for h, _ in rays.values()),
        "raysOnSeveralPairs": sum(p > 1 for _, p in rays.values()),
        "multiHitPairRays": sum(row[6] for row in rows),
        "directions": directions,
        # How many rays hit exactly k times, over all pairs: [[k, rays], ...].
        "hitsPerRay": sorted([k, n] for k, n in per_ray.items()),
    }


def pair_hits_complete(runner, job, a, b):
    """Every hit of one pair, asking again with the largest limit if the first answer was cut off."""
    found = runner.pair_hits(job, a, b, limit=FIRST_LIMIT)
    if found["truncated"]:
        found = runner.pair_hits(job, a, b, limit=MAX_LIMIT)
    if not found["found"]:
        raise RecordingError(f"The pair-hits query of {job[0]} did not find pair {a}, {b}.")
    if found["truncated"] or len(found["hits"]) != found["hitCount"]:
        raise RecordingError(f"Pair {a}, {b} of {job[0]} has more than {MAX_LIMIT:,} hits.")
    return found


def record_cell(runner, job, cell, recorded, edges, expected_raw=None, progress=print):
    """One cell: the join once (untimed), then every pair's hits. Returns (totals, rows) or raises RecordingError."""
    [join] = runner.run_ifc_matrix([job])
    if {tuple(pair) for pair in join["pairs"]} != recorded:
        raise RecordingError(f"{cell['a']} x {cell['b']}: the join did not return the bundle's recorded pairs.")
    raw = join["rawHitCount"]
    if expected_raw is not None and raw != expected_raw:
        raise RecordingError(f"{cell['a']} x {cell['b']}: the join counts {raw:,} raw hits, baselines.json "
                             f"{expected_raw:,}. Record the baselines again with this Pierce build.")
    rows, rays = [], {}
    started = time.perf_counter()
    pairs = sorted(recorded)
    for index, (a, b) in enumerate(pairs):
        found = pair_hits_complete(runner, job, a, b)
        row, per_ray = pair_row(a, b, found["hits"])
        rows.append(row)
        for ray, count in per_ray.items():
            value = rays.setdefault(ray, [0, 0])
            value[0] += count
            value[1] += 1
        if (index + 1) % 500 == 0:
            progress(f"    {index + 1:,} / {len(pairs):,} pairs, {time.perf_counter() - started:.0f} s")
    totals = cell_totals(rows, rays, edges)
    if totals["hits"] != raw:
        raise RecordingError(f"{cell['a']} x {cell['b']}: the pairs' hits add up to {totals['hits']:,}, the join "
                             f"counts {raw:,} raw hits.")
    return {"a": cell["a"], "b": cell["b"], "rawHitCount": raw, **totals,
            "queriesMs": (time.perf_counter() - started) * 1000}, rows


def ordered_rows(rows, pair_file):
    """The rows in the cell's pair-file order, which is how the page lists the pairs."""
    by_pair = {(row[0], row[1]): row for row in rows}
    return [by_pair[pair] for pair in pair_file]


def record(bundle_id=None, *, demo=False, only=None):
    bundle_id, directory, manifest, recorded = load_bundle(bundle_id, demo=demo)
    baselines_path = directory / "baselines.json"
    baselines = json.loads(baselines_path.read_text(encoding="utf-8")) if baselines_path.is_file() else None
    expected = {(entry["a"], entry["b"]): entry["pierce"]["rawHitCount"] for entry in (baselines or {}).get("cells", [])
                if "pierce" in entry}
    if reasons := [reason for reason in busy() if reason.startswith("GPU")]:
        raise RecordingError("Another Pierce process is on the GPU: " + ", ".join(reasons))
    edges = {discipline: pre_edges(directory / f"{discipline}.pre") for discipline in manifest["elements"]}
    summary_path = directory / "pair-hits.json"
    previous = json.loads(summary_path.read_text(encoding="utf-8")) if summary_path.is_file() else None
    kept = {(entry["a"], entry["b"]): entry for entry in previous["cells"]} \
        if previous and previous.get("bundleId") == bundle_id else {}
    runner = PierceRunner()
    cells = []
    try:
        for cell, pairs in zip(manifest["cells"], recorded):
            name = f"{cell['a']}-{cell['b']}"
            if only and name not in only:
                if (cell["a"], cell["b"]) in kept:
                    cells.append(kept[(cell["a"], cell["b"])])
                continue
            print(f"{cell['a']} x {cell['b']}: {len(pairs):,} pairs", flush=True)
            job = live_cell(bundle_id, directory, manifest, cell)
            totals, rows = record_cell(runner, job, cell, pairs, (edges[cell["a"]], edges[cell["b"]]),
                                       expected.get((cell["a"], cell["b"])),
                                       progress=lambda line: print(line, flush=True))
            pair_file = list(struct.iter_unpack("<II", (directory / cell["file"]).read_bytes()))
            target = directory / PAIR_HITS_DIR
            target.mkdir(exist_ok=True)
            write_json(target / f"{name}.json", {"a": cell["a"], "b": cell["b"], "columns": PAIR_COLUMNS,
                                                  "rows": ordered_rows(rows, pair_file)})
            print(f"  {totals['hits']:,} hits = raw hit count; {totals['duplicates']:,} duplicates; "
                  f"{totals['queriesMs'] / 1000:.1f} s", flush=True)
            cells.append(totals)
    finally:
        runner.close()
    order = [(cell["a"], cell["b"]) for cell in manifest["cells"]]
    cells.sort(key=lambda entry: order.index((entry["a"], entry["b"])))
    write_json(summary_path, {
        "bundleId": bundle_id, "measuredAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "gpu": gpu_name(),
        "method": "One untimed pair-hits query per result pair (protocol 4, collectPairHits): the join's rays and "
                  "BVHs restricted to the pair's two elements, writing every hit. Per cell, the pairs' hits add up "
                  "exactly to the raw hit count of an untimed run of the join, which returned the bundle's pairs.",
        "cells": cells,
    })
    print(f"Wrote {summary_path}", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--bundle", help="Bundle ID (default: the prepared whole-building bundle)")
    parser.add_argument("--demo", action="store_true", help="Record the demo bundle (demo-building.json)")
    parser.add_argument("--cell", action="append", help="Only this cell, as a-b (repeatable); others keep their "
                                                        "earlier recording")
    arguments = parser.parse_args()
    record(arguments.bundle, demo=arguments.demo, only=set(arguments.cell or []))
