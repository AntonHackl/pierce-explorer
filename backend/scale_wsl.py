"""WSL side of the scale experiment: builds and runs the CPU/TDBase baselines.

Runs under WSL's python3 with the standard library only and prints one JSON object.
Called by backend/scale_experiment.py; never imported by the FastAPI process.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import time

HOME = Path(os.environ.get("PIERCE_SCALE_WSL_HOME", str(Path.home() / "pierce-scale")))
TDBASE_BUILD = Path(os.environ.get("PIERCE_TDBASE_BUILD", "/root/tdbase-wsl/build"))
TDBASE_SOURCE = Path(os.environ.get("PIERCE_TDBASE_TOOL_SOURCE",
                                    "/root/tdbase-wsl/src/tdbase_extensions/src/tools/tdbase.cpp"))
FACE_BUILD = HOME / "face-build"
# A run that takes longer than this is kept as a measurement instead of being discarded as a warm-up.
WARMUP_LIMIT_S = 10.0


def build_baselines(face_source):
    """Build Face and TOUCH from the checkout. CMake 3.28 (Ubuntu 24.04) lacks policy CMP0167."""
    source = HOME / "face-src"
    shutil.rmtree(source, ignore_errors=True)
    shutil.copytree(face_source, source)
    cmake_lists = source / "CMakeLists.txt"
    text = cmake_lists.read_text()
    cmake_lists.write_text(text.replace("cmake_policy(SET CMP0167 NEW)",
                                        "if(POLICY CMP0167)\n    cmake_policy(SET CMP0167 NEW)\nendif()"))
    subprocess.run(["cmake", "-S", source, "-B", FACE_BUILD, "-DCMAKE_BUILD_TYPE=Release"],
                   check=True, capture_output=True)
    subprocess.run(["cmake", "--build", FACE_BUILD, "-j", "16"], check=True, capture_output=True)
    return {"face": str(FACE_BUILD / "face_overlap"), "touch": str(FACE_BUILD / "touch_overlap")}


def stage_inputs(point, prepared):
    """Copy prepared .pre files from the Windows checkout to WSL's own disk."""
    target = HOME / point
    target.mkdir(parents=True, exist_ok=True)
    for side in "ab":
        shutil.copyfile(Path(prepared) / f"{side}.pre", target / f"{side}.pre")
    return {"staged": str(target)}


def generate_spheres(generator, template, output):
    output = Path(output)
    output.mkdir(parents=True, exist_ok=True)
    subprocess.run([generator, "--template-obj", template, "--num-objs-a", "500", "--num-objs-b", "500",
                    "--min-size", "1", "--max-size", "5", "--selectivity", "0.0005", "--seed", "42",
                    "-oa", output / "a.obj", "-ob", output / "b.obj"], check=True, capture_output=True)
    return {"generated": str(output)}


def build_packer(scratch):
    """TDBase's own tool with dump_raw swapped for dump_compressed (as in the memory benchmark)."""
    commands = subprocess.check_output(["ninja", "-t", "commands", "tdbase"], cwd=TDBASE_BUILD, text=True).splitlines()
    compile_cmd = next(shlex.split(line) for line in commands if line.endswith(f" -c {TDBASE_SOURCE}"))
    link_line = next(line for line in commands if line.startswith(": && ") and " -o tdbase " in line)
    link_cmd = shlex.split(link_line.removeprefix(": && ").removesuffix(" && :"))
    original = TDBASE_SOURCE.read_text()
    call = "tile->dump_raw(output_path);"
    if original.count(call) != 1:
        raise RuntimeError("Unexpected TDBase tool source; cannot build the compressed-tile packer.")
    replacement = scratch / "pack.cpp"
    replacement.write_text(original.replace(call, "tile->dump_compressed(output_path);"))
    obj = str(scratch / "pack.o")
    for flag, value in (("-o", obj), ("-MT", obj), ("-MF", str(scratch / "pack.d")), ("-c", str(replacement))):
        compile_cmd[compile_cmd.index(flag) + 1] = value
    subprocess.run(compile_cmd, cwd=TDBASE_BUILD, check=True, capture_output=True)
    packer = scratch / "pack"
    link_cmd[link_cmd.index("CMakeFiles/tdbase.dir/src/tools/tdbase.cpp.o")] = obj
    link_cmd[link_cmd.index("-o") + 1] = str(packer)
    subprocess.run(link_cmd, cwd=TDBASE_BUILD, check=True, capture_output=True)
    return packer


def split_obj(source, scratch):
    result, offset, vertices, faces = [], 0, [], []

    def flush():
        nonlocal offset
        if not vertices:
            return
        off = scratch / f"mesh-{len(result):06}.off"
        with off.open("w") as file:
            file.write(f"OFF\n{len(vertices)} {len(faces)} 0\n")
            file.writelines(" ".join(v) + "\n" for v in vertices)
            file.writelines("3 " + " ".join(map(str, f)) + "\n" for f in faces)
        result.append(off)
        offset += len(vertices)
        vertices.clear()
        faces.clear()

    with Path(source).open() as file:
        for line in file:
            fields = line.split()
            if not fields:
                continue
            if fields[0] == "o":
                flush()
            elif fields[0] == "v":
                vertices.append(fields[1:4])
            elif fields[0] == "f":
                faces.append(tuple(int(v.split("/")[0]) - offset - 1 for v in fields[1:4]))
    flush()
    return result


def pack_tdbase(point, objs, expected):
    target = HOME / point
    target.mkdir(parents=True, exist_ok=True)
    scratch = HOME / f"pack-{point}"
    shutil.rmtree(scratch, ignore_errors=True)
    scratch.mkdir(parents=True)
    started = time.time()
    try:
        packer = build_packer(scratch)
        for side in "ab":
            work = scratch / side
            work.mkdir()
            off = split_obj(Path(objs) / f"{side}.obj", work)
            if len(off) != expected:
                raise RuntimeError(f"{side}.obj has {len(off)} objects, expected {expected}")
            chunk_size = max(25, len(off) // 64)
            chunks = list(enumerate(off[i:i + chunk_size] for i in range(0, len(off), chunk_size)))

            def pack_chunk(entry):
                index, files = entry
                tile = work / f"tile-{index}.dt"
                subprocess.run([packer, "pack", tile, *files], check=True, capture_output=True, timeout=7200)
                return tile

            with ThreadPoolExecutor(max_workers=8) as pool:
                pages = list(pool.map(pack_chunk, chunks))
            # Tile format: a one-byte tag, then standalone object records.
            with (target / f"{side}.compressed.dt").open("wb") as tile:
                tile.write(b"\0")
                for page in pages:
                    with page.open("rb") as encoded:
                        if encoded.read(1) != b"\0":
                            raise RuntimeError("Unexpected TDBase tile header")
                        shutil.copyfileobj(encoded, tile)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    return {"packedSeconds": round(time.time() - started, 1)}


def timed_runs(command, parse, count, runs, timeout, cwd):
    """One warm-up (kept if slower than WARMUP_LIMIT_S), then `runs` measured runs.

    `parse` reads the query time and `count` the number of result pairs the system reports.
    Runs in `cwd` because Face and TOUCH write their result CSV to the working directory.
    """
    measured, pairs = [], []
    for attempt in range(runs + 1):
        started = time.time()
        try:
            result = subprocess.run(command, cwd=cwd, capture_output=True, text=True, errors="replace", timeout=timeout)
        except subprocess.TimeoutExpired:
            return {"status": "timeout", "timeoutS": timeout, "runsMs": measured, "pairsRuns": pairs}
        if result.returncode:
            raise RuntimeError(f"{Path(command[0]).name} exited with {result.returncode}: "
                               f"{(result.stderr or result.stdout)[-400:]}")
        text = result.stdout + "\n" + result.stderr
        try:
            value, found = parse(text), count(text)
        except (AttributeError, RuntimeError) as error:
            failed = Path(cwd) / f"unparsed-{Path(command[0]).name}-{int(started)}.txt"
            failed.write_text(f"=== STDOUT\n{result.stdout}\n=== STDERR\n{result.stderr}")
            raise RuntimeError(f"{error}; full output in {failed}") from error
        if attempt > 0 or time.time() - started > WARMUP_LIMIT_S:
            measured.append(value)
            pairs.append(found)
        if len(measured) == runs:
            break
    return {"status": "measured", "medianMs": statistics.median(measured), "runsMs": measured, "pairsRuns": pairs}


def face_ms(text):
    return int(re.search(r"Query Time: (\d+) us", text).group(1)) / 1000


def face_pairs(text):
    """Face and TOUCH: distinct (A, B) object pairs whose surfaces intersect."""
    return int(re.search(r"Total Overlaps: (\d+)", text).group(1))


def tdbase_pairs(text):
    return int(re.search(r"results:\s*(\d+)", text).group(1))


def tdbase_ms(text):
    """Query time as in the paper's adapter: index + compute + evaluate."""
    def metric(*labels):
        for label in labels:
            match = re.search(rf"{label}:\s*([\d.]+)\s*(s|ms)?", text)
            if match:
                return float(match.group(1)) * (1000 if match.group(2) == "s" else 1)
        raise RuntimeError(f"TDBase output lacks {labels[0]} timing")
    return metric("index") + metric("compute") + metric("evaluate", "updatelist")


def run_system(system, point, runs, timeout):
    data = HOME / point
    if system in ("face", "touch"):
        exe = FACE_BUILD / f"{system}_overlap"
        return timed_runs([str(exe), str(data / "a.pre"), str(data / "b.pre")], face_ms, face_pairs, runs, timeout, data)
    if system == "tdbase":
        if not (data / "a.compressed.dt").is_file():
            return {"status": "not-prepared"}
        command = [str(TDBASE_BUILD / "tdbase"), "join", "-q", "intersect",
                   "--tile1", str(data / "a.compressed.dt"), "--tile2", str(data / "b.compressed.dt"),
                   "--cn", "1", "-l", "20", "-l", "40", "-l", "60", "-l", "80", "-l", "100", "-g"]
        return timed_runs(command, tdbase_ms, tdbase_pairs, runs, timeout, data)
    raise ValueError(system)


def hardware():
    model = next((line.split(":", 1)[1].strip() for line in
                  subprocess.check_output(["lscpu"], text=True).splitlines() if line.startswith("Model name")), "")
    return {"cpu": model, "threads": os.cpu_count()}


if __name__ == "__main__":
    command, *args = sys.argv[1:]
    if command == "build-baselines":
        output = build_baselines(args[0])
    elif command == "stage":
        output = stage_inputs(args[0], args[1])
    elif command == "generate-spheres":
        output = generate_spheres(*args)
    elif command == "pack-tdbase":
        output = pack_tdbase(args[0], args[1], int(args[2]))
    elif command == "run":
        output = run_system(args[0], args[1], int(args[2]), float(args[3]))
    elif command == "hardware":
        output = hardware()
    else:
        raise SystemExit(f"unknown command {command}")
    print(json.dumps(output))
