"""Tell pairs whose surfaces cross from pairs whose surfaces only touch (plan B5, E2).

Face and TOUCH test triangles with CGAL's exact predicates and count any contact, including surfaces that only
touch: coplanar faces, an edge lying on a face, a vertex on a face. Pierce traces every edge of one element
against the other's triangles and reports a pair when an edge crosses a triangle. So a pair that a baseline
reports and Pierce does not is either
- "touch": no edge of either element crosses the other's surface; they meet only along a boundary, or
- "crossing": some edge passes strictly through the inside of a triangle of the other element, which Pierce
  should have found (a miss, never expected).

An edge (p0, p1) crosses a triangle (v0, v1, v2) strictly when p0 and p1 lie strictly on opposite sides of its
plane and the line p0 p1 passes strictly inside its three edges. Every sign comes from orient3d on the float32
coordinates the systems read; values too close to zero for float64 are recomputed exactly in integers.
"""
# Relative error bound of a float64 orient3d on exactly representable inputs (Shewchuk's A bound is ~7.8e-16);
# kept generous, because the exact fallback only costs time.
FILTER = 1e-12


def _orient(a, b, c, d):
    """orient3d(a, b, c, d) per row, and its permanent (for the error bound)."""
    import numpy as np

    u, v, w = a - d, b - d, c - d
    cross = np.cross(v, w)
    det = np.einsum("ij,ij->i", u, cross)
    permanent = np.einsum("ij,ij->i", np.abs(u),
                          np.abs(v[:, [1, 2, 0]] * w[:, [2, 0, 1]]) + np.abs(v[:, [2, 0, 1]] * w[:, [1, 2, 0]]))
    return det, permanent


def _exact_sign(a, b, c, d):
    """Exact sign of orient3d: every float is a/2^k, so scaled to one power of two they are plain integers."""
    ratios = [float(x).as_integer_ratio() for point in (a, b, c, d) for x in point]
    scale = max(denominator for _, denominator in ratios)
    a, b, c, d = ([n * (scale // m) for n, m in ratios[i:i + 3]] for i in range(0, 12, 3))
    u = [a[i] - d[i] for i in range(3)]
    v = [b[i] - d[i] for i in range(3)]
    w = [c[i] - d[i] for i in range(3)]
    det = (u[0] * (v[1] * w[2] - v[2] * w[1]) - u[1] * (v[0] * w[2] - v[2] * w[0])
           + u[2] * (v[0] * w[1] - v[1] * w[0]))
    return (det > 0) - (det < 0)


def orient_sign(a, b, c, d):
    """Exact sign of orient3d per row (-1, 0, 1)."""
    import numpy as np

    det, permanent = _orient(a, b, c, d)
    sign = np.sign(det).astype(np.int8)
    unsure = np.flatnonzero(np.abs(det) <= FILTER * permanent)
    for row in unsure:
        sign[row] = _exact_sign(a[row], b[row], c[row], d[row])
    return sign


def unique_edges(positions, triangles):
    import numpy as np

    edges = np.sort(triangles[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2), axis=1)
    edges = np.unique(edges, axis=0)
    return positions[edges[:, 0]], positions[edges[:, 1]]


def crossings(p0, p1, positions, triangles, *, block=4096):
    """Number of (edge, triangle) pairs where the edge crosses the triangle strictly."""
    import numpy as np

    v0, v1, v2 = (positions[triangles[:, k]] for k in range(3))
    tri_lo = np.minimum(np.minimum(v0, v1), v2)
    tri_hi = np.maximum(np.maximum(v0, v1), v2)
    edge_lo, edge_hi = np.minimum(p0, p1), np.maximum(p0, p1)
    found = 0
    for start in range(0, len(p0), block):
        lo, hi = edge_lo[start:start + block], edge_hi[start:start + block]
        overlap = np.all((lo[:, None, :] <= tri_hi[None]) & (hi[:, None, :] >= tri_lo[None]), axis=2)
        e, t = np.nonzero(overlap)
        if not len(e):
            continue
        e += start
        a, b, c, q0, q1 = v0[t], v1[t], v2[t], p0[e], p1[e]
        straddle = orient_sign(a, b, c, q0) * orient_sign(a, b, c, q1) < 0
        if not straddle.any():
            continue
        a, b, c, q0, q1 = a[straddle], b[straddle], c[straddle], q0[straddle], q1[straddle]
        s0, s1, s2 = orient_sign(q0, q1, a, b), orient_sign(q0, q1, b, c), orient_sign(q0, q1, c, a)
        found += int(np.count_nonzero((s0 == s1) & (s1 == s2) & (s0 != 0)))
    return found


def classify(mesh_a, mesh_b):
    """'crossing' when an edge of either mesh crosses the other's surface strictly, else 'touch'.

    Each mesh is (positions as float64 rows of float32 values, triangles as index rows)."""
    for edges_of, other in ((mesh_a, mesh_b), (mesh_b, mesh_a)):
        p0, p1 = unique_edges(*edges_of)
        if crossings(p0, p1, *other):
            return "crossing"
    return "touch"


def classify_pairs(bundle, a, b, pairs):
    """{'touch': [...], 'crossing': [...]} for (id in a, id in b) pairs of an ifc_fire_check.Bundle."""
    import numpy as np

    result = {"touch": [], "crossing": []}
    for x, y in sorted(pairs):
        meshes = []
        for discipline, element in ((a, x), (b, y)):
            positions, triangles = bundle.triangles(discipline, element)
            used, compact = np.unique(triangles.reshape(-1), return_inverse=True)
            meshes.append((positions[used], compact.reshape(-1, 3)))
        result[classify(*meshes)].append([int(x), int(y)])
    return result
