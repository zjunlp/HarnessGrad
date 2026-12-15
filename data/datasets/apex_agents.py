"""Evaluation-only APEX-Agents. The trusted relay owns the world and grader."""

import hashlib
import json
import os
from pathlib import Path

from data.scaffolds import command_verifier
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "authored"
ORACLE_VALIDATED_BY = "Archipelago upstream grading runner and released rubric"
ORACLE_COVERAGE = "Protocol fixtures only. No full graded replay."
SPLIT_SOURCE = "none"
SPLIT = None
OFFICIAL_EVAL = None
EVALUATION_ONLY = True
DATASET_ROOT = dataset_root("apex-agents")
REVISION = "92c86856cf1b11f9833a8a076b3a45a63afa3929"
ARCH = "888cfeef61d2b2244e9db2abd33d4241aa155c85"
METADATA_SHA256 = "94a85655bb983bb8bfff693182026f05f1df41ff17b2cd4589dd42a071531cb6"
METRIC = "apex_agents.all_pass"
GRADER = Path(__file__).with_suffix("") / "verify/check.py"
ASSETS = Path(__file__).with_suffix("")


def downloads():
    return [
        command_verifier.snapshot(
            "mercor/apex-agents",
            REVISION,
            "APEX-Agents (gated, evaluation only)",
            "tasks_and_rubrics.json",
            sha256=METADATA_SHA256,
        ),
        command_verifier.archive(
            "Mercor-Intelligence/archipelago",
            ARCH,
            "Archipelago environment and grading",
            sha256="94aeb767eeb282de720d69bb4ae3597a169f5ccd2e6d2cd83f4a768df8fd9010",
            size=14857269,
        ),
    ]


def _rows():
    path = command_verifier.checked(
        DATASET_ROOT / "tasks_and_rubrics.json",
        METADATA_SHA256,
    )
    rows = []
    for item in command_verifier.read(path):
        command_verifier.inside(DATASET_ROOT, "world_files_zipped/" + item["world_id"] + ".zip")
        if item["task_input_files"]:
            command_verifier.inside(DATASET_ROOT, "task_files/" + item["task_id"])
        rows.append(
            {
                "task_id": item["task_id"],
                "goal": item["prompt"]
                + "\nUse ./apex list and ./apex call NAME 'JSON' for world tools. Finish with ./apex submit ANSWER_FILE.",
            }
        )
    if len(rows) != 480:
        raise ValueError("incomplete APEX task set")
    return rows


def records():
    return command_verifier.inventory("apex_agents", DATASET_ROOT, _rows)


def load():
    return command_verifier.public_tasks(records(), METRIC)


def episode(row):
    return json.dumps(
        {
            "task_id": row["task_id"],
            "root": str(DATASET_ROOT),
            "arch": str(dataset_root("archipelago")),
            "revision": ARCH,
            "image": os.environ.get("HG_APEX_IMAGE", ""),
            "judge_model": os.environ.get("HG_JUDGE_MODEL", ""),
            "judge_endpoint_sha256": hashlib.sha256(
                os.environ.get("HG_JUDGE_BASE_URL", "").encode()
            ).hexdigest(),
        },
        sort_keys=True,
    )


def setup(row):
    return {
        "files": [
            {"path": "apex", "from": str(ASSETS / "cli/apex"), "mode": "0755"},
            {
                "path": "apex_transport.py",
                "from": str(ASSETS.parents[2] / "eval/service/tool_transport.py"),
            },
        ],
        "tool_relay": {
            "program": str(ASSETS / "relay.py"),
            "python": str(dataset_root("archipelago") / "agents/.venv/bin/python"),
            "content_flag": "--episode",
            "content": episode(row),
            "filename": "episode-input.json",
            "ready_timeout_s": 900,
            "max_calls": None,
            "deadline_s": None,
            "max_line_bytes": None,
            "record": {"path": "trusted_episode", "max_bytes": None},
        },
    }


def verify(row):
    return command_verifier.command(
        {
            "kind": "apex_agents",
            "task_id": row["task_id"],
            "sha256": hashlib.sha256(episode(row).encode()).hexdigest(),
        },
        grader=GRADER,
    )


def __getattr__(name):
    return command_verifier.declarations(name, records, setup, verify)
