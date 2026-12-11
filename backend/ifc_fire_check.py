"""Where do services pass through fire-rated walls and slabs of the Sixty5 building? (CPU only)

Reads a prepared building bundle (Pierce's verified surface-crossing pairs and the chunk geometry) and the
source IFC files (fire ratings, modelled openings). Every label is a geometric test or a value recorded in
the source data; nothing is estimated and no intent is guessed.

- Rated element: a structure or architecture element whose FireRating, FireResistanceRating, Fire Rating,
  Brandwering or "brandwerendheid (min.)" property holds a number of minutes above 0, on the element or on
  its type ("120min" -> 120, "30 minuten brandwerend" -> 30; "Zelfsluitend" alone is no rating).
- Plate: a rated element whose extent along its direction of least spread (its thin axis) is at most
  plateMaxThickness and at most plateMaxRatio of its next extent. Walls, slabs and boards are plates; columns
  and beams are not, so their crossings are only counted.
- Each recorded crossing of a rated plate H and a service element M is classified from M's vertices that
  lie inside H's in-plane extent (by at least footprintInset), measured across H's thickness:
    passes through   - M reaches both faces of H (within faceTolerance)
    inside thickness - M stays between H's faces
    one face         - M reaches only one face of H, or only touches its edge
- Material at a passage: M's triangle edges are cut with H's mid-plane. A cut point lies in H's material
  when a ray along H's thin axis (slightly skewed) hits H an odd number of times (closed H), or, for an open H,
  hits a face of H within its thickness on both sides. "through solid material": all cut points are in
  material; "partly in material": some are; "through a hole": none are.
- Modelled opening: one of M's triangle edges enters an IfcOpeningElement that voids H (str.ifc). A convex
  opening is shrunk by openingShrink first; a non-convex one (21 of 1,284 in Sixty5) is tested exactly, without
  the shrink: an edge end lies inside it (ray parity) or the edge crosses its surface. The architecture model has no
  service openings, only door and window openings.
- Clean passage: M lies in an opening of a rated structural element without touching it, so Pierce records
  no crossing; found from the opening volumes alone.
- Fire dampers: ventilation elements named "Fire Damper" in the source. A damper in a rated element is the
  provision itself, so dampers are counted on their own and never as passages without an opening.
- Angle: between a passing element's main axis (its direction of largest spread) and the plate's thin axis.
  A duct running lengthwise through a recess of a wall has an angle near 90 degrees.
- Ducts through rated walls: ventilation elements named "Duct" that pass through a rated wall at an angle of
  at most 45 degrees. For each, the gap between the passage (the box of its cut points) and the nearest
  damper's bounding box is reported.

Usage: python -m backend.ifc_fire_check [--bundle ID] [--output PATH]
The bundle defaults to the one demo-building.json points at; the output to <bundle>/fire-check.json.
"""
import argparse
import collections
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
import json
from pathlib import Path

from .prepare_ifc import IFC_ROOT

RATING_PROPERTIES = {"FireRating", "FireResistanceRating", "Fire Rating", "Brandwering", "brandwerendheid (min.)"}
HOSTS = ("structure", "architecture")
SERVICES = ("ventilation", "plumbing", "electrical")
SOURCES = {"structure": "str.ifc", "architecture": "arc.ifc"}


@dataclass(frozen=True)
class Thresholds:
    faceTolerance: float = 0.001
    footprintInset: float = 0.001
    plateMaxThickness: float = 0.6
    plateMaxRatio: float = 0.25
    openingShrink: float = 0.001


def minutes(value):
    """The first number in a rating value, or None."""
    digits = ""
    for character in str(value):
        if character.isdigit():
            digits += character
        elif digits:
            break
    return int(digits) if digits else None


# ---- geometry (numpy arrays in the bundle frame)

def plate_frame(points, thresholds=Thresholds()):
    """Rows of `frame` are the thin axis and two in-plane axes; lo/hi are the element's range along each."""
    import numpy as np

    _, vectors = np.linalg.eigh(np.cov((points - points.mean(axis=0)).T))
    n = vectors[:, 0]
    # Snap near-axis-aligned normals so slabs use z and walls stay horizontal.
    if abs(n[2]) > 0.98:
        n = np.array([0.0, 0.0, 1.0])
    elif abs(n[2]) < 0.02:
        n = np.array([n[0], n[1], 0.0]) / np.hypot(n[0], n[1])
    v = np.cross(n, [0.0, 0.0, 1.0]) if abs(n[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    v -= n * (v @ n)
    v /= np.linalg.norm(v)
    frame = np.stack((n, v, np.cross(n, v)))
    local = points @ frame.T
    lo, hi = local.min(axis=0), local.max(axis=0)
    thickness, second = float(hi[0] - lo[0]), float(np.min(hi[1:] - lo[1:]))
    plate = thickness <= thresholds.plateMaxThickness and thickness <= thresholds.plateMaxRatio * second
    return {"frame": frame, "lo": lo, "hi": hi, "thickness": thickness, "plate": bool(plate)}


def _in_footprint(host, points, inset):
    import numpy as np

    local = points @ host["frame"].T
    inside = np.all((local[:, 1:] >= host["lo"][1:] + inset) & (local[:, 1:] <= host["hi"][1:] - inset), axis=1)
    return local, inside


def classify(host, service_points, thresholds=Thresholds()):
    local, inside = _in_footprint(host, service_points, thresholds.footprintInset)
    u = local[inside, 0]
    if not len(u):
        return "one face"
    lo, hi, tolerance = host["lo"][0], host["hi"][0], thresholds.faceTolerance
    if u.min() <= lo + tolerance and u.max() >= hi - tolerance:
        return "passes through"
    if u.min() >= lo - tolerance and u.max() <= hi + tolerance:
        return "inside thickness"
    return "one face"


def cut_points(host, p0, p1, thresholds=Thresholds()):
    """Where the segments p0->p1 cross the host's mid-plane, inside its in-plane extent."""
    import numpy as np

    n = host["frame"][0]
    middle = (host["lo"][0] + host["hi"][0]) / 2
    u0, u1 = p0 @ n, p1 @ n
    crossing = (u0 - middle) * (u1 - middle) < 0
    t = (middle - u0[crossing]) / (u1[crossing] - u0[crossing])
    points = p0[crossing] + t[:, None] * (p1[crossing] - p0[crossing])
    _, inside = _in_footprint(host, points, thresholds.footprintInset)
    return np.unique(np.round(points[inside], 5), axis=0)


def axis_angle(points, normal):
    """Degrees between the points' direction of largest spread and a unit normal."""
    import numpy as np

    _, vectors = np.linalg.eigh(np.cov((points - points.mean(axis=0)).T))
    return float(np.degrees(np.arccos(min(1.0, abs(float(vectors[:, -1] @ normal))))))


def is_damper(name):
    return "Fire Damper" in name


def ray_distances(positions, triangles, host, points, sign=1.0):
    """Distance to every triangle each ray hits (inf for a miss); rays run along +-thin axis, slightly skewed."""
    import numpy as np

    frame = host["frame"]
    direction = sign * frame[0] + 1e-3 * frame[1] + 1.7e-3 * frame[2]
    direction /= np.linalg.norm(direction)
    a = positions[triangles[:, 0]]
    e1, e2 = positions[triangles[:, 1]] - a, positions[triangles[:, 2]] - a
    pvec = np.cross(direction, e2)
    det = np.einsum("ij,ij->i", e1, pvec)
    keep = np.abs(det) > 1e-14
    a, e1, e2, pvec, inverse = a[keep], e1[keep], e2[keep], pvec[keep], 1.0 / det[keep]
    tvec = points[:, None, :] - a[None, :, :]
    u = np.einsum("pij,ij->pi", tvec, pvec) * inverse
    qvec = np.cross(tvec, e1[None, :, :])
    v = (qvec @ direction) * inverse
    t = np.einsum("pij,ij->pi", qvec, e2) * inverse
    return np.where((u >= 0) & (v >= 0) & (u + v <= 1) & (t > 1e-9), t, np.inf)


def in_material(positions, triangles, host, points, closed):
    import numpy as np

    if closed:
        return np.isfinite(ray_distances(positions, triangles, host, points)).sum(axis=1) % 2 == 1
    reach = host["thickness"] + 0.002
    return ((ray_distances(positions, triangles, host, points, 1.0).min(axis=1) <= reach)
            & (ray_distances(positions, triangles, host, points, -1.0).min(axis=1) <= reach))


def passage(positions, triangles, host, closed, p0, p1, thresholds=Thresholds()):
    """Material at a passage: (label, cut points in material, cut points)."""
    points = cut_points(host, p0, p1, thresholds)
    if not len(points):
        return "no cut at mid-plane", 0, 0
    inside = int(in_material(positions, triangles, host, points, closed).sum())
    label = ("through solid material" if inside == len(points) else
             "partly in material" if inside else "through a hole")
    return label, inside, len(points)


def halfspaces(vertices, faces, shrink):
    """Inward-shrunk planes (n, d) with n.x <= d inside a convex mesh, or None if it is not convex."""
    import numpy as np

    a, b, c = vertices[faces[:, 0]], vertices[faces[:, 1]], vertices[faces[:, 2]]
    normals = np.cross(b - a, c - a)
    lengths = np.linalg.norm(normals, axis=1)
    keep = lengths > 1e-12
    normals = normals[keep] / lengths[keep, None]
    d = np.einsum("ij,ij->i", normals, a[keep])
    flip = normals @ vertices.mean(axis=0) > d
    normals[flip] *= -1
    d[flip] *= -1
    planes = np.unique(np.round(np.c_[normals, d], 6), axis=0)
    n, d = planes[:, :3], planes[:, 3]
    if np.any(vertices @ n.T - d > 1e-4):
        return None
    return n, d - shrink


def segments_enter(planes, p0, p1):
    """Which segments p0->p1 enter the convex volume (Cyrus-Beck)."""
    import numpy as np

    n, d = planes
    numerator = d[None, :] - p0 @ n.T
    denominator = (p1 - p0) @ n.T
    with np.errstate(divide="ignore", invalid="ignore"):
        t = numerator / denominator
    t_enter = np.max(np.where(denominator < 0, t, -np.inf), axis=1, initial=-np.inf)
    t_leave = np.min(np.where(denominator > 0, t, np.inf), axis=1, initial=np.inf)
    outside = np.any((denominator == 0) & (numerator < 0), axis=1)
    return (np.maximum(t_enter, 0) <= np.minimum(t_leave, 1)) & ~outside


SKEW = (0.3127, 0.1693, 0.9346)


def points_inside(vertices, faces, points):
    """Ray parity of each point against a closed mesh, along one skewed direction."""
    import numpy as np

    direction = np.asarray(SKEW) / np.linalg.norm(SKEW)
    a = vertices[faces[:, 0]]
    e1, e2 = vertices[faces[:, 1]] - a, vertices[faces[:, 2]] - a
    pvec = np.cross(direction, e2)
    det = np.einsum("ij,ij->i", e1, pvec)
    keep = np.abs(det) > 1e-14
    a, e1, e2, pvec, inverse = a[keep], e1[keep], e2[keep], pvec[keep], 1.0 / det[keep]
    inside = np.zeros(len(points), dtype=bool)
    for start in range(0, len(points), 2048):
        tvec = points[start:start + 2048, None, :] - a[None, :, :]
        u = np.einsum("pij,ij->pi", tvec, pvec) * inverse
        qvec = np.cross(tvec, e1[None, :, :])
        v = (qvec @ direction) * inverse
        t = np.einsum("pij,ij->pi", qvec, e2) * inverse
        inside[start:start + 2048] = ((u >= 0) & (v >= 0) & (u + v <= 1) & (t > 1e-12)).sum(axis=1) % 2 == 1
    return inside


def segments_cross(vertices, faces, p0, p1):
    """Which segments p0->p1 cross a triangle of the mesh."""
    import numpy as np

    a = vertices[faces[:, 0]]
    e1, e2 = vertices[faces[:, 1]] - a, vertices[faces[:, 2]] - a
    crossed = np.zeros(len(p0), dtype=bool)
    for start in range(0, len(p0), 1024):
        q0, d = p0[start:start + 1024], p1[start:start + 1024] - p0[start:start + 1024]
        pvec = np.cross(d[:, None, :], e2[None, :, :])
        det = np.einsum("tj,stj->st", e1, pvec)
        ok = np.abs(det) > 1e-18
        inverse = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
        tvec = q0[:, None, :] - a[None, :, :]
        u = np.einsum("stj,stj->st", tvec, pvec) * inverse
        qvec = np.cross(tvec, e1[None, :, :])
        v = np.einsum("sj,stj->st", d, qvec) * inverse
        t = np.einsum("tj,stj->st", e2, qvec) * inverse
        crossed[start:start + 1024] = np.any(ok & (u >= 0) & (v >= 0) & (u + v <= 1) & (t >= 0) & (t <= 1), axis=1)
    return crossed


def segments_enter_mesh(vertices, faces, p0, p1):
    """Which segments meet the volume of a closed (possibly non-convex) mesh: an end inside, or a surface crossing."""
    return points_inside(vertices, faces, p0) | points_inside(vertices, faces, p1) | segments_cross(vertices, faces, p0, p1)


def box_gap(bounds, others):
    """Euclidean gap between one box and each of many boxes (0 where they touch or overlap)."""
    import numpy as np

    return np.linalg.norm(np.clip(np.maximum(others[:, 0] - bounds[1], bounds[0] - others[:, 1]), 0, None), axis=1)


# ---- bundle access

class Bundle:
    def __init__(self, directory):
        import numpy as np

        self.directory = Path(directory)
        self.manifest = json.loads((self.directory / "manifest.json").read_text(encoding="utf-8"))
        self.elements = self.manifest["elements"]
        self.origin = np.asarray(self.manifest["origin"])
        self.ranges = {(chunk["discipline"], r["id"]): (chunk, r["first"], r["count"])
                       for chunk in self.manifest["chunks"] for r in chunk["ranges"]}
        self._chunks = {}

    def pairs(self, a, b):
        import numpy as np

        return np.fromfile(self.directory / f"pairs-{a}-{b}.bin", dtype="<u4").reshape(-1, 2)

    def triangles(self, discipline, element_id):
        import numpy as np

        chunk, first, count = self.ranges[(discipline, element_id)]
        if chunk["file"] not in self._chunks:
            raw = (self.directory / chunk["file"]).read_bytes()
            vertices = chunk["vertices"]
            self._chunks[chunk["file"]] = (
                np.frombuffer(raw[:12 * vertices], "<f4").reshape(-1, 3).astype(np.float64),
                np.frombuffer(raw[12 * vertices:], "<u4").reshape(-1, 3))
        positions, indices = self._chunks[chunk["file"]]
        return positions, indices[first:first + count]

    def vertices(self, discipline, element_id):
        import numpy as np

        positions, triangles = self.triangles(discipline, element_id)
        return positions[np.unique(triangles)]

    def segments(self, discipline, element_id):
        positions, triangles = self.triangles(discipline, element_id)
        edges = triangles[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2)
        return positions[edges[:, 0]], positions[edges[:, 1]]

    def floor(self, element):
        if element.get("storey") is None:
            return None
        return min(self.manifest["floors"], key=lambda floor: abs(floor["elevation"] - element["storey"]))["name"]


# ---- source data

def fire_ratings(model):
    """{GlobalId: minutes} for every element with a rating property, from the element or its type."""
    values = collections.defaultdict(list)

    def collect(definition, objects):
        if not definition.is_a("IfcPropertySet"):
            return
        for prop in definition.HasProperties or ():
            if (prop.is_a("IfcPropertySingleValue") and prop.Name in RATING_PROPERTIES
                    and prop.NominalValue is not None):
                number = minutes(prop.NominalValue.wrappedValue)
                if number is not None:
                    for obj in objects:
                        if obj.is_a("IfcElement"):
                            values[obj.GlobalId].append(number)

    for rel in model.by_type("IfcRelDefinesByProperties"):
        collect(rel.RelatingPropertyDefinition, rel.RelatedObjects)
    for rel in model.by_type("IfcRelDefinesByType"):
        for definition in rel.RelatingType.HasPropertySets or ():
            collect(definition, rel.RelatedObjects)
    return {gid: max(numbers) for gid, numbers in values.items()}


def load_inputs(bundle, sources, thresholds=Thresholds()):
    """Ratings by (discipline, element id) and the openings of rated structural elements."""
    import ifcopenshell
    import ifcopenshell.geom
    import numpy as np

    by_gid = {d: {e["globalId"]: e for e in bundle.elements[d]} for d in HOSTS}
    ratings, missing, models = {}, collections.Counter(), {}
    for discipline in HOSTS:
        models[discipline] = ifcopenshell.open(str(sources / SOURCES[discipline]))
        for gid, rating in fire_ratings(models[discipline]).items():
            element = by_gid[discipline].get(gid)
            if element is not None:
                ratings[(discipline, element["id"])] = rating
            elif rating > 0:
                missing[f"{discipline} {models[discipline].by_guid(gid).is_a()} {rating}"] += 1
    settings = ifcopenshell.geom.settings()
    settings.set("use-world-coords", True)
    settings.set("weld-vertices", True)
    openings = collections.defaultdict(list)
    for rel in models["structure"].by_type("IfcRelVoidsElement"):
        host = by_gid["structure"].get(rel.RelatingBuildingElement.GlobalId)
        if host is None or ratings.get(("structure", host["id"]), 0) <= 0:
            continue
        try:
            shape = ifcopenshell.geom.create_shape(settings, rel.RelatedOpeningElement)
        except RuntimeError:
            missing["opening without geometry"] += 1
            continue
        vertices = np.asarray(shape.geometry.verts, dtype=np.float64).reshape(-1, 3) - bundle.origin
        faces = np.asarray(shape.geometry.faces, dtype=np.int64).reshape(-1, 3)
        openings[host["id"]].append({"globalId": rel.RelatedOpeningElement.GlobalId, "vertices": vertices,
                                     "faces": faces})
    return {"ratings": ratings, "missing": dict(missing), "openings": dict(openings)}


# ---- the check

def group(element):
    if element["class"].startswith("IfcWall"):
        return "wall"
    return {"IfcSlab": "slab", "IfcCovering": "board/cladding", "IfcDoor": "door", "IfcWindow": "window",
            "IfcColumn": "column", "IfcBeam": "beam"}.get(element["class"], element["class"])


def check(bundle, inputs, thresholds=Thresholds()):
    import numpy as np

    ratings, elements = inputs["ratings"], bundle.elements
    openings = {host: [{**o, "lo": o["vertices"].min(axis=0), "hi": o["vertices"].max(axis=0),
                        "planes": halfspaces(o["vertices"], o["faces"], thresholds.openingShrink)} for o in items]
                for host, items in inputs["openings"].items()}

    def enters(opening, discipline, element_id):
        bounds = np.asarray(elements[discipline][element_id]["bounds"])
        shrink = thresholds.openingShrink
        if np.any(bounds[0] >= opening["hi"] - shrink) or np.any(bounds[1] <= opening["lo"] + shrink):
            return False
        segments = bundle.segments(discipline, element_id)
        if opening["planes"] is None:
            return bool(segments_enter_mesh(opening["vertices"], opening["faces"], *segments).any())
        return bool(segments_enter(opening["planes"], *segments).any())

    frames, rows = {}, []
    for host_discipline in HOSTS:
        for service in SERVICES:
            for host_id, service_id in bundle.pairs(host_discipline, service).tolist():
                rating = ratings.get((host_discipline, host_id), 0)
                if rating <= 0:
                    continue
                host = elements[host_discipline][host_id]
                if (host_discipline, host_id) not in frames:
                    frames[(host_discipline, host_id)] = plate_frame(bundle.vertices(host_discipline, host_id), thresholds)
                frame = frames[(host_discipline, host_id)]
                kind = classify(frame, bundle.vertices(service, service_id), thresholds) if frame["plate"] else "crosses (not a plate)"
                row = {"host": host_discipline, "hostId": host_id, "group": group(host), "rating": rating,
                       "floor": bundle.floor(host), "service": service, "serviceId": service_id, "kind": kind}
                if is_damper(elements[service][service_id]["name"]):
                    row["fireDamper"] = True
                if kind == "passes through":
                    row["angle"] = round(axis_angle(bundle.vertices(service, service_id), frame["frame"][0]), 1)
                    positions, triangles = bundle.triangles(host_discipline, host_id)
                    row["material"], row["cutsInMaterial"], row["cuts"] = passage(
                        positions, triangles, frame, host.get("closed", True), *bundle.segments(service, service_id),
                        thresholds)
                    row["hostClosed"] = host.get("closed", True)
                if host_discipline == "structure" and frame["plate"]:
                    row["opening"] = next((o["globalId"] for o in openings.get(host_id, ())
                                           if enters(o, service, service_id)), None)
                rows.append(row)

    touching = {(r["hostId"], r["service"], r["serviceId"]) for r in rows if r["host"] == "structure"}
    service_bounds = {d: np.asarray([e["bounds"] for e in elements[d]]) for d in SERVICES}
    clean = []
    for host_id, items in openings.items():
        for opening in items:
            for service in SERVICES:
                boxes = service_bounds[service]
                candidates = np.flatnonzero(np.all(boxes[:, 0] < opening["hi"] - thresholds.openingShrink, axis=1)
                                            & np.all(boxes[:, 1] > opening["lo"] + thresholds.openingShrink, axis=1))
                for service_id in candidates.tolist():
                    if (host_id, service, service_id) not in touching and enters(opening, service, service_id):
                        clean.append({"hostId": host_id, "opening": opening["globalId"], "service": service,
                                      "serviceId": service_id, "rating": ratings[("structure", host_id)],
                                      "group": group(elements["structure"][host_id])})

    ventilation = elements["ventilation"]
    dampers = np.asarray([e["bounds"] for e in ventilation if is_damper(e["name"])]).reshape(-1, 2, 3)
    ducts = []
    for r in rows:
        if (r["service"] == "ventilation" and r["group"] == "wall" and r["kind"] == "passes through"
                and "Duct" in ventilation[r["serviceId"]]["name"] and not r.get("fireDamper") and r["angle"] <= 45):
            frame = frames[(r["host"], r["hostId"])]
            cuts = cut_points(frame, *bundle.segments("ventilation", r["serviceId"]), thresholds)
            if not len(cuts):
                continue
            passage_box = np.stack((cuts.min(axis=0), cuts.max(axis=0)))
            gap = box_gap(passage_box, dampers).min() if len(dampers) else None
            ducts.append({"host": r["host"], "hostId": r["hostId"], "rating": r["rating"], "floor": r["floor"],
                          "serviceId": r["serviceId"], "angle": r["angle"], "material": r["material"],
                          "nearestDamperGap": None if gap is None else round(float(gap), 3)})
    return {"rows": rows, "clean": clean, "dampers": len(dampers), "ductsThroughRatedWalls": ducts}


def summarize(result):
    rows = result["rows"]
    dampers = [r for r in rows if r.get("fireDamper")]
    rows = [r for r in rows if not r.get("fireDamper")]
    through = [r for r in rows if r["kind"] == "passes through"]
    unprovided = [r for r in through if not r.get("opening")]
    count = lambda items, key: dict(sorted(collections.Counter(map(key, items)).items(), key=lambda kv: str(kv[0])))
    label = lambda *parts: " | ".join(str(part) for part in parts)
    gaps = [d["nearestDamperGap"] for d in result["ductsThroughRatedWalls"]]
    return {
        "crossingsWithRatedElements": count(rows, lambda r: r["kind"]),
        "passesThrough": len(through),
        "passesThroughWithoutOpening": len(unprovided),
        "withoutOpeningByHost": count(unprovided, lambda r: label(r["host"], r["group"], r["rating"])),
        "withoutOpeningByService": count(unprovided, lambda r: r["service"]),
        "materialAtPassage": count(through, lambda r: label(r["material"], "opening" if r.get("opening") else "no opening",
                                                         "closed host" if r["hostClosed"] else "open host")),
        "distinctServicesWithoutOpening": len({(r["service"], r["serviceId"]) for r in unprovided}),
        "distinctRatedElementsWithoutOpening": len({(r["host"], r["hostId"]) for r in unprovided}),
        "cleanPassages": count(result["clean"], lambda r: label(r["group"], r["rating"], r["service"])),
        "anglesWithoutOpening": count(unprovided, lambda r: "<=45 deg" if r["angle"] <= 45 else ">45 deg"),
        "fireDampers": result["dampers"],
        "fireDampersAtRatedElements": count(dampers, lambda r: label(r["kind"], r["group"], r["rating"])),
        "ductsThroughRatedWalls": len(gaps),
        "ductsWithDamperWithin": {f"{limit} m": sum(g is not None and g <= limit for g in gaps)
                                  for limit in (0.0, 0.1, 0.5, 1.0)},
    }


def default_bundle():
    return json.loads((IFC_ROOT / "demo-building.json").read_text(encoding="utf-8"))["id"]


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bundle", help="Bundle id (default: the one demo-building.json points at)")
    parser.add_argument("--output", type=Path, help="Default: <bundle>/fire-check.json")
    args = parser.parse_args()
    bundle = Bundle(IFC_ROOT / "runs" / (args.bundle or default_bundle()))
    thresholds = Thresholds()
    inputs = load_inputs(bundle, IFC_ROOT / "sources", thresholds)
    result = check(bundle, inputs, thresholds)
    summary = summarize(result)
    output = args.output or bundle.directory / "fire-check.json"
    output.write_text(json.dumps({
        "bundle": bundle.directory.name, "checkedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "inputs": [i for i in bundle.manifest["inputs"] if i["discipline"] in HOSTS],
        "thresholds": asdict(thresholds), "ratedElementsNotInBundle": inputs["missing"],
        "summary": summary, **result}, default=str), encoding="utf-8")
    print(json.dumps(summary, indent=1))
    print(f"Wrote {output}")


if __name__ == "__main__":
    main()
