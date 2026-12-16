"""Record, on the GPU, the live answers the demo pages need in replay (demo_recordings, /pair-hits).

    python -m backend.demo_record [--only fire|move|element|passages]

Starts the backend in this process with PIERCE_DEMO_RECORD=1, warms the demo up and sends exactly the requests the
pages send:

- fire: the Fire check's three questions as the page opens them (every rated element, all services), so replay shows
  their query times.
- move: Move & recheck's pairs at every slider position of the three presets (41 sweep offsets and the five offsets
  where TOUCH and Face were timed), untimed like the page.
- element: the running example (ventilation duct 5466 against structure, moved along z): its sweep and its pairs at
  the 41 offsets.
- passages: the rays of every passage of the Fire check (R1 from 20 min, all services) through /passage-hits with
  record=true, for its "How is it found?" view.

Every answer is checked where a recording allows it (pairs at 0 m, the Fire check's joins against the recorded
joins). Runs the GPU: only when asked.
"""

import argparse
import os
import sys
import time

FIRE_RULES = ("through-rated-no-opening", "embedded-in-rated", "openings-use")
SERVICES = ["ventilation", "plumbing", "electrical"]
PRESETS = (("structure", "ventilation", "z"), ("structure", "plumbing", "x"), ("architecture", "electrical", "y"))
ELEMENT = {"against": "structure", "discipline": "ventilation", "id": 5466, "axis": "z"}
START, STOP, STEPS = -1.0, 1.0, 41
# The page's slider: the 41 sweep offsets, rounded to millimetres as the page rounds them.
GRID = [round((START + i * (STOP - START) / (STEPS - 1)) * 1000) / 1000 for i in range(STEPS)]


def vector(axis, offset):
    return [offset if name == axis else 0.0 for name in "xyz"]


def post(client, route, body):
    response = client.post(f"/api/demo/{route}", json={**body, "source": "live"})
    if response.status_code != 200:
        raise SystemExit(f"{route} {body}: {response.status_code} {response.text[:400]}")
    return response.json()


def warm(client):
    client.post("/api/demo/prepare")
    for _ in range(1500):
        state = client.get("/api/demo/state").json()
        if state["state"] in ("ready", "error"):
            break
        time.sleep(0.2)
    if state["state"] != "ready":
        raise SystemExit(f"The demo did not warm up: {state}")


def record_fire(client):
    for rule in FIRE_RULES:
        answer = post(client, "rule", {"rule": rule, "minRating": 20, "services": SERVICES})
        if answer.get("livePairsEqualRecorded") is not True:
            raise SystemExit(f"{rule}: the live joins differ from the recorded joins.")
        timed = [step["ms"] for step in answer["steps"] if step["kind"] == "pierce"]
        print(f"fire {rule}: {len(answer['rows'])} rows, Pierce {sum(timed):.2f} ms over {len(timed)} steps",
              flush=True)


def record_moves(client, a, b, axis, offsets):
    """Pairs at each offset, untimed, as the page asks them; the count at 0 m must equal the replayed count."""
    zero = client.post("/api/demo/query", json={"a": a, "b": b, "source": "replay", "timed": False}).json()
    counts = []
    for offset in offsets:
        if offset == 0:
            live = post(client, "query", {"a": a, "b": b, "timed": False})
            # The untimed answer carries no direction flags: compare the pairs themselves.
            if [row[:2] for row in live["pairs"]] != [row[:2] for row in zero["pairs"]]:
                raise SystemExit(f"{a} x {b}: live pairs at 0 m differ from the replayed ones.")
            continue
        answer = post(client, "query", {"a": a, "b": b, "timed": False,
                                        "offset": {"side": "b", "vector": vector(axis, offset)}})
        counts.append(len(answer["pairs"]))
    print(f"move {a} x {b} along {axis}: {len(offsets)} offsets, {min(counts)}..{max(counts)} pairs", flush=True)


def record_presets(client, baselines):
    for a, b, axis in PRESETS:
        timed = next((p["offsets"] for p in baselines.get("presets", [])
                      if (p["a"], p["b"], p["moved"], p["axis"]) == (a, b, "b", axis)), [])
        offsets = sorted(set(GRID) | {round(point["offset"] * 1000) / 1000 for point in timed})
        record_moves(client, {"discipline": a}, {"discipline": b}, axis, offsets)


def record_element(client):
    a, b = {"discipline": ELEMENT["against"]}, {"discipline": ELEMENT["discipline"], "ids": [ELEMENT["id"]]}
    sweep = {"a": a, "b": b, "moved": "b", "axis": ELEMENT["axis"], "from": START, "to": STOP, "steps": STEPS}
    post(client, "sweep", sweep)  # sizing only; the second sweep is the one replay serves
    answer = post(client, "sweep", sweep)
    if answer.get("zeroEqualsRecorded") is False:
        raise SystemExit("The element's sweep at 0 m differs from the recorded pairs.")
    print(f"element sweep: counts {min(answer['counts'])}..{max(answer['counts'])}, {answer['nativeMs']:.2f} ms",
          flush=True)
    record_moves(client, a, b, ELEMENT["axis"], GRID)


def record_passages(client):
    """Every passage's rays; each face of its host must be found with at least one hit, as the rule requires."""
    response = client.post("/api/demo/rule", json={"rule": FIRE_RULES[0], "minRating": 20, "services": SERVICES,
                                                   "source": "replay"})
    if response.status_code != 200:
        raise SystemExit(f"rule: {response.status_code} {response.text[:400]}")
    rows = response.json()["rows"]
    started, odd = time.perf_counter(), []
    for index, row in enumerate(rows):
        ref = lambda side: {"discipline": row[side]["discipline"], "id": row[side]["id"]}
        answer = post(client, "passage-hits", {"service": ref("service"), "host": ref("host"), "record": True})
        if not all(face["found"] and face["hitCount"] for face in answer["faces"]) or len(answer["faces"]) < 2:
            odd.append((row["service"], row["host"], [(face["found"], face["hitCount"]) for face in answer["faces"]]))
        if index % 50 == 49:
            print(f"passages: {index + 1} of {len(rows)}", flush=True)
    print(f"passages: {len(rows)} recorded in {time.perf_counter() - started:.0f} s", flush=True)
    for item in odd:
        print("  not found on every face:", item, flush=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--only", choices=["fire", "move", "element", "passages"], action="append")
    args = parser.parse_args(argv)
    wanted = set(args.only or ["fire", "move", "element", "passages"])
    os.environ["PIERCE_DEMO_RECORD"] = "1"
    os.environ.pop("PIERCE_DEMO_SOURCE", None)

    from fastapi.testclient import TestClient

    from .main import app

    with TestClient(app) as client:
        warm(client)
        if "fire" in wanted:
            record_fire(client)
        if "move" in wanted:
            baselines = client.get("/api/demo/what-if/baselines")
            record_presets(client, baselines.json() if baselines.status_code == 200 else {})
        if "element" in wanted:
            record_element(client)
        if "passages" in wanted:
            record_passages(client)
    print("Done.", flush=True)


if __name__ == "__main__":
    sys.exit(main())
