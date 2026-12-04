"""Prepare exact five-discipline Sixty5 geometry and the verified clash matrix between them."""
import argparse
import csv
import os
import re
import struct
import uuid
from pathlib import Path

from .prepare_ifc import (IFC_ROOT, ROOT, SOURCE, digest, drop_duplicates, export_side, intersects,
                          normalize, pierce_executable, preprocess, run_step, storeys, tessellate,
                          verify_object_mapping, write_json)

# Order matters: it fixes the matrix layout and which discipline is side A of each cell.
CLASSES = {
    "structure": ("IfcBeam", "IfcColumn", "IfcSlab", "IfcWall", "IfcFooting", "IfcPile"),
    "architecture": ("IfcWall", "IfcSlab", "IfcBeam", "IfcCovering", "IfcDoor", "IfcWindow", "IfcStair",
                     "IfcRailing", "IfcFurnishingElement"),
    "ventilation": ("IfcFlowSegment", "IfcFlowFitting", "IfcFlowController"),
    "plumbing": ("IfcFlowSegment", "IfcFlowFitting", "IfcFlowController", "IfcFlowMovingDevice"),
    "electrical": ("IfcDistributionElement",),
}
ORDER = tuple(CLASSES)
# Architecture repeats the building fabric that structure owns; their contacts are duplicates, not clashes.
SKIPPED = {frozenset(("structure", "architecture"))}
CELLS = tuple((a, b) for i, a in enumerate(ORDER) for b in ORDER[i + 1:] if frozenset((a, b)) not in SKIPPED)
# One estimator cell size for all disciplines: the estimator matches grid cells across both sides of a join.
# Kept at the size the published bundle was prepared with; changing it requires preparing the bundle again.
GRID_CELL_SIZE = 2


def cell_file(a, b):
    return f"pairs-{a}-{b}.bin"


def section_metadata(storey_groups, origin_z, zmin, zmax):
    levels = {}
    for groups in storey_groups:
        for floor in sorted(groups.values(), key=lambda item: item["elevation"]):
            elevation = floor["elevation"]
            if not any(abs(elevation - existing) <= 0.25 for existing in levels):
                levels[elevation] = floor["name"]
    levels = sorted((elevation, name) for elevation, name in levels.items()
                    if zmin - 0.5 <= elevation - origin_z <= zmax + 0.5)
    floors = []
    for index, (elevation, name) in enumerate(levels):
        low = elevation - origin_z - 0.35 if index else zmin - 0.1
        high = (levels[index + 1][0] - origin_z - 0.35
                if index + 1 < len(levels) else zmax + 0.1)
        low, high = max(low, zmin - 0.1), min(high, zmax + 0.1)
        if low < high:
            floors.append({"name": name, "elevation": elevation, "bounds": [float(low), float(high)]})
    return floors


def check_alignment(storey_groups, side_bounds):
    """Every discipline must share the structural frame: same storey levels and overlapping extents."""
    reference = sorted(floor["elevation"] for floor in storey_groups["structure"].values())
    for discipline, groups in storey_groups.items():
        levels = [floor["elevation"] for floor in groups.values()]
        matched = sum(any(abs(level - other) <= 0.05 for other in reference) for level in levels)
        if levels and matched < 0.75 * len(levels):
            raise ValueError(f"{discipline} storey levels do not match the structural model.")
        if not intersects(side_bounds["structure"], side_bounds[discipline]):
            raise ValueError(f"{discipline} does not align with the structural model.")


def join_cell(directory, compare, elements, a, b):
    """Run the verifier on one cell: the shared and per-object strategies must agree three times."""
    check = directory / f"{a}-{b}"
    check.mkdir(exist_ok=True)
    env = {**os.environ, "PIERCE_COMPARE_PAIRS_OUTPUT": str(check / "pairs.csv"),
           # Any-hit collection reports every target along an edge, including coincident faces.
           "PIERCE_COMPARE_ALL_HITS": "1"}
    run_step([compare, directory / f"{a}.pre", directory / f"{b}.pre", compare.parent, "3", "16", "--parallel-only"],
             check, "compare.log", env=env)
    with (check / "pairs.csv").open(newline="") as stream:
        pairs = [(int(row["object_id_mesh1"]), int(row["object_id_mesh2"])) for row in csv.DictReader(stream)]
    if pairs != sorted(set(pairs)) or any(
        not (0 <= x < len(elements[a]) and 0 <= y < len(elements[b])) for x, y in pairs
    ):
        raise ValueError(f"Invalid verified pairs for {a} x {b}.")
    verified = re.findall(r"^verified,\d+,(\d+)\s*$", (check / "compare.log").read_text(), re.M)
    if verified != [str(len(pairs))] * 3:
        raise ValueError(f"Object-pair verification failed for {a} x {b}.")
    with (directory / cell_file(a, b)).open("wb") as output:
        for pair in pairs:
            output.write(struct.pack("<II", *pair))
    print(f"Verified {a} x {b}: {len(pairs)} crossings", flush=True)
    return {"a": a, "b": b, "pairCount": len(pairs), "file": cell_file(a, b)}


def complete_building(directory, elements, chunks, side_bounds, exclusions, inputs, storey_groups, origin):
    compare = pierce_executable(ROOT / "Pierce/pierce", "query", "pierce_bvh_compare")
    cells = [join_cell(directory, compare, elements, a, b) for a, b in CELLS]
    zmin = min(bounds[0][2] for bounds in side_bounds.values())
    zmax = max(bounds[1][2] for bounds in side_bounds.values())
    floors = section_metadata(storey_groups.values(), origin[2], zmin, zmax)
    write_json(directory / "manifest.json", {
        "id": directory.name, "scope": "building", "version": 2, "source": SOURCE,
        "attribution": "Sixty5 S1 · Stam + De Koning · CC BY 4.0",
        "predicate": "Surface crossings", "origin": origin.tolist(), "inputs": inputs,
        "disciplines": list(ORDER), "elements": elements, "exclusions": exclusions, "chunks": chunks,
        "floors": floors, "cells": cells, "verified": True, "demoReady": True,
    })
    pending = IFC_ROOT / f"{directory.name}.json"
    write_json(pending, {"id": directory.name})
    pending.replace(IFC_ROOT / "building.json")


def prepare(paths):
    import ifcopenshell
    import numpy as np

    directory = IFC_ROOT / "runs" / uuid.uuid4().hex
    directory.mkdir(parents=True)
    try:
        raw_sides, exclusions, inputs, storey_groups = {}, {}, [], {}
        for (discipline, classes), path in zip(CLASSES.items(), paths):
            model = ifcopenshell.open(str(path))
            floors = storeys(model, classes)
            storey_groups[discipline] = {key: {"elevation": value["elevation"], "name": value["name"]}
                                         for key, value in floors.items()}
            ownership = {e.GlobalId: f["elevation"] for f in floors.values() for e in f["elements"]}
            eligible = sorted({e for cls in classes for e in model.by_type(cls)}, key=lambda e: (e.GlobalId, e.id()))
            print(f"Tessellating {discipline}: {len(eligible)} elements", flush=True)
            raw, rejected = tessellate(model, {"elements": eligible})
            raw_sides[discipline] = [({**info, "storey": ownership.get(info["globalId"])}, vertices, faces)
                                     for info, vertices, faces in raw]
            exclusions[discipline] = rejected
            inputs.append({"file": path.name, "sha256": digest(path), "discipline": discipline})
            if discipline == "structure":
                structural_floors = sorted({f["elevation"]: f["name"] for f in floors.values() if f["elements"]}.items())
        if not all(raw_sides.values()):
            raise ValueError("A discipline produced no tessellated elements.")
        lo = np.min([v.min(axis=0) for raw in raw_sides.values() for _, v, _ in raw], axis=0)
        hi = np.max([v.max(axis=0) for raw in raw_sides.values() for _, v, _ in raw], axis=0)
        origin = (lo + hi) / 2
        pre = pierce_executable(ROOT / "Pierce/pierce", "preprocess", "pierce_preprocess")
        accepted = {discipline: normalize(raw, origin, exclusions[discipline]) for discipline, raw in raw_sides.items()}
        accepted["architecture"] = drop_duplicates(accepted["architecture"], accepted["structure"],
                                                   exclusions["architecture"])
        elements, chunks, side_bounds = {}, [], {}
        for discipline, meshes in accepted.items():
            if not meshes:
                raise ValueError(f"{discipline} produced no valid closed meshes.")
            for info, vertices, _ in meshes:
                if info["storey"] is None:
                    z = float(vertices[:, 2].mean()) + origin[2]
                    info["storey"] = min(structural_floors, key=lambda floor: abs(floor[0] - z))[0]
            items, batches = export_side(directory, discipline, meshes, by_storey=True)
            elements[discipline] = items
            chunks.extend(batches)
            side_bounds[discipline] = [np.min([item["bounds"][0] for item in items], axis=0),
                                       np.max([item["bounds"][1] for item in items], axis=0)]
            output = directory / f"{discipline}.pre"
            preprocess(pre, directory / f"{discipline}.obj", output, directory, discipline,
                       grid_cell_size=GRID_CELL_SIZE)
            verify_object_mapping(output, meshes)
            print(f"Prepared {discipline}: {len(items)} elements, {len(exclusions[discipline])} excluded", flush=True)
        check_alignment(storey_groups, side_bounds)
        write_json(directory / "audit.json", exclusions)
        complete_building(directory, elements, chunks, side_bounds, exclusions, inputs, storey_groups, origin)
    except Exception as error:
        write_json(directory / "failure.json", {"error": str(error)})
        raise
    return directory.name


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for discipline in CLASSES:
        parser.add_argument(f"--{discipline}", required=True, type=Path)
    parser.add_argument("--skip-memory", action="store_true",
                        help="Skip the GPU memory measurement that the demo shows next to the matrix")
    args = parser.parse_args()
    bundle_id = prepare([getattr(args, discipline).resolve() for discipline in CLASSES])
    if not args.skip_memory:
        from .ifc_memory_profile import measure
        result = measure(bundle_id, progress=lambda step, total, label: print(
            f"Measuring memory {step}/{total}", flush=True))
        print(f"Measured memory: {result['shared']['residentBytes'] / 2 ** 20:.1f} MiB resident", flush=True)
