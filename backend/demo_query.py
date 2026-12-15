"""Free queries of the demo (plan C2): a request resolved to a stored cell, masks and the query text.

Pure: it takes the cell's pairs (stored order) and, if recorded, one direction byte per pair. The bundle stores
each discipline pair once (`manifest["cells"]`); a request in the other order is answered from the same cell
with the sides, the masks and the direction bits swapped.

Masks: live, the worker applies them at query time (protocol 4, `worker_masks`). Replay serves the recorded
pairs of the whole join, and the backend keeps those inside the masks. The plan says which (`masked_by`).

Moves: a request moves one of its sides by a vector in metres (the bundle frame). The worker's `offset` moves
the stored cell's A side relative to B, so a move of the stored B side is sent negated (`stored_offset`).

Predicates (plan A5): containment returns the pairs in which one element lies inside the other without their
surfaces crossing, in one direction; intersection returns the overlap pairs and the inside pairs of both. Flags 4
and 8 mark the inside pairs; on a swap the direction and the flags trade sides like everything else.
"""
import base64

FROM_A, FROM_B = 1, 2
INSIDE_A, INSIDE_B = 4, 8  # A inside B, B inside A (plan A5)
CONTAINMENT = ("bInA", "aInB")  # the containment predicate's directions: B's objects inside A's, A's inside B's
WORKER, BACKEND = "worker", "backend"
AXES = {"x": 0, "y": 1, "z": 2}
MAX_MOVE_M = 5.0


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

    `floor_index` is the bundle's floors.json (plan B3): a floor index per element, by discipline. `ids` (element
    indices of the side's discipline) select those elements, e.g. one element to move; with classes or floors the
    mask is their intersection.
    """
    import numpy as np

    elements = manifest["elements"][side["discipline"]]
    mask = None
    if side.get("ids") is not None:
        ids = side["ids"]
        if not ids:
            raise QueryError("Pick at least one element.")
        if any(not 0 <= element < len(elements) for element in ids):
            raise QueryError(f"{side['discipline']} elements are numbered 0 to {len(elements) - 1}.")
        mask = np.zeros(len(elements), dtype=bool)
        mask[np.asarray(ids, dtype=np.int64)] = True
    if side.get("classes"):
        known = {element["class"] for element in elements}
        unknown = sorted(set(side["classes"]) - known)
        if unknown:
            raise QueryError(f"{side['discipline']} has no elements of class {', '.join(unknown)}.")
        by_class = np.array([element["class"] in side["classes"] for element in elements], dtype=bool)
        mask = by_class if mask is None else mask & by_class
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


def moves_stored_a(manifest, a, b, side):
    """Whether moving the request's side 'a' or 'b' moves the stored cell's A side."""
    _, swapped = stored_cell(manifest, a["discipline"], b["discipline"])
    return (side == "a") != swapped


def stored_offset(manifest, a, b, move):
    """The worker's offset (a move of the stored A side) for a move {side, vector} in request order."""
    vector = [float(v) for v in move["vector"]]
    if len(vector) != 3 or any(abs(v) > MAX_MOVE_M for v in vector):
        raise QueryError(f"A move is a vector [dx, dy, dz] in metres, each within ±{MAX_MOVE_M:g} m.")
    return vector if moves_stored_a(manifest, a, b, move["side"]) else [-v for v in vector]


def sweep_offsets(manifest, a, b, moved, axis, start, stop, steps):
    """(displacements of the moved side along the axis, the worker's offsets) for a sweep in request order."""
    import numpy as np

    if axis not in AXES:
        raise QueryError("The axis is x, y or z.")
    if max(abs(start), abs(stop)) > MAX_MOVE_M or start > stop:
        raise QueryError(f"A sweep runs from a lower to a higher move, each within ±{MAX_MOVE_M:g} m.")
    sign = 1.0 if moves_stored_a(manifest, a, b, moved) else -1.0
    # Rounded to the nanometre, so the middle of a symmetric range is exactly 0 (the recorded join).
    displacements = [round(value, 9) + 0.0 for value in np.linspace(start, stop, steps).tolist()]
    offsets = []
    for value in displacements:
        offset = [0.0, 0.0, 0.0]
        offset[AXES[axis]] = sign * value
        offsets.append(offset)
    return displacements, offsets


def mask_text(mask):
    """A boolean mask in the worker's encoding: base64 of the bits, object o in bit o % 8 of byte o // 8.
    None when the mask selects every object, so the worker runs its plain program."""
    import numpy as np

    if mask is None or bool(np.all(mask)):
        return None
    return base64.b64encode(np.packbits(np.asarray(mask, dtype=bool), bitorder="little").tobytes()).decode("ascii")


def worker_masks(mask_a, mask_b):
    """Protocol-4 query fields for masks over the stored cell's A and B objects; empty for no restriction."""
    options = {}
    for name, mask in (("maskA", mask_a), ("maskB", mask_b)):
        text = mask_text(mask)
        if text is not None:
            options[name] = text
    return options


def stored_masks(manifest, a, b, floor_index=None):
    """The request sides' masks in the stored cell's order: (mask over cell A, mask over cell B)."""
    _, swapped = stored_cell(manifest, a["discipline"], b["discipline"])
    masks = side_mask(manifest, a, floor_index), side_mask(manifest, b, floor_index)
    return masks[::-1] if swapped else masks


def inside(pairs, mask_a, mask_b):
    """The (n, 2) pairs whose A object is in mask_a and B object in mask_b (None selects every object)."""
    return pairs[inside_rows(pairs, mask_a, mask_b)]


def stored_containment(direction, swapped):
    """The worker's containment direction on the stored cell for a request's ("bInA": b's elements inside a's)."""
    if direction not in CONTAINMENT:
        raise QueryError("The containment direction is bInA (b inside a) or aInB (a inside b).")
    return direction if not swapped else {"bInA": "aInB", "aInB": "bInA"}[direction]


def swap_flags(flags):
    """Pair flags read in the other order: A's bits become B's (1 and 2, 4 and 8 trade places)."""
    return ((flags & (FROM_A | INSIDE_A)) << 1) | ((flags & (FROM_B | INSIDE_B)) >> 1)


def answer(manifest, a, b, pairs, flags=None, floor_index=None, masked_by=BACKEND, active_edges=None, move=None,
           predicate="overlap", containment=None, ambiguous=None, containers_skipped=None, directions_known=None):
    """Pairs in request order with their flags, the counts and the selection.

    `a` and `b` are sides ({discipline, classes?, floors?}) in request order; `pairs` is the stored cell's
    (n, 2) array; `flags` holds one byte per stored pair (bit 1 = found from the stored A's edges, 2 = from the
    stored B's edges, 4 = A inside B, 8 = B inside A), or None. `directions_known` says whether bits 1 and 2 were
    measured (default: `flags` given, for overlap). `masked_by` says who applied the masks: the worker (live; the
    pairs are already inside them) or the backend (replay). `active_edges` is the worker's [A, B] count of edges
    that traced a ray, in stored order, or None. `move` ({side, vector}, request order) only changes the query
    text: the pairs come from the moved query.

    Containment and intersection (`predicate`; `containment` is the request's direction, "bInA" or "aInB"):
    `ambiguous` holds the stored (n, 3) [a, b, flag] pairs whose sample points disagreed, and `containers_skipped`
    the stored [A, B] count of selected containers that are not closed (None for a side that contains nothing).
    """
    import numpy as np

    cell, swapped = stored_cell(manifest, a["discipline"], b["discipline"])
    mask_a, mask_b = side_mask(manifest, a, floor_index), side_mask(manifest, b, floor_index)
    pairs = np.asarray(pairs, dtype=np.int64).reshape(-1, 2)
    containing = predicate != "overlap"
    if directions_known is None:
        directions_known = flags is not None and not containing
    if active_edges is not None and swapped:
        active_edges = active_edges[::-1]
    if containers_skipped is not None and swapped:
        containers_skipped = containers_skipped[::-1]
    if ambiguous is not None:
        ambiguous = np.asarray(ambiguous, dtype=np.int64).reshape(-1, 3)
    if swapped:
        pairs = pairs[:, ::-1]
        if flags is not None:
            flags = swap_flags(np.asarray(flags, dtype=np.uint8))
        if ambiguous is not None:
            ambiguous = np.column_stack([ambiguous[:, 1], ambiguous[:, 0], swap_flags(ambiguous[:, 2])])
    keep = np.ones(len(pairs), dtype=bool)
    if mask_a is not None:
        keep &= mask_a[pairs[:, 0]]
    if mask_b is not None:
        keep &= mask_b[pairs[:, 1]]
    pairs = pairs[keep]
    if flags is not None:
        flags = np.asarray(flags, dtype=np.uint8)[keep]
    counts = {"fromAOnly": None, "fromBOnly": None, "both": None}
    if directions_known:
        found = flags & (FROM_A | FROM_B)
        counts = {"fromAOnly": int((found == FROM_A).sum()), "fromBOnly": int((found == FROM_B).sum()),
                  "both": int((found == FROM_A | FROM_B).sum())}
    ambiguous_rows = None
    if ambiguous is not None:
        ambiguous = ambiguous[inside_rows(ambiguous, mask_a, mask_b)]
        ambiguous_rows = ambiguous.tolist()
    counts.update({"insideAInB": int((flags & INSIDE_A != 0).sum()) if containing and flags is not None else None,
                   "insideBInA": int((flags & INSIDE_B != 0).sum()) if containing and flags is not None else None,
                   "ambiguous": len(ambiguous_rows) if containing and ambiguous_rows is not None else None})
    selection = {name: {"elements": int(len(manifest["elements"][side["discipline"]]) if mask is None else mask.sum()),
                        "of": len(manifest["elements"][side["discipline"]]),
                        "edges": None if active_edges is None else int(active_edges[index])}
                 for index, (name, side, mask) in enumerate((("a", a, mask_a), ("b", b, mask_b)))}
    skipped = None
    if containing and containers_skipped is not None:
        skipped = {"a": containers_skipped[0], "b": containers_skipped[1]}
    rows = [[int(x), int(y), int(f)] for (x, y), f in
            zip(pairs.tolist(), flags.tolist() if flags is not None else [0] * len(pairs))]
    return {"cell": cell, "swapped": swapped, "pairs": rows, "counts": {"total": len(rows), **counts},
            "ambiguous": ambiguous_rows, "selection": {**selection, "containersSkipped": skipped},
            "query": text(a, b, cell, swapped, masked_by, move, predicate, containment)}


def inside_rows(rows, mask_a, mask_b):
    """Boolean selection of the rows (first two columns: an A and a B id) inside both masks."""
    import numpy as np

    keep = np.ones(len(rows), dtype=bool)
    if mask_a is not None:
        keep &= mask_a[rows[:, 0]]
    if mask_b is not None:
        keep &= mask_b[rows[:, 1]]
    return keep


def _filters(alias, side):
    clauses = []
    if side.get("ids"):
        clauses.append(f"{alias}.id IN ({', '.join(str(i) for i in side['ids'])})")
    if side.get("classes"):
        clauses.append(f"{alias}.class IN ({', '.join(repr(c) for c in side['classes'])})")
    if side.get("floors"):
        clauses.append(f"{alias}.floor IN ({', '.join(str(f) for f in side['floors'])})")
    return clauses


def _translated(alias, move):
    if move is None or move["side"] != alias:
        return f"{alias}.geom"
    return f"TRANSLATE({alias}.geom, {', '.join(f'{float(v):g}' for v in move['vector'])})"


def _on(a_geom, b_geom, predicate, containment):
    """The join condition with the paper's predicate names. CONTAINS(x, y): y lies inside x without their surfaces
    crossing."""
    if predicate == "containment":
        return f"CONTAINS({a_geom}, {b_geom})" if containment == "bInA" else f"CONTAINS({b_geom}, {a_geom})"
    return f"{'INTERSECTS' if predicate == 'intersection' else 'OVERLAPS'}({a_geom}, {b_geom})"


def text(a, b, cell, swapped, masked_by=BACKEND, move=None, predicate="overlap", containment=None):
    """The query as SQL, with the paper's predicate name, and its plan. `masked_by`: WORKER, BACKEND, or None when
    the masks restrict nothing. `move` ({side, vector}, request order) adds TRANSLATE and the moved rays.
    `containment` is the request's direction for the containment predicate ("bInA": b inside a)."""
    where = _filters("a", a) + _filters("b", b)
    sql = (f"SELECT a.id, b.id\nFROM {a['discipline']} a JOIN {b['discipline']} b "
           f"ON {_on(_translated('a', move), _translated('b', move), predicate, containment)}"
           + (f"\nWHERE {' AND '.join(where)}" if where else ""))
    order = " (answered in the other order)" if swapped else ""
    moved = (f", {move['side'].upper()} moved by ray offsets (nothing rebuilt)" if move else "")
    scope = " with query-time masks" if where and masked_by == WORKER else "" if move else ", whole"
    plan = [f"Pierce: overlap join of the stored cell {cell['a']} × {cell['b']}{scope}{moved}{order}"]
    if predicate != "overlap":
        if predicate == "containment":
            containee, container = (b, a) if containment == "bInA" else (a, b)
            tested = (f"{containee['discipline']} elements inside closed {container['discipline']} elements")
        else:
            tested = "the elements of each side inside closed elements of the other"
        plan.append(f"Pierce: in the same query, before its hash table is freed, a point-in-solid test of {tested} "
                    "(three sample points each, signed crossings), dropping pairs whose surfaces cross"
                    + ("; the overlap pairs stay in the result" if predicate == "intersection" else ""))
    if where and masked_by == BACKEND:
        plan.append("backend: keep the recorded pairs inside the masks")
    return {"sql": sql, "plan": plan}
