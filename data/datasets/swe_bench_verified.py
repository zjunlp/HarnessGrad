"""SWE-bench Verified via the pinned Harbor tasks and their native test scripts."""

import tomllib

from data.scaffolds import rrsi
from harnessgrad.paths import dataset_root

KIND = "dataset"
VERIFIER_KIND = "command"
ORACLE_SOURCE = "released"
SPLIT_SOURCE = "official-eval"
SPLIT = None
OFFICIAL_EVAL = None
DATASET_ROOT = dataset_root("harbor-verified")
REVISION = "86723674f04e4209ac479d0fb75d9d9f44b4377e"
HF_REVISION = "c104f840cc67f8b6eec6f759ebc8b2693d585d4a"
METRIC = "swe_bench_verified.resolved"


def downloads():
    return [
        rrsi.archive("laude-institute/harbor-datasets", REVISION, "Harbor SWE-bench Verified"),
        rrsi.snapshot(
            "SWE-bench/SWE-bench_Verified",
            HF_REVISION,
            "Verified IDs",
            "data/test-00000-of-00001.parquet",
        ),
    ]


def _rows():
    import pyarrow.parquet as pq

    source = rrsi.checked(
        DATASET_ROOT / "data/test-00000-of-00001.parquet",
        "a45b1fe4e2f0c8390b2b2938ac83e92ed5979000856808f3679c07812e9e6dcd",
    )
    ids = pq.read_table(source, columns=["instance_id"])["instance_id"].to_pylist()
    root = DATASET_ROOT / "datasets/swebench-verified"
    if len(ids) != 500 or set(ids) != {p.name for p in root.iterdir() if p.is_dir()}:
        raise ValueError("Harbor and Verified task sets differ")
    rows = []
    for tid in sorted(ids):
        src = rrsi.inside(root, tid)
        meta = tomllib.loads(rrsi.inside(src, "task.toml").read_text())
        rrsi.inside(src, "tests/test.sh")
        rrsi.inside(src, "environment/Dockerfile")
        rows.append(
            {
                "task_id": tid,
                "src": src,
                "meta": meta,
                "goal": rrsi.inside(src, "instruction.md").read_text().strip(),
            }
        )
    return rows


def records():
    return rrsi.inventory("swe_bench_verified", DATASET_ROOT, _rows)


def load():
    return rrsi.public_tasks(records(), METRIC)


def environment(row):
    meta = row["meta"]
    return {
        "kind": "exec",
        "state": "container",
        "placement": "inside",
        "workdir": "/testbed",
        "image": f"hg-swe-verified:{REVISION[:12]}-{row['task_id'].lower()}",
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
        "inputs": [{"dst": "/tests", "from": str(row["src"] / "tests")}],
        "argv": ["bash", "/tests/test.sh"],
        "reward_file": "/logs/verifier/reward.txt",
        "timeout_s": environment(row)["verify_timeout_s"],
    }


def __getattr__(name):
    return rrsi.declarations(name, records, lambda row: {"files": []}, verify, environment)
