"""Shared IFC tessellation, audit and export helpers for the Sixty5 preparation scripts."""
from itertools import chain
import json
import os
import struct

from .paths import demo_dir
from .prepare import digest, preprocess, run_step
from .runner import ROOT, pierce_executable

IFC_ROOT = demo_dir() / "ifc"
SOURCE = "https://huggingface.co/datasets/sylvainHellin/ifc-bench/tree/main/projects/sixty5"
# The licence (CC BY 4.0) credits the original authors; Stam + De Koning published the models, and the IFC headers
# and project credits name the firms that made them. Existing bundles keep the string they were prepared with.
ATTRIBUTION = ("Sixty5 (Bouwveld S1, Strijp-S, Eindhoven). Design models \u00a9 original authors (Diederendirrix, "
               "Adviesbureau Tielemans, Homij), provided by Stam + De Koning via buildingSMART Community Sample "
               "Test Files (SDK - S1), CC BY 4.0. Copies from IFC-Bench.")
DISCIPLINES = {"structure": ("IfcBeam", "IfcColumn", "IfcSlab", "IfcWall"),
               "ventilation": ("IfcFlowSegment", "IfcFlowFitting")}


def write_json(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, allow_nan=False), encoding="utf-8")


def bounds(vertices):
    return [vertices.min(axis=0).tolist(), vertices.max(axis=0).tolist()]


def storeys(model, classes):
    from ifcopenshell.util.element import get_container
    from ifcopenshell.util.placement import get_storey_elevation
    from ifcopenshell.util.unit import calculate_unit_scale

    scale = calculate_unit_scale(model)
    groups = {s.GlobalId: {"id": s.GlobalId, "name": s.Name or s.GlobalId,
                           "elevation": get_storey_elevation(s) * scale, "elements": []}
              for s in model.by_type("IfcBuildingStorey")}
    for element in sorted(set(chain.from_iterable(model.by_type(c) for c in classes)),
                          key=lambda e: (e.GlobalId, e.id())):
        floor = get_container(element, ifc_class="IfcBuildingStorey")
        if floor and floor.GlobalId in groups:
            groups[floor.GlobalId]["elements"].append(element)
    return groups


def audit(vertices, faces):
    import numpy as np

    if (not len(vertices) or not len(faces) or not np.isfinite(vertices).all()
            or faces.min() < 0 or faces.max() >= len(vertices)):
        return "invalid positions or triangle indices"
    triangles = vertices[faces].astype(np.float64)
    if np.any(np.all(np.cross(triangles[:, 1] - triangles[:, 0],
                              triangles[:, 2] - triangles[:, 0]) == 0, axis=1)):
        return "degenerate triangle"
    directed = np.concatenate((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]))
    _, inverse, counts = np.unique(np.sort(directed, axis=1), axis=0,
                                   return_inverse=True, return_counts=True)
    if np.any(counts != 2):
        return "open or non-manifold edge"
    if np.any(np.bincount(inverse, weights=(directed[:, 0] < directed[:, 1])) != 1):
        return "inconsistent winding"
    return None


def tessellate(model, floor):
    import ifcopenshell.geom
    import numpy as np

    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("weld-vertices", True)
    settings.set("disable-opening-subtractions", False)
    elements = floor["elements"]
    if not elements:
        return [], []
    iterator = ifcopenshell.geom.iterator(settings, model, min(8, os.cpu_count() or 1),
                                         include=elements)
    converted = {}
    if iterator.initialize():
        while True:
            shape = iterator.get()
            geometry = shape.geometry
            converted[shape.id] = (np.asarray(geometry.verts, dtype=np.float64).reshape(-1, 3),
                                   np.asarray(geometry.faces, dtype=np.int64).reshape(-1, 3))
            if not iterator.next():
                break
    meshes, excluded = [], []
    for element in elements:
        info = {"globalId": element.GlobalId, "class": element.is_a(), "name": element.Name or ""}
        result = converted.get(element.id())
        if result is None:
            excluded.append({**info, "reason": "IfcOpenShell produced no geometry"})
        elif not len(result[0]) or not np.isfinite(result[0]).all():
            excluded.append({**info, "reason": "empty or non-finite positions"})
        else:
            meshes.append((info, *result))
    return meshes, excluded


def surface(faces):
    """Whether a mesh encloses a volume and whether its triangles agree on which side is outside.

    Closed: every edge is shared by exactly two triangles. Consistent winding: every edge shared by two
    triangles is traversed once in each direction, and no edge is shared by more than two.
    """
    import numpy as np

    directed = np.concatenate((faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]))
    _, inverse, counts = np.unique(np.sort(directed, axis=1), axis=0, return_inverse=True, return_counts=True)
    inverse = inverse.reshape(-1)
    forward = np.bincount(inverse, weights=(directed[:, 0] < directed[:, 1]), minlength=len(counts))
    shared = counts == 2
    return bool(np.all(shared)), bool(np.all(counts <= 2) and np.all(forward[shared] == 1))


def drop_flat_triangles(positions, faces):
    """Remove triangles without area and the positions only they used."""
    import numpy as np

    triangles = positions[faces].astype(np.float64)
    keep = np.any(np.cross(triangles[:, 1] - triangles[:, 0], triangles[:, 2] - triangles[:, 0]) != 0, axis=1)
    faces = faces[keep]
    used, compact = np.unique(faces.reshape(-1), return_inverse=True)
    return positions[used], compact.reshape(-1, 3), int(np.count_nonzero(~keep))


def normalize(meshes, origin, excluded, *, include_open=False):
    """Move meshes into the shared frame and weld them.

    By default only closed, consistently wound meshes are accepted. With include_open, every mesh with
    triangles that have area is accepted, flat triangles are removed, and each element records whether
    its surface is closed and consistently wound. Surface crossings need neither; containment needs both.
    """
    import numpy as np

    accepted = []
    for info, vertices, faces in meshes:
        positions = (vertices - origin).astype("<f4")
        # Weld positions after conversion, where distinct input points can coincide.
        positions, remap = np.unique(positions, axis=0, return_inverse=True)
        remap = remap.reshape(-1)
        if not (faces.size and faces.min() >= 0 and faces.max() < len(vertices)):
            excluded.append({**info, "reason": "empty or invalid triangle indices"})
            continue
        faces = remap[faces]
        if include_open:
            positions, faces, flat = drop_flat_triangles(positions, faces)
            if not len(faces):
                excluded.append({**info, "reason": "no triangles with area"})
                continue
            closed, consistent = surface(faces)
            details = {"closed": closed, "consistentWinding": consistent}
            if flat:
                details["flatTrianglesRemoved"] = flat
            accepted.append(({**info, "bounds": bounds(positions), **details}, positions, faces))
            continue
        problem = audit(positions, faces)
        if problem:
            excluded.append({**info, "reason": problem})
        else:
            accepted.append(({**info, "bounds": bounds(positions)}, positions, faces))
    return accepted


def mesh_volume(vertices, faces):
    """Enclosed volume of a closed, consistently wound triangle mesh."""
    import numpy as np

    v = vertices.astype(np.float64)
    a, b, c = v[faces[:, 0]], v[faces[:, 1]], v[faces[:, 2]]
    return abs(float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum()) / 6)


def mesh_area(vertices, faces):
    """Surface area of a triangle mesh, closed or not."""
    import numpy as np

    v = vertices.astype(np.float64)
    a, b, c = v[faces[:, 0]], v[faces[:, 1]], v[faces[:, 2]]
    return float(np.linalg.norm(np.cross(b - a, c - a), axis=1).sum()) / 2


def drop_duplicates(meshes, reference, excluded, *, overlap=0.9, tolerance=0.1):
    """Drop meshes that repeat a reference element: nearly the same box and nearly the same volume.

    Architectural models often re-model load-bearing walls and floors that the structural model owns.
    Those copies coincide face for face with the structural element and carry no extra information.
    An open mesh encloses no volume, so when either mesh is open their surface areas are compared instead.
    """
    import numpy as np

    if not meshes or not reference:
        return meshes
    low = np.asarray([v.min(axis=0) for _, v, _ in reference], dtype=np.float64)
    high = np.asarray([v.max(axis=0) for _, v, _ in reference], dtype=np.float64)
    closed = np.asarray([info.get("closed", True) for info, _, _ in reference])
    volumes = np.asarray([mesh_volume(v, f) if c else 0.0 for (_, v, f), c in zip(reference, closed)])
    areas = None
    kept = []
    for info, vertices, faces in meshes:
        a0, a1 = vertices.min(axis=0).astype(np.float64), vertices.max(axis=0).astype(np.float64)
        shared = np.clip(np.minimum(high, a1) - np.maximum(low, a0), 0, None).prod(axis=1)
        union = (high - low).prod(axis=1) + (a1 - a0).prod() - shared
        ratio = np.divide(shared, union, out=np.zeros_like(shared), where=union > 0)
        best = int(np.argmax(ratio))
        if info.get("closed", True) and closed[best]:
            measure, expected = mesh_volume(vertices, faces), volumes[best]
        else:
            if areas is None:
                areas = np.asarray([mesh_area(v, f) for _, v, f in reference])
            measure, expected = mesh_area(vertices, faces), areas[best]
        if ratio[best] > overlap and abs(measure - expected) <= tolerance * max(expected, 1e-12):
            excluded.append({**info, "reason": f"duplicates structural element {reference[best][0]['globalId']}"})
        else:
            kept.append((info, vertices, faces))
    return kept


def intersects(a, b):
    return all(a[0][axis] <= b[1][axis] and b[0][axis] <= a[1][axis] for axis in range(3))


def export_side(directory, discipline, meshes, *, by_storey=False):
    import numpy as np

    elements, chunks = [], []
    centers = np.asarray([(v.min(axis=0) + v.max(axis=0)) / 2 for _, v, _ in meshes])
    lo, span = centers.min(axis=0), np.maximum(centers.max(axis=0) - centers.min(axis=0), 1e-6)
    tiles = np.minimum(((centers - lo) / span * 4).astype(int), 3)
    groups = {}
    with (directory / f"{discipline}.obj").open("w", encoding="ascii") as obj:
        offset = 1
        for index, ((info, vertices, faces), tile) in enumerate(zip(meshes, tiles)):
            elements.append({**info, "id": index})
            group = info["storey"] if by_storey else tuple(tile[:2])
            groups.setdefault(group, []).append((index, vertices, faces))
            obj.write(f"o element_{index}\n")
            np.savetxt(obj, vertices, fmt="v %.9g %.9g %.9g")
            np.savetxt(obj, faces + offset, fmt="f %d %d %d")
            offset += len(vertices)
    for batch, group in enumerate(groups.values()):
        name = f"{discipline}-{batch}.bin"
        ranges, offset, triangle = [], 0, 0
        with (directory / name).open("wb") as stream:
            for index, vertices, faces in group:
                stream.write(vertices.tobytes())
                ranges.append({"id": index, "first": triangle, "count": len(faces)})
                triangle += len(faces)
            for _, vertices, faces in group:
                stream.write((faces + offset).astype("<u4").tobytes())
                offset += len(vertices)
        chunks.append({"file": name, "discipline": discipline, "vertices": offset,
                       "triangles": triangle, "ranges": ranges})
    return elements, chunks


def verify_object_mapping(path, meshes):
    import numpy as np

    counts = [len(faces) for _, _, faces in meshes]
    with path.open("rb") as stream:
        magic, version, vertices, triangles, mappings, _, _, _, _ = struct.unpack(
            "<II5QBB6x", stream.read(56))
        if (magic, version, triangles, mappings) != (0x52334442, 4, sum(counts), sum(counts)):
            raise ValueError(f"Prepared geometry has unexpected counts: {path.name}")
        stream.seek(56 + (vertices + triangles) * 12)
        ids = np.fromfile(stream, dtype="<i4", count=mappings)
    expected = np.repeat(np.arange(len(counts), dtype=np.int32), counts)
    if not np.array_equal(ids, expected):
        raise ValueError(f"Prepared triangle IDs differ from viewer element IDs: {path.name}")


def rejected_examples(sides, pairs, maximum=8):
    import numpy as np

    if not sides[1] or maximum <= 0:
        return []
    confirmed = set(pairs)
    boxes = np.asarray([element["bounds"] for element in sides[1]])
    examples = []
    for a in sides[0]:
        low, high = a["bounds"]
        matches = np.flatnonzero(np.all((boxes[:, 0] <= high) & (boxes[:, 1] >= low), axis=1))
        for index in matches:
            b = sides[1][index]
            pair = (a["id"], b["id"])
            if pair not in confirmed:
                examples.append(pair)
                if len(examples) == maximum:
                    return examples
    return examples
