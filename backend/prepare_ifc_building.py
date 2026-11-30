"""Prepare exact three-discipline geometry and verified joins for the Sixty5 building."""
import argparse
import csv
import os
import struct
import uuid
from pathlib import Path
import re

from .prepare_ifc import (DISCIPLINES, IFC_ROOT, ROOT, SOURCE, digest, export_side, intersects,
                          normalize, pierce_executable, preprocess, rejected_examples,
                          run_step, storeys, tessellate, verify_object_mapping, write_json)

CLASSES = {**DISCIPLINES, "electrical": ("IfcDistributionElement",)}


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


def complete_building(directory, elements, chunks, side_bounds, exclusions, inputs, storey_groups, origin):
    run_id = directory.name
    engine = ROOT / "Pierce/pierce"
    compare = pierce_executable(engine, "query", "pierce_bvh_compare")
    counts, ventilation = {}, []
    for discipline in ("ventilation", "electrical"):
        if not intersects(side_bounds["structure"], side_bounds[discipline]):
            raise ValueError(f"{discipline} does not align with the structural model.")
        check = directory / discipline
        check.mkdir(exist_ok=True)
        paths_pre = [directory / "structure.pre", directory / f"{discipline}.pre"]
        env = {**os.environ, "PIERCE_COMPARE_PAIRS_OUTPUT": str(check / "pairs.csv")}
        env.pop("PIERCE_COMPARE_ALL_HITS", None)
        if discipline == "electrical":
            env["PIERCE_COMPARE_ALL_HITS"] = "1"
        run_step([compare, *paths_pre, compare.parent, "3", "16", "--parallel-only"],
                 check, "compare.log", env=env)
        with (check / "pairs.csv").open(newline="") as stream:
            pairs = [(int(row["object_id_mesh1"]), int(row["object_id_mesh2"])) for row in csv.DictReader(stream)]
        if pairs != sorted(set(pairs)) or any(
            not (0 <= a < len(elements["structure"]) and 0 <= b < len(elements[discipline]))
            for a, b in pairs
        ):
            raise ValueError(f"Invalid verified pairs for {discipline}.")
        verified = re.findall(r"^verified,\d+,(\d+)\s*$", (check / "compare.log").read_text(), re.M)
        if verified != [str(len(pairs))] * 3:
            raise ValueError(f"Object-pair verification failed for {discipline}.")
        counts[discipline] = len(pairs)
        if discipline == "ventilation":
            ventilation = pairs
        print(f"Verified {discipline}: {len(pairs)} crossings", flush=True)
    zmin = min(bounds[0][2] for bounds in side_bounds.values())
    zmax = max(bounds[1][2] for bounds in side_bounds.values())
    floors = section_metadata(storey_groups, origin[2], zmin, zmax)
    with (directory / "pairs.bin").open("wb") as output:
        for pair in ventilation:
            output.write(struct.pack("<II", *pair))
    write_json(directory / "manifest.json", {
        "id": run_id, "scope": "building", "source": SOURCE, "attribution": "Sixty5 S1 · Stam + De Koning · CC BY 4.0",
        "predicate": "Surface crossings", "origin": origin.tolist(), "region": None, "inputs": inputs,
        "elements": elements, "exclusions": exclusions, "chunks": chunks, "floors": floors,
        "pairCount": len(ventilation), "pairCounts": counts, "verified": True, "demoReady": True,
        "rejected": rejected_examples([elements["structure"], elements["ventilation"]], ventilation),
    })
    pending = IFC_ROOT / f"{run_id}.json"
    write_json(pending, {"id": run_id})
    pending.replace(IFC_ROOT / "building.json")


def prepare(paths):
    import ifcopenshell
    import numpy as np

    run_id = uuid.uuid4().hex
    directory = IFC_ROOT / "runs" / run_id
    directory.mkdir(parents=True)
    try:
        raw_sides, exclusions, inputs, storey_groups = {}, {}, [], []
        for (discipline, classes), path in zip(CLASSES.items(), paths):
            model = ifcopenshell.open(str(path))
            floors = storeys(model, classes)
            storey_groups.append({key: {"elevation": value["elevation"], "name": value["name"]}
                                  for key, value in floors.items()})
            ownership = {e.GlobalId: f["elevation"] for f in floors.values() for e in f["elements"]}
            eligible = sorted({e for cls in classes for e in model.by_type(cls)},
                              key=lambda e: (e.GlobalId, e.id()))
            eligible_count = len(eligible)
            print(f"Tessellating {discipline}: {eligible_count} elements", flush=True)
            raw, rejected = tessellate(model, {"elements": eligible})
            raw_sides[discipline] = [
                ({**info, "storey": ownership.get(info["globalId"])}, vertices, faces)
                for info, vertices, faces in raw
            ]
            exclusions[discipline] = rejected
            inputs.append({"file": path.name, "sha256": digest(path), "discipline": discipline})
            if discipline == "structure":
                structural_floors = sorted(
                    {f["elevation"]: f["name"] for f in floors.values() if f["elements"]}.items())
        if not all(raw_sides.values()):
            raise ValueError("A discipline produced no tessellated elements.")
        lo = np.min([v.min(axis=0) for raw in raw_sides.values() for _, v, _ in raw], axis=0)
        hi = np.max([v.max(axis=0) for raw in raw_sides.values() for _, v, _ in raw], axis=0)
        origin = (lo + hi) / 2
        engine = ROOT / "Pierce/pierce"
        pre = pierce_executable(engine, "preprocess", "pierce_preprocess")
        elements, chunks, side_bounds = {}, [], {}
        for discipline, raw in raw_sides.items():
            meshes = normalize(raw, origin, exclusions[discipline])
            if not meshes:
                raise ValueError(f"{discipline} produced no valid closed meshes.")
            for info, vertices, _ in meshes:
                if info["storey"] is None:
                    z = float(vertices[:, 2].mean()) + origin[2]
                    info["storey"] = min(structural_floors, key=lambda floor: abs(floor[0] - z))[0]
            items, batches = export_side(directory, discipline, meshes, by_storey=True)
            elements[discipline] = items
            chunks.extend(batches)
            side_bounds[discipline] = [
                np.min([item["bounds"][0] for item in items], axis=0),
                np.max([item["bounds"][1] for item in items], axis=0),
            ]
            output = directory / f"{discipline}.pre"
            preprocess(pre, directory / f"{discipline}.obj", output, directory, discipline)
            verify_object_mapping(output, meshes)
            print(f"Prepared {discipline}: {len(items)} elements, {len(exclusions[discipline])} excluded", flush=True)
        write_json(directory / "audit.json", exclusions)
        complete_building(directory, elements, chunks, side_bounds, exclusions, inputs, storey_groups, origin)
    except Exception as error:
        write_json(directory / "failure.json", {"error": str(error)})
        raise


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for discipline in CLASSES:
        parser.add_argument(f"--{discipline}", required=True, type=Path)
    args = parser.parse_args()
    prepare([getattr(args, discipline).resolve() for discipline in CLASSES])
