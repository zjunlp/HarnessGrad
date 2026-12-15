"""Build the post-actor offline SWE-bench grading environment from locked wheels."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from data.datasets import swe_bench_verified as dataset

TEST = "from swebench.harness.grading import MAP_REPO_TO_PARSER; from swebench.harness.test_spec.test_spec import make_test_spec; assert MAP_REPO_TO_PARSER"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install", action="store_true")
    parser.add_argument("--runtime-dir", type=Path)
    parser.add_argument(
        "--check-source",
        action="store_true",
        help="verify task files and write the checksum manifest only",
    )
    parser.add_argument("--data-dir", type=Path, help="Harbor Verified root")
    args = parser.parse_args()
    data = (args.data_dir or dataset.DATASET_ROOT).resolve()
    raw = dataset.source_manifest(data / "datasets/swebench-verified")
    manifest = data / dataset.SOURCE_MANIFEST
    manifest.parent.mkdir(parents=True, exist_ok=True)
    if not manifest.exists() or manifest.read_bytes() != raw:
        manifest.write_bytes(raw)
    if args.check_source:
        return
    if not args.runtime_dir:
        parser.error("--runtime-dir is required for packaging")
    runtime = args.runtime_dir.resolve()

    if sys.version_info[:2] != (3, 12):
        raise ValueError("requires Python 3.12")
    runtime.mkdir(parents=True, exist_ok=True)
    env = runtime / "parser"
    if args.install:
        if not env.exists():
            subprocess.run(["uv", "venv", "--python", sys.executable, env], check=True)
        subprocess.run(
            [
                "uv",
                "pip",
                "sync",
                "--python",
                env / "bin/python",
                Path(__file__).with_name("parser.lock"),
            ],
            check=True,
        )
    with tempfile.TemporaryDirectory(dir=data) as name:
        root = Path(name)
        ignore = shutil.ignore_patterns("__pycache__", "*.pyc", "*.pyo")
        shutil.copytree(Path(sys.base_prefix), root / "python", symlinks=True, ignore=ignore)
        site = Path("lib/python3.12/site-packages")
        shutil.copytree(env / site, root / "python" / site, dirs_exist_ok=True, ignore=ignore)
        subprocess.run([root / "python/bin/python3.12", "-I", "-B", "-c", TEST], check=True)
        subprocess.run(
            ["tar", "-czf", root / "parser.tar.gz", "python"],
            cwd=root,
            env={**os.environ, "GZIP": "-1"},
            check=True,
        )
        target = data / "_src/parser.tar.gz"
        target.parent.mkdir(parents=True, exist_ok=True)
        (root / "parser.tar.gz").replace(target)


if __name__ == "__main__":
    main()
