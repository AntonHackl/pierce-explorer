"""Rule cards of the demo's "Ask the building" tab, as plans of Pierce joins and backend set operations.

Each rule resolves to steps. A "pierce" step is a surface-crossing join between two datasets, with query-time
masks on either side; a "backend" step combines pair sets (group, filter, difference). Nothing here measures or
judges fire safety: the rules report geometry next to values recorded in the source models.

This module is pure: it takes the join results as (A id, B id) arrays. `recorded_joins` serves them from the
verified pair files of a bundle (the replay path); the live path runs the same joins through the worker.

R1  services that pass through elements with a recorded fire rating, where no opening is modelled
    1 pierce   overlap(services, skins)          masks: services; skins with rating >= R (and group)
    2 backend  keep (service, host) pairs that cross both skins of the host
    3 pierce   overlap(services, openings)       masks: services; openings whose host is rated >= R
    4 backend  drop (service, host) where the service also crosses an opening of that host
R3  modelled openings in rated structure, used or unused
    1 pierce   overlap(openings, services)       masks: openings whose host is rated >= R; services
    2 backend  an opening with no crossing is unused
"""
import collections
import json
from pathlib import Path

SERVICES = ("ventilation", "plumbing", "electrical")
FIRE_DIR = "fire"

R1_SQL = """SELECT s.id AS service, k.host, k.rating
FROM services s JOIN skins k ON OVERLAPS(s.geom, k.geom)            -- Pierce
WHERE k.rating >= :min_rating
GROUP BY s.id, k.host HAVING COUNT(DISTINCT k.side) = 2             -- backend
   AND NOT EXISTS (SELECT 1 FROM openings o                         -- backend
                   WHERE o.host = k.host
                     AND OVERLAPS(s.geom, o.geom))                  -- Pierce"""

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


def fire_damper_ids(fire):
    return set(fire["fireDampers"])


def on_floors(floor_index, dataset, floors, count):
    """Mask of a fire dataset's objects on the given floors (all of them when floors is None)."""
    import numpy as np

    if floors is None:
        return np.ones(count, dtype=bool)
    return np.isin(np.asarray(floor_index["datasets"][dataset]), sorted(floors))


def r1(fire, joins, *, min_rating=20, services=SERVICES, groups=None, floors=None, floor_index=None,
       exclude_dampers=True):
    """Rows (service, host) for R1, the steps that produced them, and the query text.

    `floors` (a set of floor indices, with `floor_index` from floors.json) keeps the skins of hosts on those floors.
    """
    import numpy as np

    skins = fire["datasets"]["skins"]["elements"]
    openings = fire["datasets"]["openings"]["elements"]
    skin_ok = np.array([s["rating"] >= min_rating and (groups is None or s["group"] in groups) for s in skins])
    skin_ok &= on_floors(floor_index, "skins", floors, len(skins))
    opening_ok = np.array([o["host"] is not None and o["hostRating"] >= min_rating for o in openings])
    dampers = fire_damper_ids(fire) if exclude_dampers else set()

    steps, crossed, excluded_dampers = [], collections.defaultdict(set), 0
    total = 0
    for service in services:
        pairs = joins[("skins", service)]
        pairs = pairs[skin_ok[pairs[:, 0]]]
        if service == "ventilation" and dampers:
            is_damper = np.isin(pairs[:, 1], list(dampers))
            excluded_dampers += int(is_damper.sum())
            pairs = pairs[~is_damper]
        total += len(pairs)
        for skin_id, service_id in pairs.tolist():
            skin = skins[skin_id]
            crossed[(service, service_id, skin["host"]["discipline"], skin["host"]["id"])].add(skin["side"])
    steps.append(_step("overlap(services, skins of rated plates)", "pierce", total,
                       masks={"skins": int(skin_ok.sum()), "fireDampersLeftOut": excluded_dampers}))
    through = {key for key, sides in crossed.items() if len(sides) == 2}
    steps.append(_step("keep services that cross both skins of a plate", "backend", len(through)))

    in_opening, total = set(), 0
    for service in services:
        pairs = joins[("openings", service)]
        pairs = pairs[opening_ok[pairs[:, 0]]]
        total += len(pairs)
        for opening_id, service_id in pairs.tolist():
            host = openings[opening_id]["host"]
            in_opening.add((service, service_id, host["discipline"], host["id"]))
    steps.append(_step("overlap(services, openings of rated hosts)", "pierce", total,
                       masks={"openings": int(opening_ok.sum())}))
    rows = sorted(through - in_opening)
    steps.append(_step("drop services that also cross an opening of the same host", "backend", len(rows),
                       dropped=len(through & in_opening)))
    rating = {(s["host"]["discipline"], s["host"]["id"]): (s["rating"], s["group"]) for s in skins}
    return {"rows": [{"service": {"discipline": s, "id": i}, "host": {"discipline": hd, "id": hi},
                      "rating": rating[(hd, hi)][0], "group": rating[(hd, hi)][1]} for s, i, hd, hi in rows],
            "steps": steps, "query": {"sql": R1_SQL}}


def r3(fire, joins, *, min_rating=20, services=SERVICES, floors=None, floor_index=None):
    """Every opening of a rated structural element, with the services that cross its surface."""
    import numpy as np

    openings = fire["datasets"]["openings"]["elements"]
    ok = np.array([o["host"] is not None and o["hostRating"] >= min_rating for o in openings])
    ok &= on_floors(floor_index, "openings", floors, len(openings))
    users, total = collections.defaultdict(list), 0
    for service in services:
        pairs = joins[("openings", service)]
        pairs = pairs[ok[pairs[:, 0]]]
        total += len(pairs)
        for opening_id, service_id in pairs.tolist():
            users[opening_id].append({"discipline": service, "id": service_id})
    rows = [{"opening": o["id"], "host": o["host"], "hostRating": o["hostRating"], "hostClass": o["hostClass"],
             "services": users.get(o["id"], []), "used": o["id"] in users}
            for o in openings if ok[o["id"]]]
    steps = [_step("overlap(openings of rated hosts, services)", "pierce", total, masks={"openings": int(ok.sum())}),
             _step("group by opening; no crossing = unused", "backend", sum(not r["used"] for r in rows),
                   used=sum(r["used"] for r in rows))]
    return {"rows": rows, "steps": steps, "query": {"sql": R3_SQL}}


def verifier_r1(check, *, min_rating=20, services=SERVICES, groups=None, floors=None, floor_index=None):
    """The CPU check's (service, host) set for R1: passes through, no opening, not a fire damper."""
    def on_floor(row):
        return floors is None or floor_index["elements"][row["host"]][row["hostId"]] in floors

    return {(r["service"], r["serviceId"], r["host"], r["hostId"]) for r in check["rows"]
            if r["kind"] == "passes through" and not r.get("opening") and not r.get("fireDamper")
            and r["rating"] >= min_rating and r["service"] in services and (groups is None or r["group"] in groups)
            and on_floor(r)}


def compare(rows, expected):
    found = {(r["service"]["discipline"], r["service"]["id"], r["host"]["discipline"], r["host"]["id"]) for r in rows}
    return {"kind": "passages", "matched": len(found & expected), "onlyPierce": sorted(found - expected),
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
