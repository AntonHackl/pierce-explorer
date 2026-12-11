"""Add the fire data of the Sixty5 building to a prepared bundle, as Pierce datasets (CPU preparation, GPU check).

Writes <bundle>/fire/ and changes nothing else in the bundle:
- manifest.json: recorded fire ratings in minutes (structure and architecture, by element id), the ventilation
  elements named "Fire Damper", and two datasets with their verified crossings against the service disciplines.
- skins: two objects per rated plate (a rated wall, slab or board; see ifc_fire_check.plate_frame). A skin holds
  the plate's triangles that face along its thin axis (|cos| >= SKIN_COS) and lie within SKIN_FACE of its outer
  face on that side. A service passes through a plate when it crosses both skins, which is plain surface
  crossing: Pierce needs no new predicate. Holes in the plate are not in a skin, and neither are inner layers.
- openings: every IfcOpeningElement of the structural model, tessellated in the bundle's frame, with its host.
- pairs-<dataset>-<service>.bin: crossings verified like the bundle's own cells (pierce_bvh_compare, three runs
  of two strategies that must agree), side A being the fire dataset.

Usage: python -m backend.prepare_ifc_fire [--bundle ID] [--no-verify]
"""
import argparse
import collections
from dataclasses import asdict
from datetime import datetime, timezone
import json
import shutil
import uuid

from . import ifc_fire_check as fire
from .prepare_ifc import (IFC_ROOT, ROOT, digest, export_side, normalize, pierce_executable, preprocess,
                          verify_object_mapping, write_json)
from .prepare_ifc_building import GRID_CELL_SIZE, join_cell

FIRE_DIR = "fire"
SKIN_FACE = 0.005
SKIN_COS = 0.9
DATASETS = ("skins", "openings")
SIDES = ("+n", "-n")


def outer_skins(positions, triangles, frame, *, face=SKIN_FACE, cos=SKIN_COS):
    """Masks of the triangles on the plate's outer +n and -n faces.

    Selected by position and by the absolute direction of the normal, so a face whose triangles are wound
    the wrong way still belongs to its skin.
    """
    import numpy as np

    corners = positions[triangles].astype(np.float64)
    normals = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-30)
    n = frame["frame"][0]
    facing = np.abs(normals @ n) >= cos
    along = corners @ n
    top = facing & np.all(along >= frame["hi"][0] - face, axis=1)
    bottom = facing & np.all(along <= frame["lo"][0] + face, axis=1)
    return top, bottom


def submesh(positions, triangles):
    """The triangles with only the positions they use (positions keep their exact values)."""
    import numpy as np

    used, compact = np.unique(triangles.reshape(-1), return_inverse=True)
    return positions[used], compact.reshape(-1, 3).astype(np.int64)


def element_bounds(vertices):
    return [vertices.min(axis=0).tolist(), vertices.max(axis=0).tolist()]


def rated_elements(bundle, models):
    """{(discipline, element id): minutes} for the bundle's elements with a recorded rating above 0."""
    ratings = {}
    for discipline, model in models.items():
        by_gid = {e["globalId"]: e["id"] for e in bundle.elements[discipline]}
        for gid, minutes in fire.fire_ratings(model).items():
            if minutes > 0 and gid in by_gid:
                ratings[(discipline, by_gid[gid])] = minutes
    return ratings


def skin_meshes(bundle, ratings, thresholds=fire.Thresholds()):
    """(info, positions, faces) per non-empty outer skin of a rated plate, and a summary of what was skipped."""
    meshes, summary = [], collections.Counter()
    for (discipline, element_id), rating in sorted(ratings.items()):
        host = bundle.elements[discipline][element_id]
        frame = fire.plate_frame(bundle.vertices(discipline, element_id), thresholds)
        if not frame["plate"]:
            summary["rated elements that are not plates"] += 1
            continue
        summary["rated plates"] += 1
        positions, triangles = bundle.triangles(discipline, element_id)
        masks = outer_skins(positions, triangles, frame)
        if not all(mask.any() for mask in masks):
            summary["plates without a flat outer face on one side"] += 1
        for side, mask in zip(SIDES, masks):
            if not mask.any():
                continue
            vertices, faces = submesh(positions.astype("<f4"), triangles[mask])
            info = {"globalId": host["globalId"], "class": "Skin", "name": host["name"],
                    "host": {"discipline": discipline, "id": element_id}, "side": side, "rating": rating,
                    "group": fire.group(host), "thickness": round(frame["thickness"], 4),
                    "normal": [round(float(x), 6) for x in frame["frame"][0]], "storey": host.get("storey"),
                    "bounds": element_bounds(vertices), "closed": False, "consistentWinding": False}
            meshes.append((info, vertices, faces))
    return meshes, dict(summary)


def opening_meshes(bundle, model, ratings):
    """(info, positions, faces) per IfcOpeningElement of the structural model, in the bundle's frame."""
    import ifcopenshell.geom
    import numpy as np

    by_gid = {e["globalId"]: e for e in bundle.elements["structure"]}
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("weld-vertices", True)
    raw, excluded = [], []
    for rel in sorted(model.by_type("IfcRelVoidsElement"), key=lambda r: r.RelatedOpeningElement.GlobalId):
        opening, host_entity = rel.RelatedOpeningElement, rel.RelatingBuildingElement
        host = by_gid.get(host_entity.GlobalId)
        info = {"globalId": opening.GlobalId, "class": opening.is_a(), "name": opening.Name or "",
                "host": None if host is None else {"discipline": "structure", "id": host["id"]},
                "hostClass": host_entity.is_a(),
                "hostRating": 0 if host is None else ratings.get(("structure", host["id"]), 0),
                "storey": None if host is None else host.get("storey")}
        try:
            shape = ifcopenshell.geom.create_shape(settings, opening)
        except RuntimeError as error:
            excluded.append({**info, "reason": f"IfcOpenShell produced no geometry: {error}"})
            continue
        raw.append((info, np.asarray(shape.geometry.verts, dtype=np.float64).reshape(-1, 3),
                    np.asarray(shape.geometry.faces, dtype=np.int64).reshape(-1, 3)))
    meshes = normalize(raw, bundle.origin, excluded, include_open=True)
    for info, vertices, faces in meshes:
        info["convex"] = fire.halfspaces(vertices.astype(np.float64), faces, 0.0) is not None
    return meshes, excluded


def fire_dampers(bundle):
    return [e["id"] for e in bundle.elements["ventilation"] if fire.is_damper(e["name"])]


def prepare(bundle_id=None, *, verify=True):
    import ifcopenshell

    bundle = fire.Bundle(IFC_ROOT / "runs" / (bundle_id or fire.default_bundle()))
    target = bundle.directory / FIRE_DIR
    if target.exists():
        raise FileExistsError(f"{target} exists; move it away to prepare the fire data again.")
    directory = bundle.directory / f"{FIRE_DIR}.pending-{uuid.uuid4().hex[:8]}"
    directory.mkdir()
    try:
        sources = IFC_ROOT / "sources"
        models = {d: ifcopenshell.open(str(sources / fire.SOURCES[d])) for d in fire.HOSTS}
        ratings = rated_elements(bundle, models)
        print(f"Rated elements: {len(ratings)}", flush=True)
        skins, skin_summary = skin_meshes(bundle, ratings)
        openings, opening_exclusions = opening_meshes(bundle, models["structure"], ratings)
        print(f"Skins: {len(skins)} ({skin_summary}); openings: {len(openings)}, "
              f"without geometry: {len(opening_exclusions)}", flush=True)
        pre = pierce_executable(ROOT / "Pierce/pierce", "preprocess", "pierce_preprocess")
        elements, chunks = {}, []
        for name, meshes in (("skins", skins), ("openings", openings)):
            items, batches = export_side(directory, name, meshes, by_storey=True)
            elements[name], chunks = items, chunks + batches
            output = directory / f"{name}.pre"
            preprocess(pre, directory / f"{name}.obj", output, directory, name, grid_cell_size=GRID_CELL_SIZE)
            verify_object_mapping(output, meshes)
        cells = []
        if verify:
            compare = pierce_executable(ROOT / "Pierce/pierce", "query", "pierce_bvh_compare")
            sources_pre = {d: bundle.directory / f"{d}.pre" for d in fire.SERVICES}
            everything = {**elements, **bundle.elements}
            for name in DATASETS:
                for service in fire.SERVICES:
                    cells.append(join_cell(directory, compare, everything, name, service, sources=sources_pre))
        ventilation_ids = fire_dampers(bundle)
        write_json(directory / "manifest.json", {
            "version": 1, "bundle": bundle.directory.name,
            "preparedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "inputs": [{"file": fire.SOURCES[d], "sha256": digest(sources / fire.SOURCES[d]), "discipline": d}
                       for d in fire.HOSTS],
            "ratingProperties": sorted(fire.RATING_PROPERTIES),
            "ratings": {d: {str(i): m for (dd, i), m in sorted(ratings.items()) if dd == d} for d in fire.HOSTS},
            "fireDampers": ventilation_ids,
            "skinRule": {"face": SKIN_FACE, "cos": SKIN_COS, "plate": asdict(fire.Thresholds()),
                         "summary": skin_summary},
            "datasets": {name: {"elements": elements[name]} for name in DATASETS},
            "openingExclusions": opening_exclusions, "chunks": chunks, "cells": cells, "verified": verify,
        })
        directory.replace(target)
    except BaseException:
        # Keep a failed preparation for inspection, under a name the loader never reads.
        failed = bundle.directory / f"{FIRE_DIR}.failed-{uuid.uuid4().hex[:8]}"
        if directory.exists():
            shutil.move(str(directory), str(failed))
        raise
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bundle", help="Bundle id (default: the one demo-building.json points at)")
    parser.add_argument("--no-verify", action="store_true",
                        help="Prepare the datasets without the GPU verification of their crossings")
    args = parser.parse_args()
    target = prepare(args.bundle, verify=not args.no_verify)
    manifest = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
    for cell in manifest["cells"]:
        print(f"{cell['a']} x {cell['b']}: {cell['pairCount']} crossings")
    print(f"Wrote {target}")


if __name__ == "__main__":
    main()
