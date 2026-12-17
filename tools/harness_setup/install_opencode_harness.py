"""Install OpenCode as candidate-owned Bun source or a standalone release."""
from __future__ import annotations

import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen
import zipfile

from base_harness.opencode import agent, opencode_runtime as runtime
from eval.ckpt.git_state import CHECKPOINT_FILES, checkpoint_file
from eval.ckpt.source_tree import copy_harness
from eval.containers import bun_runtime, sandbox
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest, locked
from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint
from harnessgrad.paths import main_checkout
from tools.harness_setup.native_release import (
    install_native_release, probe_version, release_commit, release_version, warn_unverified,
)


TEMPLATE = Path(__file__).resolve().parents[2] / "base_harness/opencode"
UPSTREAM = "anomalyco/opencode"
RELEASES = runtime.RELEASES
SOURCE_RELEASES = runtime.SOURCE_RELEASES
BUN_VERSION = bun_runtime.MANAGED_BUN_VERSION
BUN_ARCHIVE_SHA256 = "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c"


def _download(url, path, expected=None):
    with urlopen(url, timeout=120) as response, path.open("wb") as output:
        shutil.copyfileobj(response, output)
    actual = digest(path)
    if expected is not None and actual != expected:
        raise ValueError(f"OpenCode asset digest mismatch: {url}")
    return actual


def _fixed_download(version, asset, expected, instance):
    archive = instance / asset
    _download(f"https://github.com/{UPSTREAM}/releases/download/v{version}/{asset}", archive, expected)
    binary = instance / "opencode"
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        if len(members) != 1 or members[0].name != "opencode" or not members[0].isfile():
            raise ValueError("Invalid OpenCode executable archive layout")
        with bundle.extractfile(members[0]) as reader, binary.open("wb") as writer:
            shutil.copyfileobj(reader, writer)
    binary.chmod(0o755)
    archive.unlink()


def _probe_env(task):
    return {"HOME": str(task), "PATH": os.defpath, "CI": "true",
            "XDG_CONFIG_HOME": str(task / "config"), "XDG_DATA_HOME": str(task / "data"),
            "XDG_CACHE_HOME": str(task / "cache"), "XDG_STATE_HOME": str(task / "state"),
            "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1"}


def _fixed_probe(record):
    version = record["version"]
    probe_version(record, template=TEMPLATE, argv=[*record["argv"], "--version"],
                  expected=(version, f"opencode v{version}"), environment=_probe_env)


def _source_archive(version, instance, destination):
    pinned = SOURCE_RELEASES.get(version)
    if pinned:
        commit, expected = pinned
        reference = f"refs/tags/v{version}"
        archive_root = f"opencode-{version}"
    else:
        commit, expected = release_commit(UPSTREAM, version), None
        reference = commit
        archive_root = f"opencode-{commit}"
    archive = instance / "source.tar.gz"
    checksum = _download(f"https://codeload.github.com/{UPSTREAM}/tar.gz/{reference}", archive, expected)
    with tarfile.open(archive, "r:gz") as bundle:
        members = bundle.getmembers()
        if any(PurePosixPath(member.name).parts[:1] != (archive_root,)
               or ".." in PurePosixPath(member.name).parts for member in members):
            raise ValueError("Invalid OpenCode source archive layout")
        bundle.extractall(instance, members=members, filter="data")
    (instance / archive_root).rename(destination)
    archive.unlink()
    # Portable candidate checkpoints contain regular files and directories.
    for path in sorted(destination.rglob("*"), reverse=True):
        if path.is_symlink():
            target = path.resolve(strict=True)
            if not target.is_relative_to(destination) or not target.is_file():
                raise ValueError(f"Invalid OpenCode source link: {path.relative_to(destination)}")
            path.unlink()
            shutil.copy2(target, path)
        elif path.is_dir() and not any(path.iterdir()):
            path.rmdir()
    return {"version": version, "release_commit": commit,
            "source_archive_sha256": checksum, "verified": pinned is not None}


def _provision_bun(installation, source):
    installation.mkdir()
    cache = installation / "cache"
    cache.mkdir()
    binary = installation / "bun"
    archive = installation / "bun.zip"
    url = f"https://github.com/oven-sh/bun/releases/download/bun-v{BUN_VERSION}/bun-linux-x64.zip"
    _download(url, archive, BUN_ARCHIVE_SHA256)
    with zipfile.ZipFile(archive) as bundle:
        with bundle.open("bun-linux-x64/bun") as reader, binary.open("wb") as writer:
            shutil.copyfileobj(reader, writer)
    archive.unlink()
    if digest(binary) != bun_runtime.MANAGED_BUN_SHA256:
        raise ValueError("Bun executable digest does not match its pinned version")
    binary.chmod(0o755)
    with tempfile.TemporaryDirectory(prefix="hg-bun-fetch-") as home:
        env = {"HOME": home, "PATH": os.defpath, "CI": "true", "BUN_INSTALL_CACHE_DIR": str(cache)}
        for name in ("HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE"):
            if name in os.environ:
                env[name] = os.environ[name]
        result = subprocess.run([str(binary), "--config=/dev/null", "--no-env-file", "pm", "fetch"],
                                cwd=source, env=env, capture_output=True, text=True,
                                encoding="utf-8", errors="replace", timeout=900)
        if result.returncode:
            raise ValueError(f"OpenCode dependency fetch failed: {result.stderr[-2000:]}")


def _editable_probe(seed, version):
    with tempfile.TemporaryDirectory(prefix="hg-opencode-source-probe-") as temporary:
        root = Path(temporary)
        harness = root / "harness"
        copy_harness(seed, harness)
        prepared = bun_runtime.configure(harness)
        work, task = root / "work", root / "task"
        work.mkdir()
        task.mkdir()
        state = task / ".opencode-state"
        state.mkdir()
        spec = prepared["identity"]["declaration"]
        argv = [prepared["execution_binary"], str(harness / spec["source"] / spec["entrypoint"])]
        env = _probe_env(task)
        agent.source_environment(env, version, argv[-1], state)
        result = sandbox.run([*argv, "--version"], platform=TEMPLATE.parents[1], work_root=work,
                             task_dir=task, repo=harness, env=env, cwd=task, timeout_s=45,
                             network="none", platform_interpreter=False,
                             runtime_paths=tuple(map(Path, prepared["runtime_paths"])))
        if result.returncode or result.stdout.strip() not in (version, f"opencode v{version}"):
            raise ValueError(f"OpenCode editable version probe failed: {(result.stderr or result.stdout)[-1800:]}")


def _record_checkpoint_files(seed, manifest):
    # Release files are already tracked upstream, even when its ignore rules match them.
    files = ((path.relative_to(seed).as_posix()) for path in (seed / "opencode").rglob("*")
             if path.is_file())
    manifest[CHECKPOINT_FILES] = sorted(name for name in files if checkpoint_file(name))
    atomic_json(seed / "harness.json", manifest)


def _bind_source(seed, spec, source_record):
    manifest = json.loads((seed / "harness.json").read_text())
    manifest.update(runtime=spec, **{runtime.SOURCE_RECORD: source_record})
    manifest["components"]["delegation"].append("opencode")
    _record_checkpoint_files(seed, manifest)
    runtime.source_identity(seed, manifest)


def _refresh_editable(release, receipt_path, version, template_sha):
    receipt = json.loads(receipt_path.read_text())
    name = receipt.get("instance")
    seed_name = receipt.get("seed", "seed")
    if (not isinstance(name, str) or not re.fullmatch(r"install-[A-Za-z0-9_-]+", name)
            or not isinstance(seed_name, str)
            or not re.fullmatch(r"seed|harness(?:-[0-9a-f]{64})?", seed_name)):
        raise ValueError("Invalid OpenCode editable instance or seed")
    instance = release / name
    seed = instance / "seed"
    legacy = instance / "harness"
    installed = instance / seed_name
    if installed == seed and not os.path.lexists(seed):
        installed = legacy

    current_template = receipt.get("template_sha256") == template_sha
    try:
        if (installed.resolve() != installed
                or receipt.get("source_sha256") != source_fingerprint(installed)):
            raise ValueError("OpenCode editable seed changed after installation")
        manifest = json.loads((installed / "harness.json").read_text())
        source_record = runtime.source_identity(installed, manifest)
        if source_record["version"] != version:
            raise ValueError("OpenCode editable seed has a different release")
        bun_runtime.identity(installed)
    except (OSError, KeyError, ValueError):
        if current_template:
            raise
        return None
    if current_template and installed != legacy and CHECKPOINT_FILES in manifest:
        return installed

    # Keep existing seed paths valid and reuse the same locked dependency store.
    with tempfile.TemporaryDirectory(prefix=".seed-", dir=instance) as temporary:
        clean = Path(temporary) / "seed"
        copy_harness(installed, clean)
        if source_fingerprint(clean) != receipt["source_sha256"]:
            raise ValueError("OpenCode editable seed changed while copying it")
        if current_template and CHECKPOINT_FILES in manifest:
            clean.rename(seed)
            if seed_name != seed.name:
                atomic_json(receipt_path, {**receipt, "seed": seed.name})
            return seed
        if current_template:
            _record_checkpoint_files(clean, manifest)
        else:
            new_seed = Path(temporary) / "updated"
            shutil.copytree(TEMPLATE, new_seed, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            (clean / "opencode").rename(new_seed / "opencode")
            _bind_source(new_seed, manifest["runtime"], source_record)
            _editable_probe(new_seed, version)
            clean = new_seed
        source_sha = source_fingerprint(clean)
        updated = instance / f"harness-{source_sha}"
        if os.path.lexists(updated):
            if updated.resolve() != updated or source_fingerprint(updated) != source_sha:
                raise ValueError("OpenCode editable seed changed during publication")
        else:
            clean.rename(updated)
        atomic_json(receipt_path, {**receipt, "seed": updated.name, "source_sha256": source_sha,
                                   "template_sha256": template_sha})
        return updated


def _editable(version, root):
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("OpenCode requires Linux x86-64")
    verified = version in SOURCE_RELEASES
    if not verified:
        warn_unverified("OpenCode", version)
    root = root.expanduser().resolve()
    platform_root = TEMPLATE.parents[1]
    forbidden = (platform_root, main_checkout(platform_root), Path("/tmp"), Path("/var/tmp"))
    if any(root.is_relative_to(path) or path.is_relative_to(root) for path in forbidden):
        raise ValueError("choose an installation root outside temporary storage and the platform checkout")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    release = root / "opencode" / version / "x86_64" / "editable"
    template_sha = source_fingerprint(TEMPLATE)
    with locked(root, timeout_s=1800):
        if release.resolve() != release:
            raise ValueError("OpenCode editable installation must belong to the installation root")
        release.mkdir(parents=True, exist_ok=True)
        receipt_path = release / ("installation.json" if verified else runtime.UNVERIFIED_RECEIPT)
        if receipt_path.is_symlink():
            raise ValueError("OpenCode installation receipt must be an owned file")
        if receipt_path.exists():
            seed = _refresh_editable(release, receipt_path, version, template_sha)
            if seed is not None:
                return seed

        instance = Path(tempfile.mkdtemp(prefix="install-", dir=release))
        try:
            seed = instance / "seed"
            shutil.copytree(TEMPLATE, seed, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
            source = seed / "opencode"
            source_record = _source_archive(version, instance, source)
            installation = instance / "bun-runtime"
            _bind_source(seed, runtime.source_spec(str(installation)), source_record)
            _provision_bun(installation, source)
            _editable_probe(seed, version)
            atomic_json(receipt_path, {"instance": instance.name, "source_sha256": source_fingerprint(seed),
                                       "template_sha256": template_sha})
        except BaseException:
            shutil.rmtree(instance)
            raise
        return seed


def install(version: str, root: Path, *, mode: str | None = None, runtime_only: bool = False,
            offline: bool = False) -> Path:
    version = release_version(version)
    runtime.require_v2(version)
    if mode == "editable":
        if offline:
            raise ValueError("OpenCode offline installation requires fixed mode")
        if runtime_only:
            raise ValueError("OpenCode runtime-only installation requires fixed mode")
        return _editable(version, root)
    if mode not in (None, "fixed"):
        raise ValueError(f"Unknown OpenCode installation mode {mode!r}")
    return install_native_release(version, root, template=TEMPLATE, runtime=runtime, repository=UPSTREAM,
                                  payload_name="opencode", hash_field="archive_sha256",
                                  download=_fixed_download, probe=_fixed_probe, runtime_only=runtime_only,
                                  offline=offline)
