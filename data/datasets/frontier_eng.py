"""Frozen v1 engineering transfer suite. Never average native objective values."""

import csv
import os
from pathlib import Path

from data.scaffolds import command_verifier
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "released"
ORACLE_COVERAGE = "Published baseline programs, not guaranteed gold solutions."
DATASET_ROOT = dataset_root("Frontier-Engineering")
REVISION = "bafa7d53162a3b1f128fec396bbde22fe972bf24"
SPLIT_SOURCE = "none"
SPLIT = None
OFFICIAL_EVAL = None
METRIC = "frontier_eng.medal_v1"
GRADER = Path(command_verifier.__file__).with_name("engineering.py")
ROSTER = command_verifier.read(Path(__file__).with_suffix("") / "roster.json")


def downloads():
    return [
        command_verifier.archive(
            "EinsiaLab/Frontier-Engineering",
            REVISION,
            "Frontier-Engineering v1",
            sha256="3ccf7ec9506aaf7491c790c9584175bc65c53fbc0c1b676762a8812e18a9b98b",
            size=36405566,
        )
    ]


def _rows():
    podium = command_verifier.checked(
        DATASET_ROOT / "leaderboard/medal_podium.csv",
        "1d9618212b405742d6026d89b340a6b11e510563ca34fd804c6ec454301f187b",
    )
    with podium.open(encoding="utf-8-sig") as stream:
        medals = {
            t["Task"]: [float(t[k]) if t[k] else None for k in ("Gold", "Silver", "Bronze")]
            for t in csv.DictReader(stream)
        }
    rows = []
    for row in ROSTER:
        fr = row["frontier"]
        src = command_verifier.inside(DATASET_ROOT, "benchmarks/" + fr["task_rel"])
        dest = fr["candidate_destination"]
        desc = next(f for f in ("Task.md", "TASK.md", "README.md") if (src / f).is_file())
        rows.append(
            {
                **row,
                "src": src,
                "description": desc,
                "outputs": [dest],
                "medals": medals.get(fr["task_rel"].replace("/", "_")),
                "goal": f"Read {desc} and implement the requested engineering design in {dest}.",
            }
        )
    return rows


def records():
    return command_verifier.inventory("frontier_eng", DATASET_ROOT, _rows)


def load():
    return command_verifier.public_tasks(records(), METRIC)


def setup(row):
    # Some upstream lists include wiring files. The RRSI actor excludes them.
    files = {row["description"]: command_verifier.public_file(row["src"], row["description"])}
    for rel in row["frontier"]["copy_files"] or ["."]:
        if "frontier_eval" in Path(rel).parts:
            continue
        base = command_verifier.inside(row["src"], rel)
        for path in sorted(base.rglob("*")) if base.is_dir() else [base]:
            name = path.relative_to(row["src"])
            if path.is_file() and not {
                "frontier_eval",
                "__pycache__",
                ".git",
                ".venv",
                "gold",
                "resources_cache",
                "resources_truth",
            }.intersection(name.parts):
                files[str(name)] = command_verifier.public_file(row["src"], name)
    return {"files": list(files.values())}


def verify(row):
    fr = row["frontier"]
    source = row["src"]
    inputs = [command_verifier.private_input("_verifier_native", source)]
    # The upstream verifiers discover their task by directory name and import
    # isolation helpers from the benchmark tree. Stage these only after actor exit.
    domain = fr["task_rel"].split("/")[0]
    support = ["benchmarks/_shared"]
    if "{repo_root}" in fr["eval_command"]:
        support.append(f"benchmarks/{domain}/frontier_eval")
    support.extend({
        "JobShop": ["benchmarks/JobShop/data"],
        "Optics": ["benchmarks/Optics/_shared"],
        "ReactionOptimisation": ["benchmarks/ReactionOptimisation/shared"],
        "Aerodynamics": ["third_party/PhySense/Car-Aerodynamics"],
    }.get(domain, []))
    for index, rel in enumerate(support):
        inputs.append(
            command_verifier.private_input(
                f"_verifier_support_{index}", command_verifier.inside(DATASET_ROOT, rel)
            )
        )
    case = {
        "kind": "frontier_eng",
        "task_rel": fr["task_rel"],
        "support": support,
        "task_id": row["task_id"],
        "dest": fr["candidate_destination"],
        "command": fr["eval_command"],
        "medals": row["medals"],
    }
    # Include deployment choices in the hashed verifier case. The solver
    # receives neither the runtime directories nor the device allocation.
    extras = []
    if domain == "Astrodynamics" and os.environ.get("HG_DATA_FRONTIER_OCTAVE"):
        case["octave"] = str(Path(os.environ["HG_DATA_FRONTIER_OCTAVE"]).resolve())
        extras.append(case["octave"])
    if domain == "ComputerSystems" and os.environ.get("HG_DATA_FRONTIER_WASM"):
        case["malloc_wasm"] = str(Path(os.environ["HG_DATA_FRONTIER_WASM"]).resolve())
        extras.append(case["malloc_wasm"])
    if domain in {"Aerodynamics", "KernelEngineering"} and os.environ.get("HG_VERIFIER_NVIDIA_DEVICE"):
        case["nvidia_device"] = int(os.environ["HG_VERIFIER_NVIDIA_DEVICE"])
    spec = command_verifier.command(
        case, inputs, grader=GRADER, runtime=DATASET_ROOT / ".venvs" / fr["env_name"], timeout=3600
    )
    spec["runtime_paths"].extend(extras)
    if "nvidia_device" in case:
        spec["nvidia_device"] = case["nvidia_device"]
    return spec


def __getattr__(name):
    return command_verifier.declarations(name, records, setup, verify)
