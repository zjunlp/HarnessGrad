"""Build the engineering study from the pinned archives fetched by tools/datasets.py."""

import argparse
import hashlib
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

from data.datasets import engdesign, frontier_eng
from tools.studies.engdesign import ROOT, required


def extract(root, item, target):
    if target.exists() and any(target.iterdir()):
        raise ValueError(f"Use a clean destination: {target}")
    with (root / item["dst"]).open("rb") as archive:
        if hashlib.file_digest(archive, "sha256").hexdigest() != item["sha256"]:
            raise ValueError(f"Bad checksum for {item['dst']}")
        archive.seek(0)
        with tarfile.open(fileobj=archive, mode="r:gz") as source:
            source.extractall(target, filter="data")
    [folder] = target.iterdir()
    return folder


def main():

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", choices=["engdesign", "frontier_eng"])
    args = parser.parse_args()
    os.chdir(ROOT)
    root = Path(required("HG_DATA_ROOT")).resolve()
    if args.dataset == "frontier_eng":
        dest = frontier_eng.DATASET_ROOT
        if any(p.name != "_src" for p in dest.iterdir()):
            raise ValueError(
                f"Refusing to replace existing Frontier-Eng files in {dest}"
            )
        with tempfile.TemporaryDirectory(dir=dest) as tmp:
            folder = extract(dest, frontier_eng.downloads()[0], Path(tmp))
            for path in folder.iterdir():
                path.rename(dest / path.name)
        print(f"Install Frontier-Eng environments under {dest}/.venvs")
        return
    dest = engdesign.DATASET_ROOT
    if (dest / "benchmarks").exists() or (dest / "engdesign_manifest.json").exists():
        raise ValueError(f"Refusing to replace an existing build in {dest}")
    eng, builder = engdesign.downloads()
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        src = extract(dest, eng, Path(tmp) / "source")
        rrsi = extract(dest, builder, Path(tmp) / "builder")
        subprocess.run(
            [
                sys.executable,
                str(rrsi / "domains/eng/scripts/engdesign/build_engdesign_bench.py"),
                "--engdesign-open",
                str(src / "EngDesign-Open"),
                "--out",
                str(dest),
                "--tasks",
                *[r["task_id"] for r in engdesign.ROSTER],
            ],
            check=True,
        )
        subprocess.run(
            [
                sys.executable,
                "-m",
                "experiments.splits.engdesign.build",
                "--check",
                "--source",
                str(rrsi / "domains/eng/data/split_engd.json"),
            ],
            check=True,
        )
        print(
            f"Install verifier dependencies from {dest}/_src/engdesign-requirements.txt"
        )
        (dest / "_src/engdesign-requirements.txt").write_bytes(
            (rrsi / "domains/eng/scripts/engdesign/requirements.txt").read_bytes()
        )


if __name__ == "__main__":
    main()
