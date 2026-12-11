"""Free queries of the demo (plan C2): a request resolved to a stored cell, masks and the query text.

Pure: it takes the cell's pairs (stored order) and, if recorded, one direction byte per pair. The bundle stores
each discipline pair once (`manifest["cells"]`); a request in the other order is answered from the same cell
with the sides, the masks and the direction bits swapped.

Masks: until the worker has query-time masks (plan A4), the join runs whole and the backend keeps the pairs
inside the masks. The plan says so (`masksAppliedBy`), and a masked query is never presented as faster.
"""
FROM_A, FROM_B = 1, 2


class QueryError(ValueError):
    """A request the bundle cannot answer; `code` "not_available" marks a feature that is not built yet."""

    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def stored_cell(manifest, a, b):
    """(cell, swapped) for disciplines a and b in request order."""
    if a == b:
        raise QueryError("Pick two different disciplines.")
    for cell in manifest["cells"]:
        if (cell["a"], cell["b"]) == (a, b):
            return cell, False
        if (cell["a"], cell["b"]) == (b, a):
            return cell, True
    raise QueryError(f"{a} × {b} is not a cell of the demo bundle.")


def side_mask(manifest, side, floor_index=None):
    """Boolean mask over the side's elements, or None for all of them.

    `floor_index` is the bundle's floors.json (plan B3): a floor index per element, by discipline.
    """
    import numpy as np

    elements = manifest["elements"][side["discipline"]]
    mask = None
    if side.get("classes"):
        known = {element["class"] for element in elements}
        unknown = sorted(set(side["classes"]) - known)
        if unknown:
            raise QueryError(f"{side['discipline']} has no elements of class {', '.join(unknown)}.")
        mask = np.array([element["class"] in side["classes"] for element in elements], dtype=bool)
    if side.get("floors"):
        if floor_index is None:
            raise QueryError("Floor filters need the bundle's floor index. Run python -m backend.prepare_ifc_floors.",
                             "not_available")
        floors = len(manifest.get("floors", []))
        if any(not 0 <= floor < floors for floor in side["floors"]):
            raise QueryError(f"Floors are numbered 0 to {floors - 1}.")
        on_floor = np.isin(np.asarray(floor_index["elements"][side["discipline"]]), side["floors"])
        mask = on_floor if mask is None else mask & on_floor
    return mask


def answer(manifest, a, b, pairs, flags=None, floor_index=None):
    """Pairs in request order with their direction bits, the counts and the selection.

    `a` and `b` are sides ({discipline, classes?, floors?}) in request order; `pairs` is the stored cell's
    (n, 2) array; `flags` holds one byte per stored pair (bit 1 = found from the stored A's edges, bit 2 = from
    the stored B's edges), or None when no direction runs exist.
    """
    import numpy as np

    cell, swapped = stored_cell(manifest, a["discipline"], b["discipline"])
    mask_a, mask_b = side_mask(manifest, a, floor_index), side_mask(manifest, b, floor_index)
    pairs = np.asarray(pairs, dtype=np.int64).reshape(-1, 2)
    if swapped:
        pairs = pairs[:, ::-1]
        if flags is not None:
            flags = ((flags & FROM_A) << 1) | ((flags & FROM_B) >> 1)
    keep = np.ones(len(pairs), dtype=bool)
    if mask_a is not None:
        keep &= mask_a[pairs[:, 0]]
    if mask_b is not None:
        keep &= mask_b[pairs[:, 1]]
    pairs = pairs[keep]
    if flags is not None:
        flags = np.asarray(flags, dtype=np.uint8)[keep]
        counts = {"fromAOnly": int((flags == FROM_A).sum()), "fromBOnly": int((flags == FROM_B).sum()),
                  "both": int((flags == FROM_A | FROM_B).sum())}
    else:
        counts = {"fromAOnly": None, "fromBOnly": None, "both": None}
    selection = {name: {"elements": int(len(manifest["elements"][side["discipline"]]) if mask is None else mask.sum()),
                        "of": len(manifest["elements"][side["discipline"]]), "edges": None}
                 for name, side, mask in (("a", a, mask_a), ("b", b, mask_b))}
    rows = [[int(x), int(y), int(f)] for (x, y), f in
            zip(pairs.tolist(), flags.tolist() if flags is not None else [0] * len(pairs))]
    return {"cell": cell, "swapped": swapped, "pairs": rows, "counts": {"total": len(rows), **counts},
            "selection": {**selection, "containersSkipped": None}, "query": text(a, b, cell, swapped)}


def _filters(alias, side):
    clauses = []
    if side.get("classes"):
        clauses.append(f"{alias}.class IN ({', '.join(repr(c) for c in side['classes'])})")
    if side.get("floors"):
        clauses.append(f"{alias}.floor IN ({', '.join(str(f) for f in side['floors'])})")
    return clauses


def text(a, b, cell, swapped):
    """The query as SQL, with the paper's predicate name, and its plan."""
    where = _filters("a", a) + _filters("b", b)
    sql = (f"SELECT a.id, b.id\nFROM {a['discipline']} a JOIN {b['discipline']} b ON OVERLAPS(a.geom, b.geom)"
           + (f"\nWHERE {' AND '.join(where)}" if where else ""))
    plan = [f"Pierce: overlap join of the stored cell {cell['a']} × {cell['b']}, whole"
            + (" (answered in the other order)" if swapped else "")]
    if where:
        plan.append("backend: keep the pairs inside the masks (until the worker masks at query time)")
    return {"sql": sql, "plan": plan}
