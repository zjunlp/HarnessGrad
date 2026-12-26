"""Install a pinned Oh My Pi GitHub Release."""
from __future__ import annotations

from importlib import import_module
import os
from pathlib import Path
import shutil
from urllib.request import urlopen

from harnessgrad.execution.python_runtime.python_artifacts import digest
from tools.harness_setup.native_release import install_native_release, probe_version

TEMPLATE = Path(__file__).resolve().parents[2] / "base_harness/oh-my-pi"
omp_runtime = import_module("base_harness.oh-my-pi.omp_runtime")
RELEASES = omp_runtime.RELEASES
UPSTREAM = "can1357/oh-my-pi"


def _download(version: str, asset: str, expected: str, instance: Path) -> None:
    payload = instance / "omp"
    payload.mkdir()
    binary = payload / "omp"
    url = f"https://github.com/{UPSTREAM}/releases/download/v{version}/{asset}"
    with urlopen(url, timeout=90) as response, binary.open("wb") as output:
        shutil.copyfileobj(response, output)
    if digest(binary) != expected:
        raise ValueError(f"Oh My Pi executable SHA-256 mismatch: {asset}")
    binary.chmod(0o700)


def _probe(record: dict) -> None:
    def environment(task: Path) -> dict[str, str]:
        return {"HOME": str(task), "PATH": os.defpath, "PI_CODING_AGENT_DIR": str(task / "agent"),
                "PI_OFFLINE": "1"}

    probe_version(record, template=TEMPLATE, argv=[*record["argv"], "--version"],
                  expected=f"omp/{record['version']}", environment=environment)


def install(version: str, root: Path, *, mode: str | None = None, runtime_only: bool = False,
            offline: bool = False) -> Path:
    if mode not in (None, "fixed"):
        raise ValueError("Oh My Pi only supports fixed mode")
    return install_native_release(version, root, template=TEMPLATE, runtime=omp_runtime,
                                  repository=UPSTREAM, payload_name="omp", hash_field="asset_sha256", download=_download,
                                  probe=_probe, runtime_only=runtime_only, offline=offline,
                                  delegation_sources=(TEMPLATE.parent / "pi/task_support.py",))
