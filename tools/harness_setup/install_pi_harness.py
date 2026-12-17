"""Install a pinned Pi source or standalone GitHub Release."""
from __future__ import annotations

import json
import os
from pathlib import Path, PurePosixPath
import platform
import shutil
import tarfile
import tempfile
from urllib.request import urlopen

from base_harness.pi import pi_runtime
from eval.containers import npm_runtime, sandbox
from harnessgrad.execution import node_toolchain
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest, locked
from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint
from harnessgrad.paths import main_checkout
from tools.harness_setup.native_release import (
    install_native_release, probe_version, release_asset_sha256, release_commit, release_version, warn_unverified,
)

TEMPLATE = Path(__file__).resolve().parents[2] / "base_harness/pi"
RELEASES = pi_runtime.RELEASES
UPSTREAM = "earendil-works/pi"


def _extract(version: str, asset: str, expected: str, instance: Path, archive_root: str) -> None:
    archive = instance / asset
    url = f"https://github.com/{UPSTREAM}/releases/download/v{version}/{asset}"
    with urlopen(url, timeout=60) as response, archive.open("wb") as output:
        shutil.copyfileobj(response, output)
    if digest(archive) != expected:
        raise ValueError(f"Pi release archive SHA-256 mismatch: {asset}")
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        if any(PurePosixPath(member.name).parts[:1] != (archive_root,)
               or ".." in PurePosixPath(member.name).parts
               or not (member.isfile() or member.isdir()) for member in members):
            raise ValueError(f"Invalid Pi release archive layout: {asset}")
        bundle.extractall(instance, members=members, filter="data")
    archive.unlink()


def _download(version: str, asset: str, expected: str, instance: Path) -> None:
    _extract(version, asset, expected, instance, "pi")


def _probe_env(task: Path) -> dict[str, str]:
    return {"HOME": str(task), "PATH": os.defpath, "PI_CODING_AGENT_DIR": str(task / "agent"),
            "PI_OFFLINE": "1", "NODE_DISABLE_COMPILE_CACHE": "1"}


def _probe(record: dict) -> None:

    probe_version(record, template=TEMPLATE, argv=[*record["argv"], "--version"],
                  expected=record["version"], environment=_probe_env)


def _probe_editable(harness: Path, record: dict) -> None:
    with tempfile.TemporaryDirectory(prefix="hg-pi-source-probe-") as temporary:
        work = Path(temporary) / "work"
        task = Path(temporary) / "task"
        work.mkdir()
        task.mkdir()
        overlays = npm_runtime.overlays(harness)
        try:
            result = sandbox.run([*record["argv"], "--version"], platform=TEMPLATE.parents[1],
                                 work_root=work, task_dir=task, repo=harness, env=_probe_env(task),
                                 cwd=task, timeout_s=30, network="none", platform_interpreter=False,
                                 runtime_paths=tuple(map(Path, record["runtime_paths"])),
                                 package_overlays=overlays)
            if result.returncode or result.stdout.strip() != record["version"]:
                raise ValueError(f"Pi editable version probe failed: {(result.stderr or result.stdout)[-2400:]}")
        finally:
            for _, target in overlays:
                target.rmdir()


def _editable(version: str, root: Path, provision_node) -> Path:
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("Pi editable installation currently supports Linux x86-64")
    version = release_version(version)
    verified = version in pi_runtime.SOURCE_RELEASES
    if not verified:
        warn_unverified("Pi", version)
    archive_root = f"pi-{version}"
    archive = f"{archive_root}-source.tar.gz"
    template_sha = source_fingerprint(TEMPLATE)
    root = root.expanduser().resolve()
    platform_root = TEMPLATE.parents[1]
    forbidden = (platform_root, main_checkout(platform_root), Path("/tmp"), Path("/var/tmp"))
    if any(root.is_relative_to(path) or path.is_relative_to(root) for path in forbidden):
        raise ValueError("choose an installation root outside temporary storage and the platform checkout")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    release = root / "pi" / version / "x86_64" / "editable"
    with locked(root, timeout_s=1800):
        if release.resolve() != release:
            raise ValueError("Pi editable installation must belong to the installation root")
        release.mkdir(parents=True, exist_ok=True)
        toolchain = node_toolchain.DEFAULT
        receipt = release / ("installation.json" if verified else pi_runtime.UNVERIFIED_RECEIPT)
        if receipt.is_symlink():
            raise ValueError("Pi editable installation receipt must be an owned file")
        saved = {}
        if receipt.exists():
            saved = json.loads(receipt.read_text())
            name = saved.get("instance")
            if not isinstance(name, str) or not name.startswith("install-") or Path(name).name != name:
                raise ValueError("Invalid Pi editable installation receipt")
            harness = release / name / "harness"
            if harness.resolve() != harness or saved.get("source_sha256") != source_fingerprint(harness):
                raise ValueError("Pi editable seed changed after installation")
            manifest = json.loads((harness / "harness.json").read_text())
            installed = pi_runtime.editable(harness, manifest)
            if installed["version"] != version or Path(installed["runtime_paths"][0]).parent != root:
                raise ValueError("Pi editable seed differs from its installation location")
            installed_toolchain = node_toolchain.recorded(installed["node_version"], installed["npm_version"])
            # Keep the registered seed and its bound toolchain across default Node upgrades.
            if saved.get("template_sha256") == template_sha or installed_toolchain != toolchain:
                try:
                    npm_runtime.identity(harness)
                except npm_runtime.DependenciesMissing:
                    npm_runtime.prepare(harness, downloads=True)
                    npm_runtime.identity(harness)
                return harness

        node = provision_node(root)
        node_receipt = json.loads((node / ".harnessgrad-node.json").read_text())
        if verified:
            commit, sha = pi_runtime.SOURCE_RELEASES[version]
        elif saved:
            commit, sha = (saved["release"][key] for key in ("release_commit", "source_archive_sha256"))
        else:
            sha = release_asset_sha256(UPSTREAM, version, archive)
            commit = release_commit(UPSTREAM, version)
        release_info = {"release_commit": commit, "source_archive_sha256": sha}
        if not verified:
            release_info["verified"] = False
        instance = Path(tempfile.mkdtemp(prefix="install-", dir=release))
        try:
            _extract(version, archive, sha, instance, archive_root)
            harness = instance / "harness"
            shutil.copytree(TEMPLATE, harness, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            source = harness / "pi"
            (instance / archive_root).rename(source)
            # The release includes offline model metadata ignored by upstream Git.
            # Track it in H0 so checkout and replay require no regeneration or network.
            ignore = source / ".gitignore"
            if ignore.is_file():
                ignore.write_text(ignore.read_text().replace("packages/ai/src/providers/data/\n", ""))
            manifest_path = harness / "harness.json"
            manifest = json.loads(manifest_path.read_text())
            manifest.update({"runtime": {"kind": "npm", "source": "pi"}, "runtime_paths": [str(node)],
                             pi_runtime.RECORD: {
                                 "schema": pi_runtime.EDITABLE_SCHEMA, "version": version,
                                 **release_info,
                                 "node_version": toolchain.node_version, "npm_version": toolchain.npm_version,
                                 "node_sha256": node_receipt["node_sha256"], "npm_sha256": node_receipt["npm_sha256"],
                             }})
            manifest["components"]["delegation"].append("pi")
            atomic_json(manifest_path, manifest)
            npm_runtime.prepare(harness, downloads=True)
            _probe_editable(harness, pi_runtime.editable(harness, manifest))
            source_sha = source_fingerprint(harness)
        except BaseException:
            shutil.rmtree(instance)
            raise
        atomic_json(receipt, {"instance": instance.name, "source_sha256": source_sha,
                              "template_sha256": template_sha, **({"release": release_info} if not verified else {})})
        return harness


def install(version: str, root: Path, *, mode: str | None = None, provision_node=None,
            runtime_only: bool = False, offline: bool = False) -> Path:
    if mode == "editable":
        if offline:
            raise ValueError("Pi offline installation requires fixed mode")
        if runtime_only:
            raise ValueError("Pi runtime-only installation requires fixed mode")
        if provision_node is None:
            raise ValueError("Pi editable installation requires a Node.js toolchain")
        return _editable(version, root, provision_node)
    if mode not in (None, "fixed"):
        raise ValueError(f"Unknown Pi installation mode {mode!r}")
    return install_native_release(version, root, template=TEMPLATE, runtime=pi_runtime,
                                  repository=UPSTREAM, payload_name="pi", hash_field="archive_sha256",
                                  download=_download, probe=_probe, runtime_only=runtime_only, offline=offline)
