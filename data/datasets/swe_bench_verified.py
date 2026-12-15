"""SWE-bench Verified via the pinned Harbor tasks and their native test scripts."""

import hashlib
import tomllib
from pathlib import Path

from data.scaffolds import command_verifier
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "released"
SPLIT_SOURCE = "none"
SPLIT = None
OFFICIAL_EVAL = None
DATASET_ROOT = dataset_root("harbor-verified")
REVISION = "86723674f04e4209ac479d0fb75d9d9f44b4377e"
HF_REVISION = "c104f840cc67f8b6eec6f759ebc8b2693d585d4a"
SOURCE_SHA256 = "8ba356c886bd7595734f7ba5d10057a9acea1c203995e41471700bb8601c2122"
SOURCE_MANIFEST = "_src/swebench-verified.sha256"
METADATA_SHA256 = "a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd"
METRIC = "swe_bench_verified.resolved"


def downloads():
    return [
        {
            "kind": "generated",
            "name": "Harbor SWE-bench Verified task files",
            "version": REVISION,
            "dst": SOURCE_MANIFEST,
            "size": "2,500 file digests",
            "sha256": SOURCE_SHA256,
            "prepare": "python data/datasets/swe_bench_verified/prepare.py --check-source",
            "note": "Prepare datasets/swebench-verified from laude-institute/harbor-datasets at the pinned commit. The manifest covers instructions, environments and tests without solution patches.",
        },
        command_verifier.snapshot(
            "SWE-bench/SWE-bench_Verified",
            HF_REVISION,
            "Verified IDs",
            "data/test-00000-of-00001.parquet",
            sha256=METADATA_SHA256,
        ),
    ]


def source_manifest(root):
    """Check exactly the Harbor inputs used by the offline adapter."""
    entries = []
    for task in sorted(root.iterdir()):
        if task.is_dir():
            for name in (
                "environment/Dockerfile",
                "instruction.md",
                "task.toml",
                "tests/config.json",
                "tests/test.sh",
            ):
                path = command_verifier.inside(root, task.name + "/" + name)
                digest = hashlib.sha256(path.read_bytes()).hexdigest()
                entries.append(f"{digest}  {task.name}/{name}\n")
    raw = "".join(entries).encode()
    if hashlib.sha256(raw).hexdigest() != SOURCE_SHA256:
        raise ValueError("Harbor Verified task files differ from the pinned snapshot")
    return raw


def _rows():
    import pyarrow.parquet as pq

    source = command_verifier.checked(
        DATASET_ROOT / "data/test-00000-of-00001.parquet",
        METADATA_SHA256,
    )
    ids = pq.read_table(source, columns=["instance_id"])["instance_id"].to_pylist()
    root = DATASET_ROOT / "datasets/swebench-verified"
    if len(ids) != 500 or set(ids) != {p.name for p in root.iterdir() if p.is_dir()}:
        raise ValueError("Harbor and Verified task sets differ")
    source_manifest(root)
    rows = []
    for tid in sorted(ids):
        src = command_verifier.inside(root, tid)
        meta = tomllib.loads(command_verifier.inside(src, "task.toml").read_text())
        command_verifier.inside(src, "tests/test.sh")
        command_verifier.inside(src, "environment/Dockerfile")
        rows.append(
            {
                "task_id": tid,
                "src": src,
                "meta": meta,
                "goal": command_verifier.inside(src, "instruction.md").read_text().strip(),
            }
        )
    return rows


def records():
    return command_verifier.inventory("swe_bench_verified", DATASET_ROOT, _rows)


def load():
    return command_verifier.public_tasks(records(), METRIC)


def base_image(row):
    recipe = command_verifier.inside(row["src"], "environment/Dockerfile").read_text()
    lines = [s.strip() for s in recipe.splitlines() if s.strip() and not s.strip().startswith("#")]
    expected = "swebench/sweb.eval.x86_64." + row["task_id"].lower().replace("__", "_1776_") + ":latest"
    if lines != [
        "FROM " + expected,
        "WORKDIR /testbed",
        "RUN curl -LsSf https://astral.sh/uv/0.7.13/install.sh | sh",
        "RUN mkdir -p /logs",
    ]:
        raise ValueError("unexpected Harbor image recipe for " + row["task_id"])
    return expected


def environment(row):
    meta = row["meta"]
    return {
        "kind": "exec",
        "state": "container",
        "placement": "inside",
        "workdir": "/testbed",
        "image": f"hg-swe-offline:{REVISION[:12]}-{row['task_id'].lower()}",
        "network": "none",
        "services": [],
        "cpus": int(meta["environment"]["cpus"]),
        "memory_mb": 4096,
        "agent_timeout_s": int(meta["agent"]["timeout_sec"]),
        "verify_timeout_s": int(meta["verifier"]["timeout_sec"]),
    }


def verify(row):
    return {
        "kind": "command",
        "scorer_bundle": {"isolation_class": "snapshot-service"},
        "inputs": [
            {"dst": "/tests", "from": str(row["src"] / "tests")},
            {"dst": "/hg-offline.sh", "from": str(Path(__file__).with_suffix("") / "offline.sh")},
            {"dst": "/hg-parser.tar.gz", "from": str(row["src"].parents[2] / "_src/parser.tar.gz")},
        ],
        "argv": ["bash", "/hg-offline.sh"],
        "reward_file": "/logs/verifier/reward.txt",
        "timeout_s": environment(row)["verify_timeout_s"],
    }


def __getattr__(name):
    return command_verifier.declarations(name, records, lambda row: {"files": []}, verify, environment)
