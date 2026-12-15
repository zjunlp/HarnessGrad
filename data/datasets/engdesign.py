"""RRSI's simulator-independent EngDesign-Open subset."""

from pathlib import Path

from data.scaffolds import rrsi
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "released"
ORACLE_COVERAGE = "Upstream solution files vary by task. No complete reference replay claimed."
DATASET_ROOT = dataset_root("engdesign_bench")
REVISION = "c8ec338cc5f846d792d93728b00c9448111139e5"
RRSI = "be50316e1db05914068a973f322770ef08ed7ba1"
SPLIT_SOURCE = "none"
OFFICIAL_EVAL = None
SPLIT = None
METRIC = "engdesign.passed"
ROSTER = rrsi.read(Path(__file__).with_suffix("") / "roster.json")


def downloads():
    return [
        rrsi.archive("AGI4Engineering/EngDesign", REVISION, "EngDesign-Open"),
        rrsi.archive("google-research/rrsi", RRSI, "RRSI engineering builder"),
    ]


def _rows():
    rows = []
    for row in ROSTER:
        src = rrsi.inside(DATASET_ROOT, "benchmarks/" + row["rel"])
        visible = rrsi.inside(src, "frontier_eval/copy_files.txt").read_text().split()
        if set(visible) != set(row["agent_files"]):
            raise ValueError("Unexpected EngDesign input list")
        rows.append(
            {
                **row,
                "src": src,
                "outputs": ["submission/payload.py"],
                "goal": "Read LLM_prompt.txt and output_structure.py. Complete submission/payload.py "
                "with one literal PAYLOAD dictionary matching the requested schema.",
            }
        )
    return rows


def records():
    return rrsi.inventory("engdesign", DATASET_ROOT, _rows)


def load():
    return rrsi.public_tasks(records(), METRIC)


def setup(row):
    return {"files": [rrsi.public_file(row["src"], name) for name in row["agent_files"]]}


def verify(row):
    case = {"kind": "engdesign", "task_id": row["task_id"], "dest": row["outputs"][0]}
    return rrsi.command(
        case, [rrsi.private_input("_rrsi_native", row["src"])], runtime=dataset_root("rrsi-engineering")
    )


def __getattr__(name):
    return rrsi.declarations(name, records, setup, verify)
