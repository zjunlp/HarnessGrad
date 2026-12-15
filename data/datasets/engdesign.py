"""RRSI's simulator-independent EngDesign-Open subset."""

from pathlib import Path

from data.scaffolds import command_verifier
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
GRADER = Path(command_verifier.__file__).with_name("engineering.py")
ROSTER = command_verifier.read(Path(__file__).with_suffix("") / "roster.json")


def downloads():
    return [
        command_verifier.archive(
            "AGI4Engineering/EngDesign",
            REVISION,
            "EngDesign-Open",
            sha256="d189b14b18c26c65fe5cd796a27ed10e1bc76143b3df4ee78a5007b85735542b",
            size=36183986,
        ),
        command_verifier.archive(
            "google-research/rrsi",
            RRSI,
            "RRSI engineering builder",
            sha256="49435c1b25b658d843edd002b72a497830fdae25d415bd32216d3795a5d1def0",
            size=718230,
        ),
    ]


def _rows():
    rows = []
    for row in ROSTER:
        src = command_verifier.inside(DATASET_ROOT, "benchmarks/" + row["rel"])
        visible = command_verifier.inside(src, "frontier_eval/copy_files.txt").read_text().split()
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
    return command_verifier.inventory("engdesign", DATASET_ROOT, _rows)


def load():
    return command_verifier.public_tasks(records(), METRIC)


def setup(row):
    return {"files": [command_verifier.public_file(row["src"], name) for name in row["agent_files"]]}


def verify(row):
    case = {"kind": "engdesign", "task_id": row["task_id"], "dest": row["outputs"][0]}
    return command_verifier.command(
        case,
        [command_verifier.private_input("_verifier_native", row["src"])],
        grader=GRADER,
        runtime=dataset_root("engdesign-runtime"),
    )


def __getattr__(name):
    return command_verifier.declarations(name, records, setup, verify)
