"""Rule cards of the demo's "Ask the building" tab, as plans of Pierce joins and backend set operations.

Each rule resolves to steps. A "pierce" step is a surface-crossing join between two datasets, with query-time
masks on either side; a "backend" step combines pair sets (group, filter, difference). Nothing here measures or
judges fire safety: the rules report geometry next to values recorded in the source models.

This module is pure: it takes the join results as (A id, B id) arrays. `recorded_joins` serves them from the
verified pair files of a bundle (the replay path); the live path runs the same joins through the worker.
`join_masks` gives each join's masks: live, the worker applies them at query time (maskA/maskB); replay keeps
the recorded pairs inside them. r1 and r3 apply them as well, which changes nothing on a masked live result.

R1  services that pass through elements with a recorded fire rating, where no opening is modelled
    1 pierce   overlap(skins, services)          masks: skins with rating >= R (group, floors); ventilation
                                                 without its fire dampers
    2 backend  keep (service, host) pairs that cross both skins of the host
    3 pierce   overlap(openings, services)       masks: openings whose host is rated >= R
    4 backend  drop (service, host) where the service also crosses an opening of that host
R3  modelled openings in rated structure, used or unused
    1 pierce   overlap(openings, services)       masks: openings whose host is rated >= R (floors)
    2 backend  an opening with no crossing is unused
R2  services that lie inside an element with a recorded fire rating (plan A5)
    1 pierce   containment(structure ⊇ services)     masks: structure elements rated >= R (group, floors)
    2 pierce   containment(architecture ⊇ services)  masks: architecture elements rated >= R (group, floors)
    Only closed, consistently wound hosts can contain; the others are skipped and counted.
"""
import json
from pathlib import Path

SERVICES = ("ventilation", "plumbing", "electrical")
HOSTS = ("structure", "architecture")  # the disciplines with recorded fire ratings
FIRE_DIR = "fire"

R1_SQL = """SELECT s.id AS service, k.host, k.rating
FROM services s JOIN skins k ON OVERLAPS(s.geom, k.geom)            -- Pierce
WHERE k.rating >= :min_rating
  AND s.id NOT IN (SELECT id FROM fire_dampers)                     -- mask
GROUP BY s.id, k.host HAVING COUNT(DISTINCT k.side) = 2             -- backend
   AND NOT EXISTS (SELECT 1 FROM openings o                         -- backend
                   WHERE o.host = k.host
                     AND OVERLAPS(s.geom, o.geom))                  -- Pierce"""

R2_SQL = """SELECT s.id AS service, h.id AS host, h.rating
FROM services s JOIN rated_elements h ON CONTAINS(h.geom, s.geom)    -- Pierce
WHERE h.rating >= :min_rating"""

R3_SQL = """SELECT o.id, o.host, COUNT(s.id) AS services
FROM openings o LEFT JOIN services s ON OVERLAPS(o.geom, s.geom)    -- Pierce
WHERE o.host_rating >= :min_rating
GROUP BY o.id, o.host                                               -- backend"""


def load_fire(bundle_directory):
    directory = Path(bundle_directory) / FIRE_DIR
    return json.loads((directory / "manifest.json").read_text(encoding="utf-8"))


def recorded_joins(bundle_directory):
    """{(dataset, service): array of (dataset id, service id)} from the verified pair files."""
    import numpy as np

    directory = Path(bundle_directory) / FIRE_DIR
    return {(cell["a"], cell["b"]): np.fromfile(directory / cell["file"], dtype="<u4").reshape(-1, 2).astype(np.int64)
            for cell in load_fire(bundle_directory)["cells"]}


def _step(label, kind, pairs, **extra):
    return {"label": label, "kind": kind, "pairs": int(pairs), **extra}


# (service, service id, host discipline, host id) packed into one int64, so the set operations run in NumPy:
# bits 0-23 host id, 24-27 host discipline, 28-53 service id, 54-57 service. Codes follow the names' sort order,
# so sorted keys are sorted (service, id, host discipline, id) tuples.
_HOST_BITS, _CODE_BITS, _SERVICE_ID_BITS = 24, 4, 26
_arrays = {}


def _host_keys(codes, ids):
    import numpy as np

    if len(ids) and int(np.max(ids)) >= 1 << _HOST_BITS:
        raise ValueError("A host id does not fit the packed key.")
    return (np.asarray(codes, dtype=np.int64) << _HOST_BITS) | np.asarray(ids, dtype=np.int64)


def _pair_keys(service_code, service_ids, host_keys):
    import numpy as np

    if len(service_ids) and int(np.max(service_ids)) >= 1 << _SERVICE_ID_BITS:
        raise ValueError("A service id does not fit the packed key.")
    return ((np.int64(service_code) << (_HOST_BITS + _CODE_BITS + _SERVICE_ID_BITS))
            | (service_ids.astype(np.int64) << (_HOST_BITS + _CODE_BITS)) | host_keys)


def fire_arrays(fire):
    """Per-object arrays of the fire datasets. Built once per parsed manifest (demo_api caches the parsed file)."""
    import numpy as np

    cached = _arrays.get(id(fire))
    if cached is not None and cached[0] is fire:
        return cached[1]
    skins = fire["datasets"]["skins"]["elements"]
    openings = fire["datasets"]["openings"]["elements"]
    hosts = sorted({s["host"]["discipline"] for s in skins} | {o["host"]["discipline"] for o in openings if o["host"]})
    code = {name: index for index, name in enumerate(hosts)}
    sides = sorted({s["side"] for s in skins})
    skin_host = _host_keys([code[s["host"]["discipline"]] for s in skins], [s["host"]["id"] for s in skins])
    hosted = [o["host"] is not None for o in openings]
    arrays = {
        "hosts": hosts,
        "skinRating": np.array([s["rating"] for s in skins], dtype=float),
        "skinGroup": np.array([s["group"] for s in skins], dtype=str),
        "skinSide": np.array([sides.index(s["side"]) for s in skins], dtype=np.int64),
        "skinHost": skin_host,
        "openingRating": np.array([o["hostRating"] if h else -np.inf for o, h in zip(openings, hosted)], dtype=float),
        "openingHost": _host_keys([code[o["host"]["discipline"]] if h else 0 for o, h in zip(openings, hosted)],
                                  [o["host"]["id"] if h else 0 for o, h in zip(openings, hosted)]),
        # A host's rating and group, from its skins (the last skin wins, as both carry the host's values).
        "hostRating": {int(key): (s["rating"], s["group"]) for key, s in zip(skin_host, skins)},
    }
    if len(_arrays) > 4:
        _arrays.clear()
    _arrays[id(fire)] = (fire, arrays)
    return arrays


def fire_damper_ids(fire):
    return set(fire["fireDampers"])


def on_floors(floor_index, dataset, floors, count):
    """Mask of a fire dataset's objects on the given floors (all of them when floors is None)."""
    import numpy as np

    if floors is None:
        return np.ones(count, dtype=bool)
    return np.isin(np.asarray(floor_index["datasets"][dataset]), sorted(floors))


def skin_mask(fire, *, min_rating, groups=None, floors=None, floor_index=None):
    """Skins of plates rated >= min_rating, in the groups and on the floors (all when None)."""
    import numpy as np

    arrays = fire_arrays(fire)
    ok = arrays["skinRating"] >= min_rating
    if groups is not None:
        ok &= np.isin(arrays["skinGroup"], sorted(groups))
    return ok & on_floors(floor_index, "skins", floors, len(ok))


def opening_mask(fire, *, min_rating, floors=None, floor_index=None):
    """Openings whose host is rated >= min_rating, on the floors (all when None)."""
    ok = fire_arrays(fire)["openingRating"] >= min_rating  # openings without a host rate -inf
    return ok & on_floors(floor_index, "openings", floors, len(ok))


def service_mask(fire, service, count, exclude_dampers=True):
    """The service's elements a rule joins: every one (None), except ventilation without its fire dampers."""
    import numpy as np

    if service != "ventilation" or not exclude_dampers or not fire["fireDampers"]:
        return None
    mask = np.ones(count, dtype=bool)
    mask[sorted(fire_damper_ids(fire))] = False
    return mask


def join_masks(fire, rule, *, service_counts, min_rating=20, services=SERVICES, groups=None, floors=None,
               floor_index=None, exclude_dampers=True):
    """{(dataset, service): (mask over the dataset's objects, mask over the service's elements or None)} for every
    Pierce join of the rule. `service_counts` gives each service's element count (the bundle manifest)."""
    if rule == "through-rated-no-opening":
        skins = skin_mask(fire, min_rating=min_rating, groups=groups, floors=floors, floor_index=floor_index)
        openings = opening_mask(fire, min_rating=min_rating)
        masks = {}
        for service in services:
            own = service_mask(fire, service, service_counts[service], exclude_dampers)
            masks[("skins", service)] = (skins, own)
            masks[("openings", service)] = (openings, None)
        return masks
    openings = opening_mask(fire, min_rating=min_rating, floors=floors, floor_index=floor_index)
    return {("openings", service): (openings, None) for service in services}


def keep(pairs, masks):
    """The (A id, B id) pairs inside a join's masks."""
    mask_a, mask_b = masks
    inside = mask_a[pairs[:, 0]]
    if mask_b is not None:
        inside &= mask_b[pairs[:, 1]]
    return pairs[inside]


def r1(fire, joins, *, min_rating=20, services=SERVICES, groups=None, floors=None, floor_index=None,
       exclude_dampers=True):
    """Rows (service, host) for R1, the steps that produced them, and the query text.

    `floors` (a set of floor indices, with `floor_index` from floors.json) keeps the skins of hosts on those floors.
    """
    import numpy as np

    arrays = fire_arrays(fire)
    skin_ok = skin_mask(fire, min_rating=min_rating, groups=groups, floors=floors, floor_index=floor_index)
    opening_ok = opening_mask(fire, min_rating=min_rating)
    dampers = fire_damper_ids(fire) if exclude_dampers else set()
    names = sorted(services)  # service codes in name order: sorted keys are sorted tuples
    empty = np.zeros(0, dtype=np.int64)

    steps, crossed, total = [], [empty], 0
    for service in services:
        pairs = joins[("skins", service)]
        pairs = pairs[skin_ok[pairs[:, 0]]]
        if service == "ventilation" and dampers:
            pairs = pairs[~np.isin(pairs[:, 1], sorted(dampers))]
        total += len(pairs)
        keys = _pair_keys(names.index(service), pairs[:, 1], arrays["skinHost"][pairs[:, 0]])
        crossed.append((keys << 2) | arrays["skinSide"][pairs[:, 0]])  # a plate has two sides
    # fireDampersExcluded counts elements: the dampers are masked out of the ventilation side before the join.
    left_out = {"fireDampersExcluded": len(dampers)} if "ventilation" in services and dampers else {}
    steps.append(_step("overlap(services, skins of rated plates)", "pierce", total,
                       masks={"skins": int(skin_ok.sum())}, **left_out))
    # (service, host) pairs that cross both sides: two distinct sides per pair key.
    keys, sides = np.unique(np.unique(np.concatenate(crossed)) >> 2, return_counts=True)
    through = keys[sides == 2]
    steps.append(_step("keep services that cross both skins of a plate", "backend", len(through)))

    in_opening, total = [empty], 0
    for service in services:
        pairs = joins[("openings", service)]
        pairs = pairs[opening_ok[pairs[:, 0]]]
        total += len(pairs)
        in_opening.append(_pair_keys(names.index(service), pairs[:, 1], arrays["openingHost"][pairs[:, 0]]))
    in_opening = np.unique(np.concatenate(in_opening))
    steps.append(_step("overlap(services, openings of rated hosts)", "pierce", total,
                       masks={"openings": int(opening_ok.sum())}))
    rows = np.setdiff1d(through, in_opening, assume_unique=True)  # sorted
    steps.append(_step("drop services that also cross an opening of the same host", "backend", len(rows),
                       dropped=len(through) - len(rows)))

    host_bits, id_bits = _HOST_BITS + _CODE_BITS, _HOST_BITS + _CODE_BITS + _SERVICE_ID_BITS
    hosts, rating = arrays["hosts"], arrays["hostRating"]
    listed = []
    for key in rows.tolist():
        host = key & ((1 << host_bits) - 1)
        listed.append({"service": {"discipline": names[key >> id_bits], "id": (key >> host_bits) & ((1 << _SERVICE_ID_BITS) - 1)},
                       "host": {"discipline": hosts[host >> _HOST_BITS], "id": host & ((1 << _HOST_BITS) - 1)},
                       "rating": rating[host][0], "group": rating[host][1]})
    return {"rows": listed, "steps": steps, "query": {"sql": R1_SQL}}


def r3(fire, joins, *, min_rating=20, services=SERVICES, floors=None, floor_index=None):
    """Every opening of a rated structural element, with the services that cross its surface."""
    import numpy as np

    openings = fire["datasets"]["openings"]["elements"]
    ok = opening_mask(fire, min_rating=min_rating, floors=floors, floor_index=floor_index)
    found = [joins[("openings", service)] for service in services]
    found = [pairs[ok[pairs[:, 0]]] for pairs in found]
    total = sum(len(pairs) for pairs in found)
    # Group the crossings by opening, keeping the services' order and each join's pair order.
    opening_ids = np.concatenate([pairs[:, 0] for pairs in found] + [np.zeros(0, dtype=np.int64)])
    service_of = np.concatenate([np.full(len(pairs), index) for index, pairs in enumerate(found)] + [np.zeros(0, dtype=int)])
    service_ids = np.concatenate([pairs[:, 1] for pairs in found] + [np.zeros(0, dtype=np.int64)])
    order = np.argsort(opening_ids, kind="stable")
    grouped, starts = np.unique(opening_ids[order], return_index=True)
    ends = np.append(starts[1:], len(order))
    users = {}
    for opening_id, start, end in zip(grouped.tolist(), starts.tolist(), ends.tolist()):
        picked = order[start:end]
        users[opening_id] = [{"discipline": services[s], "id": i}
                             for s, i in zip(service_of[picked].tolist(), service_ids[picked].tolist())]
    rows = [{"opening": o["id"], "host": o["host"], "hostRating": o["hostRating"], "hostClass": o["hostClass"],
             "services": users.get(o["id"], []), "used": o["id"] in users}
            for o in openings if ok[o["id"]]]
    used = sum(row["used"] for row in rows)
    steps = [_step("overlap(openings of rated hosts, services)", "pierce", total, masks={"openings": int(ok.sum())}),
             _step("group by opening; no crossing = unused", "backend", len(rows) - used, used=used)]
    return {"rows": rows, "steps": steps, "query": {"sql": R3_SQL}}


def host_mask(manifest, fire, discipline, *, min_rating, groups=None, floors=None, floor_index=None):
    """Elements of a host discipline with a recorded rating >= min_rating, in the groups and on the floors."""
    import numpy as np

    from .ifc_fire_check import group

    elements = manifest["elements"][discipline]
    mask = np.zeros(len(elements), dtype=bool)
    for key, rating in fire["ratings"].get(discipline, {}).items():
        if rating >= min_rating and (groups is None or group(elements[int(key)]) in groups):
            mask[int(key)] = True
    if floors is not None:
        mask &= np.isin(np.asarray(floor_index["elements"][discipline]), sorted(floors))
    return mask


def host_arrays(manifest, fire, discipline):
    """A host discipline's recorded rating (None when unrated) and group per element. Built once per parsed manifest
    and fire manifest (demo_api caches both)."""
    from .ifc_fire_check import group

    key = ("hosts", id(manifest), id(fire), discipline)
    cached = _arrays.get(key)
    if cached is not None and cached[0] is manifest and cached[1] is fire:
        return cached[2]
    elements, ratings = manifest["elements"][discipline], fire["ratings"].get(discipline, {})
    arrays = {"rating": [ratings.get(str(index)) for index in range(len(elements))],
              "group": [group(element) for element in elements]}
    if len(_arrays) > 16:
        _arrays.clear()
    _arrays[key] = (manifest, fire, arrays)
    return arrays


def prepare(manifest, fire):
    """Build every per-dataset index the rules use, before a request times its set operations: like the prepared
    datasets themselves, they are built once per bundle."""
    # isin's integer path imports numpy.ma on first use (about 20 ms, once per process): not a request's work.
    import numpy.ma  # noqa: F401

    fire_arrays(fire)
    for host in HOSTS:
        if host in manifest["elements"]:
            host_arrays(manifest, fire, host)


def r2_masks(manifest, fire, *, min_rating=20, services=SERVICES, groups=None, floors=None, floor_index=None):
    """{(host discipline, service): (mask over the hosts, None)} for R2's containment joins."""
    return {(host, service): (host_mask(manifest, fire, host, min_rating=min_rating, groups=groups, floors=floors,
                                        floor_index=floor_index), None)
            for host in HOSTS for service in services}


def r2(manifest, fire, joins, masks, skipped, *, services=SERVICES, ambiguous=None):
    """Rows (service, host) for R2, its steps and query text.

    `joins[(host, service)]` holds the containment join's inside pairs (host id, service id); `masks` is r2_masks;
    `skipped[host]` counts the selected hosts that are open and so contain nothing (the worker's containersSkipped);
    `ambiguous[(host, service)]` holds the pairs whose sample points disagreed (neither inside nor outside).
    A host discipline with no cell in the bundle gets no step."""
    import numpy as np

    ambiguous = ambiguous or {}
    hosts, names = sorted(HOSTS), sorted(services)  # codes in name order: sorting codes sorts the names
    looked_up = {host: host_arrays(manifest, fire, host) for host in HOSTS}

    def listed(parts):
        """Rows from (host, service, pairs) parts, sorted by (host, host id, service, service id)."""
        if not parts:
            return []
        column = lambda values: np.concatenate(values + [np.zeros(0, dtype=np.int64)])
        host_code = column([np.full(len(p), hosts.index(h)) for h, _, p in parts])
        host_id = column([p[:, 0] for _, _, p in parts])
        service_code = column([np.full(len(p), names.index(s)) for _, s, p in parts])
        service_id = column([p[:, 1] for _, _, p in parts])
        order = np.lexsort((service_id, service_code, host_id, host_code))
        return [{"service": {"discipline": names[s], "id": i}, "host": {"discipline": hosts[h], "id": e},
                 "rating": looked_up[hosts[h]]["rating"][e], "group": looked_up[hosts[h]]["group"][e]}
                for h, e, s, i in zip(host_code[order].tolist(), host_id[order].tolist(),
                                      service_code[order].tolist(), service_id[order].tolist())]

    inside, doubtful_parts, steps = [], [], []
    for host in HOSTS:
        used = [service for service in services if (host, service) in joins]
        if not used:
            continue
        total, doubtful = 0, 0
        for service in used:
            pairs = keep(joins[(host, service)], masks[(host, service)])
            total += len(pairs)
            inside.append((host, service, pairs))
            if (host, service) in ambiguous:
                pairs = keep(ambiguous[(host, service)], masks[(host, service)])
                doubtful += len(pairs)
                doubtful_parts.append((host, service, pairs))
        steps.append(_step(f"containment({host} elements with a recorded rating, services)", "pierce", total,
                           host=host, masks={host: int(masks[(host, used[0])][0].sum())},
                           hostsNotClosed=skipped.get(host, 0), ambiguous=doubtful))
    rows, unsure = listed(inside), listed(doubtful_parts)
    return {"rows": rows, "ambiguous": unsure, "steps": steps, "query": {"sql": R2_SQL},
            "skipped": {"hostsNotClosed": sum(skipped.get(host, 0) for host in HOSTS),
                        "byDiscipline": {host: skipped.get(host, 0) for host in HOSTS}}}


def verifier_r2(check, masks, *, services=SERVICES):
    """The independent containment check's (service, host) set for R2 (containment-check.json, plan B4), and the
    selected hosts it found open, with its reasons. Pierce skips the same hosts: both use the same closedness rule."""
    expected, open_hosts = set(), []
    for cell in check["cells"]:
        if cell["a"] in HOSTS and cell["b"] in services:
            mask = masks[(cell["a"], cell["b"])][0]
            expected |= {(cell["b"], s, cell["a"], h) for h, s in cell["inside"] if mask[h]}
    for host in HOSTS:
        if services:
            mask = masks[(host, services[0])][0]
            open_hosts += [{"discipline": host, **entry} for entry in check["hosts"][host]["openHosts"]
                           if mask[entry["id"]]]
    return expected, open_hosts


def verifier_r1(check, *, min_rating=20, services=SERVICES, groups=None, floors=None, floor_index=None):
    """The CPU check's (service, host) set for R1: passes through, no opening, not a fire damper."""
    def on_floor(row):
        return floors is None or floor_index["elements"][row["host"]][row["hostId"]] in floors

    return {(r["service"], r["serviceId"], r["host"], r["hostId"]) for r in check["rows"]
            if r["kind"] == "passes through" and not r.get("opening") and not r.get("fireDamper")
            and r["rating"] >= min_rating and r["service"] in services and (groups is None or r["group"] in groups)
            and on_floor(r)}


def compare(rows, expected, kind="passages"):
    found = {(r["service"]["discipline"], r["service"]["id"], r["host"]["discipline"], r["host"]["id"]) for r in rows}
    return {"kind": kind, "matched": len(found & expected), "onlyPierce": sorted(found - expected),
            "onlyVerifier": sorted(expected - found)}


# Why the two can differ: the CPU check counts an opening as used when one of a service's triangle edges enters
# the opening's volume (or the service passes through it cleanly); Pierce's overlap counts any crossing of the two
# surfaces. On the demo bundle all differences are contacts: a service's surface meets the opening's surface and
# none of its edges enters the opening (junction boxes seated in wall recesses, ducts touching an opening's side).
OPENINGS_NOTE = ("Used by Pierce only: a service's surface meets the opening's surface, but none of its edges enters "
                 "the opening, which the CPU check requires.")


def verifier_r3(check, openings, rows, *, services=SERVICES):
    """R3's used/unused status of each listed opening against the CPU check (fire-check.json).

    The CPU check records the opening a passage uses (`rows[].opening`) and the clean passages through openings
    (`clean`), by the opening's GlobalId.
    """
    entered = ({r["opening"] for r in check["rows"] if r.get("opening") and r["service"] in services}
               | {r["opening"] for r in check.get("clean", []) if r["service"] in services})
    pierce = {r["opening"] for r in rows if r["used"]}
    cpu = {r["opening"] for r in rows if openings[r["opening"]].get("globalId") in entered}
    return {"kind": "openings", "matched": len(rows) - len(pierce ^ cpu), "of": len(rows),
            "onlyPierce": sorted(pierce - cpu), "onlyVerifier": sorted(cpu - pierce), "note": OPENINGS_NOTE}
