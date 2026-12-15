"""Cache the Terminal-Bench verifier installer and its requested Python versions."""

import argparse
import os
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4] / "runtimes/tb-verifier"
PYTHONS = ("3.11.15", "3.12.13", "3.13.9")


def pack(install):
    ROOT.mkdir(parents=True, exist_ok=True)
    uv = ROOT / "bin/uv"
    if install:
        if not uv.exists():
            subprocess.run(["uv", "pip", "install", "--target", ROOT, "uv==0.9.5"], check=True)
        subprocess.run(
            ["uv", "python", "install", "--install-dir", ROOT / "python", "--no-bin", *PYTHONS],
            check=True,
        )
    if subprocess.check_output([uv, "--version"], text=True).split()[1] != "0.9.5":
        raise ValueError("Expected uv 0.9.5")
    for version in PYTHONS:
        minor = version.rsplit(".", 1)[0]
        folder = f"python/cpython-{version}-linux-x86_64-gnu"
        with tempfile.TemporaryDirectory(dir=ROOT) as temp:
            archive = Path(temp) / f"uv-{minor}.tar.gz"
            subprocess.run(
                ["tar", "-czf", archive, "bin/uv", "bin/uvx", folder],
                cwd=ROOT,
                check=True,
                env={**os.environ, "GZIP": "-1"},
            )
            archive.replace(ROOT / archive.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install", action="store_true")
    pack(parser.parse_args().install)
