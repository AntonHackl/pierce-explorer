"""Add a floor index per element to a prepared bundle, for floor masks (plan B3).

Writes <bundle>/floors.json and changes nothing else in the bundle, so published readers keep working:
- floors: the bundle manifest's `floors` (name and elevation), in the same order. A floor index points into
  this list and into the manifest's list alike.
- elements: per discipline, the floor index of each element, by element id.
- datasets: the same for the fire datasets (skins and openings take their host's storey).
- fromHeight: per discipline, the element ids whose IFC model places them in no storey. The preparation gave
  those the structural storey nearest to their mean height; their floor is an inference, not a recorded storey.

The floor of an element is the bundle storey it was prepared with (`storey`, an elevation). The preparation
merged storey levels less than MERGE apart into one floor, so the index is the floor within MERGE of it.
No tessellation and no GPU.

Usage: python -m backend.prepare_ifc_floors [--bundle ID] [--force]
"""
import argparse
from datetime import datetime, timezone
import json

from .prepare_ifc import IFC_ROOT, digest, storeys, write_json

OUTPUT = "floors.json"
# The tolerance prepare_ifc_building.section_metadata merges storey levels with.
MERGE = 0.25


def floor_indices(floors, items):
    """The index of each item's floor: the floor whose elevation lies within MERGE of the item's storey."""
    elevations = [floor["elevation"] for floor in floors]
    indices = []
    for item in items:
        storey = item.get("storey")
        if storey is None:
            raise ValueError(f"{item.get('globalId', item.get('id'))} has no storey.")
        nearest = min(range(len(elevations)), key=lambda index: abs(elevations[index] - storey))
        if abs(elevations[nearest] - storey) > MERGE:
            raise ValueError(f"{item.get('globalId', item.get('id'))}: no floor at storey {storey}.")
        indices.append(nearest)
    return indices


def contained_ids(model, classes):
    """GlobalIds of the elements of these classes that the IFC model places in a storey."""
    return {element.GlobalId for floor in storeys(model, classes).values() for element in floor["elements"]}


def from_height(elements, contained):
    """Per discipline, the ids of the elements without an IFC storey (their floor was inferred from height)."""
    return {discipline: [item["id"] for item in items if item["globalId"] not in contained[discipline]]
            for discipline, items in elements.items()}


def counts(floors, indices):
    per_floor = [0] * len(floors)
    for index in indices:
        per_floor[index] += 1
    return per_floor


def prepare(bundle_id=None, *, force=False, sources=None):
    import ifcopenshell

    from .prepare_ifc_building import CLASSES

    bundle_id = bundle_id or json.loads((IFC_ROOT / "demo-building.json").read_text(encoding="utf-8"))["id"]
    directory = IFC_ROOT / "runs" / bundle_id
    target = directory / OUTPUT
    if target.exists() and not force:
        raise FileExistsError(f"{target} exists; pass --force to write it again.")
    manifest = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    floors = [{"name": floor["name"], "elevation": floor["elevation"]} for floor in manifest["floors"]]
    elements = {d: floor_indices(floors, items) for d, items in manifest["elements"].items()}
    datasets = {}
    fire_manifest = directory / "fire" / "manifest.json"
    if fire_manifest.is_file():
        fire = json.loads(fire_manifest.read_text(encoding="utf-8"))
        datasets = {name: floor_indices(floors, dataset["elements"]) for name, dataset in fire["datasets"].items()}

    sources = sources or IFC_ROOT / "sources"
    contained, inputs = {}, []
    for entry in manifest["inputs"]:
        path = sources / entry["file"]
        sha256 = digest(path)
        if sha256 != entry["sha256"]:
            raise ValueError(f"{path} is not the file the bundle was prepared from.")
        print(f"Reading storeys of {entry['discipline']} ({entry['file']})", flush=True)
        model = ifcopenshell.open(str(path))
        contained[entry["discipline"]] = contained_ids(model, CLASSES[entry["discipline"]])
        inputs.append({"file": entry["file"], "sha256": sha256, "discipline": entry["discipline"]})
        del model

    write_json(target, {
        "version": 1, "bundle": bundle_id,
        "preparedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "rule": "IFC storey (IfcRelContainedInSpatialStructure) the bundle was prepared with; storey levels less "
                f"than {MERGE} m apart form one floor. Elements without an IFC storey got the structural storey "
                "nearest to their mean height (listed under fromHeight). Skins and openings take their host's.",
        "inputs": inputs, "floors": floors, "elements": elements, "datasets": datasets,
        "fromHeight": from_height(manifest["elements"], contained),
        "counts": {name: counts(floors, indices) for name, indices in {**elements, **datasets}.items()},
    })
    return target


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--bundle", help="Bundle id (default: the one demo-building.json points at)")
    parser.add_argument("--force", action="store_true", help=f"Write {OUTPUT} again if it exists")
    args = parser.parse_args()
    target = prepare(args.bundle, force=args.force)
    data = json.loads(target.read_text(encoding="utf-8"))
    for name, indices in {**data["elements"], **data["datasets"]}.items():
        inferred = len(data["fromHeight"].get(name, []))
        print(f"{name}: {len(indices)} elements on {sum(1 for c in data['counts'][name] if c)} floors"
              + (f", {inferred} placed by height" if name in data["fromHeight"] else ""))
    print(f"Wrote {target}")


if __name__ == "__main__":
    main()
