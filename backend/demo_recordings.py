"""Live answers recorded for replay, where replay has no other recording: moved queries, an element's sweep, the
Fire check's timings.

A live answer is written when the backend runs with PIERCE_DEMO_RECORD=1 (`python -m backend.demo_record` sends
the requests the demo pages make). Replay serves it only for exactly the same request (its source aside), labelled
"replay" with its recording date: it is what Pierce returned then, never a value derived from other runs.

Files: <bundle>/answers/<route>/<sha1 of the request>.json with the request, the date, the GPU, the Pierce commit and
the answer.
"""

import hashlib
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path

ANSWERS_DIR = "answers"
RECORD_ENV = "PIERCE_DEMO_RECORD"
# Fields that never change the answer, so a replayed request matches the recorded one without them.
IGNORED = {"source", "bundleId", "record"}


def _rounded(value):
    """Floats to 6 decimals, so an offset the page computes (0.15000000000000002) matches the recorded 0.15."""
    if isinstance(value, float):
        return round(value, 6) + 0.0
    if isinstance(value, dict):
        return {key: _rounded(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_rounded(item) for item in value]
    return value


def canonical(body):
    """The request as recorded: the validated model with its defaults, without the fields in IGNORED."""
    fields = body.model_dump(mode="json", by_alias=True, exclude=IGNORED)
    return _rounded(fields)


def key(body):
    text = json.dumps(canonical(body), sort_keys=True, separators=(",", ":"))
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def path(directory, route, body):
    return Path(directory) / ANSWERS_DIR / route / f"{key(body)}.json"


def recording_on():
    return os.environ.get(RECORD_ENV) == "1"


def _pierce_commit():
    root = Path(__file__).resolve().parent.parent
    try:
        return subprocess.run(["git", "-C", str(root / "Pierce"), "rev-parse", "HEAD"], capture_output=True,
                              text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def save(directory, route, body, answer, device=None):
    """Write a live answer when recording is on. Returns the file written, or None."""
    if not recording_on() or not isinstance(answer, dict) or answer.get("source") != "live":
        return None
    target = path(directory, route, body)
    target.parent.mkdir(parents=True, exist_ok=True)
    recording = {"request": canonical(body), "recordedAt": datetime.now(timezone.utc).isoformat(),
                 "device": device, "pierceCommit": _pierce_commit(), "answer": answer}
    pending = target.with_suffix(".pending")
    pending.write_text(json.dumps(recording), encoding="utf-8")
    pending.replace(target)
    return target


def load(directory, route, body):
    """The recorded live answer of exactly this request, labelled as a replay of that recording; or None."""
    source = path(directory, route, body)
    if not source.is_file():
        return None
    recording = json.loads(source.read_text(encoding="utf-8"))
    if recording.get("request") != canonical(body):
        return None
    answer = dict(recording["answer"])
    answer.update(source="replay", recordedAt=recording["recordedAt"], recordedLive=True)
    if isinstance(answer.get("metrics"), dict):
        answer["metrics"] = {**answer["metrics"], "source": "replay"}
    return answer
