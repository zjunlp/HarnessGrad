"""Build the post-actor offline SWE-bench grading environment from locked wheels."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
RUNTIME = ROOT / "runtimes/rrsi-swe"
TEST = "from swebench.harness.grading import MAP_REPO_TO_PARSER; from swebench.harness.test_spec.test_spec import make_test_spec; assert MAP_REPO_TO_PARSER"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install", action="store_true")
    args = parser.parse_args()
    if sys.version_info[:2] != (3, 12):
        raise ValueError("requires the study Python 3.12")
    RUNTIME.mkdir(exist_ok=True)
    env = RUNTIME / "parser"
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
    with tempfile.TemporaryDirectory(dir=RUNTIME) as name:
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
        target = ROOT / "datasets/harbor-verified/_src/parser.tar.gz"
        target.parent.mkdir(parents=True, exist_ok=True)
        (root / "parser.tar.gz").replace(target)


if __name__ == "__main__":
    main()
