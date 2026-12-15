"""RRSI's stratified Harvey LAB cohort with criterion-level scoring."""

from pathlib import Path

from data.scaffolds import rrsi
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "authored"
ORACLE_VALIDATED_BY = "Harvey LAB rubric_criterion prompt and score_rubric"
ORACLE_COVERAGE = (
    "Offline protocol fixtures only. No public reference submission for the selected tasks."
)
SPLIT_SOURCE = "declared"
DATASET_ROOT = dataset_root("harvey-labs")
REVISION = "1da4750171bc5a534960b3d82d15ba7fd2cf653f"
ROSTER = rrsi.read(Path(__file__).with_suffix("") / "roster.json")
SPLIT = ROSTER["split"]
OFFICIAL_EVAL = []
METRIC = "harvey_lab.criteria_pass_rate"


def downloads():
    return [rrsi.archive("harveyai/harvey-labs", REVISION, "Harvey LAB")]


def _rows():
    rows = []
    for tid in SPLIT["train"] + SPLIT["eval"]:
        directory = rrsi.inside(DATASET_ROOT, "tasks/" + tid)
        task = rrsi.read(rrsi.inside(directory, "task.json"))
        if len(task["criteria"]) != ROSTER["criteria"][tid]:
            raise ValueError(f"Harvey LAB rubric changed for {tid}")
        goal = task["instructions"] + (
            "\nRead source documents in documents/. Write all requested files in output/ "
            "using the specified filenames."
        )
        rows.append({"task_id": tid, "goal": goal, "directory": directory, "task": task})
    return rows


def records():
    return rrsi.inventory("harvey_lab", DATASET_ROOT, _rows)


def load():
    return rrsi.public_tasks(records(), METRIC)


def setup(row):
    return {"files": [rrsi.public_file(row["directory"], "documents")]}


def verify(row):
    from harnessgrad.config import current

    ev = DATASET_ROOT / "evaluation"
    scoring = rrsi.checked(
        ev / "scoring.py", "2c9e266ad0c148a599637fe05b0ba98c798c4de6c2fc987d0406dcfae9071cde"
    )
    prompt = rrsi.checked(
        ev / "prompts/rubric_criterion.txt",
        "fcd53795c434163070053c156cb14eccc781db8018e3af8beae3834bca8bd5b1",
    )
    task = row["task"]
    case = {
        "kind": "harvey_lab",
        "task_id": row["task_id"],
        "title": task.get("title", row["task_id"]),
        "criteria": task["criteria"],
    }
    judge = {
        "model": current().judge.resolve_model(default="gemini-3.5-flash"),
        "max_calls": len(task["criteria"]),
        "max_output_tokens": None,
        "timeout_s": 300,
        "parameters": {"temperature": 0},
    }
    return rrsi.command(
        case,
        [
            rrsi.private_input("_harvey_scoring.py", scoring),
            rrsi.private_input("_harvey_prompt.txt", prompt),
        ],
        judge=judge,
        runtime=dataset_root("rrsi-office"),
        timeout=3600,
    )


def __getattr__(name):
    return rrsi.declarations(name, records, setup, verify)
