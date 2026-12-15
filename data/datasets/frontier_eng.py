"""Frozen v1 engineering transfer suite. Never average native objective values."""

import csv
from pathlib import Path

from data.scaffolds import rrsi
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "released"
ORACLE_COVERAGE = "Published baseline programs, not guaranteed gold solutions."
DATASET_ROOT = dataset_root("Frontier-Engineering")
REVISION = "bafa7d53162a3b1f128fec396bbde22fe972bf24"
SPLIT_SOURCE = "official-eval"
SPLIT = None
OFFICIAL_EVAL = None
METRIC = "frontier_eng.medal_v1"
ROSTER = rrsi.read(Path(__file__).with_suffix("") / "roster.json")


def downloads():
    return [rrsi.archive("EinsiaLab/Frontier-Engineering", REVISION, "Frontier-Engineering v1")]


def _rows():
    podium = rrsi.checked(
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
        src = rrsi.inside(DATASET_ROOT, "benchmarks/" + fr["task_rel"])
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
    return rrsi.inventory("frontier_eng", DATASET_ROOT, _rows)


def load():
    return rrsi.public_tasks(records(), METRIC)


def setup(row):
    # Some upstream lists include wiring files. The RRSI actor excludes them.
    files = {row["description"]: rrsi.public_file(row["src"], row["description"])}
    for rel in row["frontier"]["copy_files"] or ["."]:
        if "frontier_eval" in Path(rel).parts:
            continue
        base = rrsi.inside(row["src"], rel)
        for path in sorted(base.rglob("*")) if base.is_dir() else [base]:
            name = path.relative_to(row["src"])
            if path.is_file() and not {
                "frontier_eval",
                "__pycache__",
                ".git",
                ".venv",
                "gold",
            }.intersection(name.parts):
                files[str(name)] = rrsi.public_file(row["src"], name)
    return {"files": list(files.values())}


def verify(row):
    fr = row["frontier"]
    source = row["src"]
    inputs = [rrsi.private_input("_rrsi_native", source)]
    if "{repo_root}" in fr["eval_command"]:
        domain = fr["task_rel"].split("/")[0]
        shared = f"benchmarks/{domain}/frontier_eval"
        inputs.append(rrsi.private_input("_rrsi_repo/" + shared, rrsi.inside(DATASET_ROOT, shared)))
    case = {
        "kind": "frontier_eng",
        "task_id": row["task_id"],
        "dest": fr["candidate_destination"],
        "command": fr["eval_command"],
        "medals": row["medals"],
    }
    return rrsi.command(case, inputs, runtime=DATASET_ROOT / ".venvs" / fr["env_name"], timeout=3600)


def __getattr__(name):
    return rrsi.declarations(name, records, setup, verify)
