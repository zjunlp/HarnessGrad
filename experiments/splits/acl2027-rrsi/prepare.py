"""Provision pinned RRSI inputs and audit the nine rosters without running an agent."""

from __future__ import annotations

import argparse
import importlib
import json
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]
BASE = REPO.parent
sys.path.insert(0, str(REPO))
PROTOCOL = json.loads((HERE / "rosters.json").read_text())
CONFIGS = {
    ("Terminal-Bench 2.1", "evolve"): "dgm-tb21-codex",
    ("Harvey LAB", "evolve"): "dgm-harvey-codex",
    ("EngDesign-Open", "evolve"): "dgm-engdesign-codex",
    ("SWE-bench Verified", "ood"): "eval-swe",
    ("Harvey LAB", "heldout"): "eval-harvey",
    ("JobBench", "ood"): "eval-jobbench",
    ("APEX-Agents", "ood"): "eval-apex",
    ("GDPval", "ood"): "eval-gdpval",
    ("Frontier-Eng v1", "ood"): "eval-frontier",
}


def configure():
    data = Path(os.environ.setdefault("HG_DATA_ROOT", str(BASE / "datasets"))).resolve()
    for key, path in {
        "TERMINAL_BENCH": data / "terminal-bench-2-1",
        "ARCHIPELAGO": BASE / "reference/archipelago",
        "RRSI_ENGINEERING": BASE / "runtimes/rrsi-engineering",
        "RRSI_OFFICE": BASE / "runtimes/rrsi-office",
    }.items():
        os.environ.setdefault("HG_DATA_" + key, str(path))
    os.environ["HG_JOBBENCH_COLLECTION"] = "main"
    if os.environ.get("HG_TB_TASKS") or os.environ.get("HG_TB_ORACLE"):
        raise ValueError("unset Terminal-Bench task filters and oracle modes")
    return data


def checkout(repo, rev, path, subset=None):
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", path], check=True)
        subprocess.run(
            ["git", "remote", "add", "origin", "https://github.com/" + repo + ".git"],
            cwd=path,
            check=True,
        )
        if subset:
            subprocess.run(["git", "sparse-checkout", "set", subset], cwd=path, check=True)
        subprocess.run(
            ["git", "fetch", "--filter=blob:none", "--depth=1", "origin", rev], cwd=path, check=True
        )
        subprocess.run(["git", "checkout", "--detach", "FETCH_HEAD"], cwd=path, check=True)
    if subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=path, text=True).strip() != rev:
        raise ValueError(f"wrong checkout revision at {path}")


def provision(data):
    from huggingface_hub import snapshot_download

    from data.datasets import (
        apex_agents,
        engdesign,
        frontier_eng,
        gdpval,
        harvey_lab,
        swe_bench_verified,
    )

    rrsi = BASE / "reference/rrsi"
    checkout("google-research/rrsi", engdesign.RRSI, rrsi)
    checkout("AGI4Engineering/EngDesign", engdesign.REVISION, data / "EngDesign")
    checkout("harveyai/harvey-labs", harvey_lab.REVISION, harvey_lab.DATASET_ROOT)
    checkout("EinsiaLab/Frontier-Engineering", frontier_eng.REVISION, frontier_eng.DATASET_ROOT)
    checkout(
        "Mercor-Intelligence/archipelago", apex_agents.ARCH, Path(os.environ["HG_DATA_ARCHIPELAGO"])
    )
    checkout(
        "laude-institute/harbor-datasets",
        swe_bench_verified.REVISION,
        swe_bench_verified.DATASET_ROOT,
        "datasets/swebench-verified",
    )
    if not engdesign.DATASET_ROOT.exists():
        subprocess.run(
            [
                sys.executable,
                rrsi / "domains/eng/scripts/engdesign/build_engdesign_bench.py",
                "--engdesign-open",
                data / "EngDesign/EngDesign-Open",
                "--out",
                engdesign.DATASET_ROOT,
                "--tasks",
                *[r["task_id"] for r in engdesign.ROSTER],
            ],
            check=True,
        )
    for module in [swe_bench_verified, gdpval, apex_agents]:
        entry = next(e for e in module.downloads() if e["kind"] == "hf-dataset")
        snapshot_download(
            repo_id=entry["repo"],
            repo_type="dataset",
            revision=entry["version"],
            local_dir=module.DATASET_ROOT,
            allow_patterns=entry["files"] if module is swe_bench_verified else None,
        )


def check():
    from data.scaffolds import custom_split, registry
    from data.scaffolds.declarations import scope
    from eval.containers.immutable_runtime import projections

    verified = set()
    with scope():
        for row in PROTOCOL["rosters"]:
            key = (row["benchmark"], row["role"])
            config = json.loads((REPO / "experiments" / f"acl2027-{CONFIGS[key]}.json").read_text())
            name = config["dataset"]
            tasks, _, declared = registry.load_split(name)
            side = "train" if row["role"] == "evolve" else "eval"
            choice = config["split"]
            if choice not in ("official", "declared"):
                choice = str(REPO / choice)
            partition, _, _ = custom_split.resolve(name, tasks, declared, choice, side=side)
            ids = sorted(partition[side])
            if (
                config["side"] != side
                or config["trials"] != row.get("trials", 1)
                or len(ids) != row["count"]
                or custom_split.digest(ids) != row["ids_sha256"]
            ):
                raise ValueError(f"cohort or trial count mismatch for {key}")
            if name not in verified and name not in ("jobbench", "terminal_bench"):
                _, setups, verifiers = registry.load_tasks(name)
                registry.load_envs(name)
                for tid, spec in verifiers.items():
                    projections(spec.get("inputs"))
                    for f in [*spec.get("inputs", []), *setups[tid].get("files", [])]:
                        if "from" in f and not Path(f["from"]).exists():
                            raise ValueError(f"missing input for {name} {tid}")
                verified.add(name)
            print(name, side, len(ids), "IDs verified", row.get("caveat", ""))
    if len(verified) != 6:
        raise ValueError("missing RRSI adapters")
    frontier = importlib.import_module("data.datasets.frontier_eng")
    print(
        "Unmeasured without a podium:", [r["task_id"] for r in frontier.records() if r["medals"] is None]
    )
    print("Data checks only. Model routes, native images and operational grading are separate gates.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--fetch", action="store_true", help="fetch the six new adapters' external inputs"
    )
    parser.add_argument("--build-swe", metavar="TASK_ID", help="build one local Verified image")
    args = parser.parse_args()
    data = configure()
    if args.fetch:
        provision(data)
    if args.build_swe:
        from data.datasets import swe_bench_verified as swe

        row = next(r for r in swe.records() if r["task_id"] == args.build_swe)
        from images import LOGS, docker, require_space

        LOGS.mkdir(parents=True, exist_ok=True)
        require_space()
        image = swe.base_image(row)
        docker(["pull", image], args.build_swe + ".log")
        docker(["image", "tag", image, swe.environment(row)["image"]], args.build_swe + ".log")
    check()


if __name__ == "__main__":
    main()
