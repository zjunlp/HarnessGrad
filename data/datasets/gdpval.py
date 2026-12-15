"""GDPval professional deliverables, evaluated against the expert in both orders."""

import os

from data.scaffolds import rrsi
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "released"
DATASET_ROOT = dataset_root("gdpval")
REVISION = "11e7900cdcac61bc4daf59e65feb238acda98fbf"
SPLIT_SOURCE = "official-eval"
OFFICIAL_EVAL = None
SPLIT = None
METRIC = "gdpval.document_preview_panel_win_v1"
PANEL = ("Qwen3.6-35B-A3B", "claude-sonnet-4-6", "gemini-3.1-pro")


def downloads():
    return [
        rrsi.snapshot(
            "openai/gdpval", REVISION, "GDPval expert deliveries", "data/train-00000-of-00001.parquet"
        )
    ]


def _rows():
    import pyarrow.parquet as pq

    source = rrsi.checked(
        DATASET_ROOT / "data/train-00000-of-00001.parquet",
        "f8422fab9b21d90c0ee5f0659842ab666d418cb8940842918f9f4b0df7ae0202",
    )
    items = pq.read_table(source, columns=["task_id", "prompt", "reference_files", "deliverable_files"])
    rows = [
        dict(row, goal=row["prompt"] + "\nInputs are under input/. Save all deliverables in output/.")
        for row in items.to_pylist()
        if row["deliverable_files"]
    ]
    if len(rows) != 185:
        raise ValueError("GDPval expert cohort changed")
    return rows


def records():
    return rrsi.inventory("gdpval", DATASET_ROOT, _rows)


def load():
    return rrsi.public_tasks(records(), METRIC)


def setup(row):
    return {
        "files": [
            rrsi.public_file(DATASET_ROOT, f, "input/" + f.split("/")[-1])
            for f in row["reference_files"] or []
        ]
    }


def verify(row):
    names = ["_expert/" + f.split("/")[-1] for f in row["deliverable_files"]]
    if len(set(names)) != len(names):
        raise ValueError("ambiguous expert filenames")
    sources = [
        rrsi.private_input(name, rrsi.inside(DATASET_ROOT, f))
        for name, f in zip(names, row["deliverable_files"])
    ]
    sources.append(
        rrsi.private_input(
            "_harvey_scoring.py",
            rrsi.checked(
                dataset_root("harvey-labs") / "evaluation/scoring.py",
                "2c9e266ad0c148a599637fe05b0ba98c798c4de6c2fc987d0406dcfae9071cde",
            ),
        )
    )
    models = [s.strip() for s in os.environ.get("HG_GDPVAL_PANEL", ",".join(PANEL)).split(",")]
    if len(models) != 3 or len(set(models)) != 3 or not all(models):
        raise ValueError("HG_GDPVAL_PANEL must specify three distinct judge models")
    judge = {
        "model": models[0],
        "max_calls": 6,
        "inline_images": True,
        "max_line_bytes": 32 * 1024**2,
        "timeout_s": 300,
        "parameters": {"temperature": 0},
        "model_schedule": [m for m in models for _ in range(2)],
    }
    case = {"kind": "gdpval", "task_id": row["task_id"], "prompt": row["prompt"], "expert": names}
    return rrsi.command(case, sources, judge=judge, runtime=dataset_root("rrsi-office"), timeout=2100)


def __getattr__(name):
    return rrsi.declarations(name, records, setup, verify)
