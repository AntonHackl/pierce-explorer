"""Which services lie entirely inside a structure or architecture element? (CPU only, plan B4, card R2)

An independent check for Pierce's containment predicate. It reads the bundle's own tessellation (the chunk files)
and the recorded overlap pairs, never a containment result of the worker, and shares none of the ray test's edge
cases: inside or outside comes from generalised winding numbers (sums of solid angles, numpy).

- Host: an element of structure or architecture. Service: an element of ventilation, plumbing or electrical.
- Closed host: after welding equal vertex positions and dropping degenerate triangles, every edge is used as often
  in one direction as in the other. This is Pierce's rule for a container ("closed and consistently wound"). Only a
  closed host can contain; the others are listed with the reason:
    no triangles        - the element has no surface in the bundle
    boundary edges      - an edge belongs to one triangle only: the surface has a hole or is a sheet
    inconsistent winding - an edge is used twice in the same direction: neighbouring triangles face opposite ways
    non-manifold edges  - an edge belongs to three or more triangles, with unequal directions
  An element can have several reasons.
- Candidate: a (host, service) pair whose service box lies within the host box (tolerance 1e-4 m) and that is not
  a recorded overlap pair. A pair whose surfaces cross or touch is an overlap pair, never a containment pair.
- Inside: for a candidate with a closed host, the winding numbers of up to 48 of the service's vertices (evenly
  spaced over its vertex list) with respect to the host's triangles. All above 0.75 (absolute): inside; all below
  0.25: outside; anything else: mixed (reported, never expected without a surface crossing).

Usage: python -m backend.ifc_containment_check [--bundle ID] [--output PATH]
The bundle defaults to the one demo-building.json points at; the output to <bundle>/containment-check.json.
"""
import argparse
from datetime import datetime, timezone
import json
from pathlib import Path

from .ifc_fire_check import Bundle, default_bundle
from .prepare_ifc import IFC_ROOT

HOSTS = ("structure", "architecture")
SERVICES = ("ventilation", "plumbing", "electrical")
BOX_TOLERANCE = 1e-4
SAMPLE_POINTS = 48
INSIDE, OUTSIDE = 0.75, 0.25
REASONS = ("no triangles", "boundary edges", "inconsistent winding", "non-manifold edges")


def welded(positions, triangles):
    """Triangles over welded vertices (equal positions merged), without degenerate ones."""
    import numpy as np

    if not len(triangles):
        return np.zeros((0, 3), dtype=np.int64)
    _, weld = np.unique(positions[triangles.reshape(-1)], axis=0, return_inverse=True)
    ids = weld.reshape(-1, 3).astype(np.int64)
    keep = (ids[:, 0] != ids[:, 1]) & (ids[:, 1] != ids[:, 2]) & (ids[:, 0] != ids[:, 2])
    return ids[keep]


def open_reasons(positions, triangles):
    """Why a surface is not closed and consistently wound; an empty list when it is."""
    import numpy as np

    ids = welded(positions, triangles)
    if not len(ids):
        return ["no triangles"]
    start = ids.reshape(-1)
    end = ids[:, [1, 2, 0]].reshape(-1)
    low, high = np.minimum(start, end), np.maximum(start, end)
    keys = low * (int(high.max()) + 1) + high
    forward = start < end
    edges, inverse = np.unique(keys, return_inverse=True)
    ahead = np.bincount(inverse, weights=forward, minlength=len(edges))
    total = np.bincount(inverse, minlength=len(edges))
    back = total - ahead
    unequal = ahead != back
    reasons = []
    if (unequal & (total == 1)).any():
        reasons.append("boundary edges")
    if (unequal & (total == 2)).any():
        reasons.append("inconsistent winding")
    if (unequal & (total >= 3)).any():
        reasons.append("non-manifold edges")
    return reasons


def winding(points, corners, budget=1_000_000):
    """Generalised winding numbers of points with respect to a triangle soup (Van Oosterom and Strackee)."""
    import numpy as np

    points = np.asarray(points, dtype=np.float64)
    out = np.zeros(len(points))
    if not len(points):
        return out
    step = max(1, budget // len(points))
    for first in range(0, len(corners), step):
        tri = np.asarray(corners[first:first + step], dtype=np.float64)
        a = tri[None, :, 0, :] - points[:, None, :]
        b = tri[None, :, 1, :] - points[:, None, :]
        c = tri[None, :, 2, :] - points[:, None, :]
        la, lb, lc = (np.linalg.norm(x, axis=-1) for x in (a, b, c))
        det = np.einsum("ptk,ptk->pt", a, np.cross(b, c))
        den = la * lb * lc + (a * b).sum(-1) * lc + (b * c).sum(-1) * la + (c * a).sum(-1) * lb
        out += np.arctan2(det, den).sum(1)
    return out / (2 * np.pi)


def sample(vertices, count=SAMPLE_POINTS):
    import numpy as np

    if len(vertices) <= count:
        return vertices
    return vertices[np.linspace(0, len(vertices) - 1, count).astype(int)]


def classify(numbers):
    import numpy as np

    numbers = np.abs(numbers)
    inside, outside = int((numbers > INSIDE).sum()), int((numbers < OUTSIDE).sum())
    if inside == len(numbers):
        return "inside"
    if outside == len(numbers):
        return "outside"
    return "mixed"


def box_candidates(host_bounds, service_bounds, overlap, tolerance=BOX_TOLERANCE):
    """(host, service) pairs whose service box lies within the host box, without the overlap pairs."""
    import numpy as np

    hlo, hhi = host_bounds[:, 0], host_bounds[:, 1]
    slo, shi = service_bounds[:, 0], service_bounds[:, 1]
    out = []
    for first in range(0, len(hlo), 256):
        nested = ((slo[None] >= hlo[first:first + 256, None] - tolerance) &
                  (shi[None] <= hhi[first:first + 256, None] + tolerance)).all(-1)
        out.extend((first + int(h), int(s)) for h, s in zip(*np.nonzero(nested)))
    return [pair for pair in out if pair not in overlap]


def bounds(bundle, discipline):
    """Each element's box from its triangles in the bundle; NaN for an element without triangles (never nested)."""
    import numpy as np

    out = np.full((len(bundle.elements[discipline]), 2, 3), np.nan)
    for element_id in range(len(out)):
        if (discipline, element_id) in bundle.ranges:
            vertices = bundle.vertices(discipline, element_id)
            if len(vertices):
                out[element_id] = vertices.min(0), vertices.max(0)
    return out


def check_cell(bundle, host, service, closed, boxes):
    """Every candidate of one cell, classified."""
    import numpy as np

    overlap = {tuple(map(int, pair)) for pair in bundle.pairs(host, service)}
    candidates = box_candidates(boxes[host], boxes[service], overlap)
    by_host = {}
    for h, s in candidates:
        by_host.setdefault(h, []).append(s)
    inside, mixed, outside, open_pairs, open_hosts = [], [], 0, 0, set()
    for h, services in sorted(by_host.items()):
        if h not in closed:
            open_pairs += len(services)
            open_hosts.add(h)
            continue
        positions, triangles = bundle.triangles(host, h)
        corners = positions[triangles]
        points = [sample(bundle.vertices(service, s)) for s in services]
        numbers = winding(np.concatenate(points), corners)
        first = 0
        for s, p in zip(services, points):
            label = classify(numbers[first:first + len(p)])
            first += len(p)
            if label == "inside":
                inside.append([h, s])
            elif label == "mixed":
                mixed.append([h, s])
            else:
                outside += 1
    return {
        "a": host, "b": service, "overlapPairs": len(overlap), "candidates": len(candidates),
        "openHostPairs": open_pairs, "openHosts": sorted(open_hosts), "insideCount": len(inside),
        "outsideCount": outside, "mixedCount": len(mixed), "inside": sorted(inside), "mixed": sorted(mixed),
    }


def host_audit(bundle, discipline):
    """Closed hosts, and the open ones with their reasons; compared with the manifest's closed/consistentWinding."""
    closed, reasons = set(), {}
    for element in bundle.elements[discipline]:
        element_id = element["id"]
        if (discipline, element_id) in bundle.ranges:
            positions, triangles = bundle.triangles(discipline, element_id)
            why = open_reasons(positions, triangles)
        else:
            why = ["no triangles"]
        if why:
            reasons[element_id] = why
        else:
            closed.add(element_id)
    manifest_closed = {e["id"] for e in bundle.elements[discipline] if e.get("closed") and e.get("consistentWinding")}
    return closed, {
        "elements": len(bundle.elements[discipline]), "closed": len(closed), "open": len(reasons),
        "reasonCounts": {reason: sum(reason in why for why in reasons.values()) for reason in REASONS},
        "openHosts": [{"id": i, "class": bundle.elements[discipline][i]["class"],
                       "name": bundle.elements[discipline][i]["name"], "reasons": why}
                      for i, why in sorted(reasons.items())],
        "manifestDisagrees": sorted(closed ^ manifest_closed),
    }


def check(bundle):
    hosts, closed = {}, {}
    for discipline in HOSTS:
        print(f"{discipline}: which hosts are closed", flush=True)
        closed[discipline], hosts[discipline] = host_audit(bundle, discipline)
    boxes = {discipline: bounds(bundle, discipline) for discipline in HOSTS + SERVICES}
    cells = []
    for host in HOSTS:
        for service in SERVICES:
            print(f"{host} x {service}: winding numbers", flush=True)
            cells.append(check_cell(bundle, host, service, closed[host], boxes))
            cell = cells[-1]
            print(f"  candidates {cell['candidates']}, open-host pairs {cell['openHostPairs']}, inside "
                  f"{cell['insideCount']}, outside {cell['outsideCount']}, mixed {cell['mixedCount']}", flush=True)
    return {"hosts": hosts, "cells": cells}


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bundle", help="Bundle id (default: the one demo-building.json points at)")
    parser.add_argument("--output", type=Path, help="Default: <bundle>/containment-check.json")
    args = parser.parse_args()
    bundle = Bundle(IFC_ROOT / "runs" / (args.bundle or default_bundle()))
    result = check(bundle)
    output = args.output or bundle.directory / "containment-check.json"
    output.write_text(json.dumps({
        "version": 1, "bundle": bundle.directory.name,
        "checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "rule": {"boxTolerance": BOX_TOLERANCE, "samplePoints": SAMPLE_POINTS, "inside": INSIDE, "outside": OUTSIDE,
                 "method": "Generalised winding numbers of the service's vertices with respect to a closed host's "
                           "triangles (numpy, bundle tessellation). Candidates: service box within the host box and "
                           "not a recorded overlap pair. Hosts that are not closed and consistently wound are "
                           "skipped and listed with the reason."},
        **result}), encoding="utf-8")
    print(json.dumps({c["a"] + " x " + c["b"]: c["insideCount"] for c in result["cells"]}, indent=1))
    print(f"Wrote {output}")


if __name__ == "__main__":
    main()
