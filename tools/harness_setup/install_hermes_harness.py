"""Prepare a Hermes release as candidate source or a fixed runtime."""
from __future__ import annotations

from importlib import import_module
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib

from eval.ckpt.git_state import CHECKPOINT_FILES, checkpoint_file
from eval.containers import sandbox
from harnessgrad.execution.python_runtime import python_harness_runtime
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, freeze, locked, remove_instance
from harnessgrad.paths import main_checkout
from tools.harness_setup.native_release import release_version, warn_unverified

ROOT = Path(__file__).resolve().parents[2]
TEMPLATE = ROOT / "base_harness/hermes-agent"
UPSTREAM = "https://github.com/NousResearch/hermes-agent.git"
hermes_runtime = import_module("base_harness.hermes-agent.hermes_runtime")
RELEASES = hermes_runtime.RELEASES
VERIFIED_REQUIREMENTS = {
    "0.23.4": "requirements.lock",
    "0.23.6": "requirements-0.23.6.lock",
    "1.0.0": "requirements-1.0.0.lock",
    "1.0.1": "requirements-1.0.0.lock",
    "1.0.2": "requirements-1.0.0.lock",
    "1.0.4": "requirements-1.0.0.lock",
}
VERIFIED_OVERRIDES = {
    "1.0.0": ["cryptography", "pillow"],
    "1.0.1": ["cryptography", "pillow"],
    "1.0.2": ["cryptography", "pillow"],
    "1.0.4": ["cryptography", "pillow"],
}

# These trees belong to upstream CI, evaluation, docs, or desktop/mobile builds.
# The headless Python packages and their runtime data stay in the candidate.
OMIT = (".github", "apps", "contributors", "evals", "tests", "tests-js", "website")


def _git(directory, *argv):
    env = {key: value for key, value in os.environ.items()
           if key not in {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"}}
    env["GIT_TERMINAL_PROMPT"] = "0"
    return subprocess.check_output(["git", "-C", str(directory), *argv], env=env, timeout=600)


def _repository(release, version, pin):
    repository = release / "source.git"
    if repository.resolve() != repository or repository.is_symlink():
        raise ValueError("Hermes Git cache must belong to this installation root")
    if not repository.exists():
        _git(release, "init", "--bare", "--quiet", str(repository))
    if _git(repository, "rev-parse", "--is-bare-repository").strip() != b"true":
        raise ValueError("Hermes source cache must be a bare Git repository")
    tag = f"v{version}"
    ref = f"refs/tags/{tag}"
    if not _git(repository, "tag", "--list", tag).strip():
        _git(repository, "-c", "http.version=HTTP/1.1", "fetch", "--depth", "1", UPSTREAM, f"{ref}:{ref}")
    commit = _git(repository, "rev-parse", f"{ref}^{{commit}}").decode().strip()
    if pin is not None and commit != pin:
        raise ValueError("Hermes release tag differs from the pinned Git commit")
    return repository, commit


def _export(repository, source, archive, version, commit, *, verified=True):
    _git(repository, "archive", "--format=tar", f"--output={archive}", commit, "--", ".",
         *(f":(exclude,top){name}" for name in OMIT))
    source.mkdir()
    with tarfile.open(archive, "r:") as exported:
        files = [member.name for member in exported.getmembers()
                 if member.isfile() and checkpoint_file(member.name)]
        exported.extractall(source, filter="data")
    archive.unlink()
    atomic_json(source / "install-stamp.json", {
        "baseVersion": version, "displayVersion": version, "commit": commit,
        "source": "build", "distance": 0, "updateMechanism": "external",
        **({} if verified else {"verified": False}),
    })
    return sorted(f"hermes/{name}" for name in {*files, "install-stamp.json"})


def _provision_python():
    uv = shutil.which("uv")
    if uv is None:
        raise ValueError("Hermes Agent source installation requires uv")
    subprocess.run([uv, "--no-config", "--no-progress", "python", "install", "--no-bin", hermes_runtime.PYTHON],
                   check=True, timeout=900, stdout=sys.stderr)
    return Path(uv).resolve(strict=True)


def _prepare_python(harness):
    _provision_python()
    return python_harness_runtime.prepare(harness, python=hermes_runtime.PYTHON,
                                         allow_downloads=True, timeout_s=900)["identity"]["artifact"]


def _export_requirements(source, uv):
    with tempfile.TemporaryDirectory(prefix="hg-hermes-lock-") as directory:
        root = Path(directory)
        work, task = root / "work", root / "task"
        work.mkdir()
        task.mkdir()
        result = sandbox.run(
            [str(uv), "--no-config", "--offline", "--no-python-downloads", "export", "--project", str(source),
             "--frozen", "--no-default-groups", "--no-emit-project", "--no-hashes", "--no-header", "--no-annotate"],
            platform=ROOT, work_root=work, task_dir=task, repo=source, cwd=task,
            env={"HOME": str(task), "PATH": os.defpath}, runtime_paths=(uv,),
            network="none", platform_interpreter=False, timeout_s=60)
    if result.returncode:
        raise ValueError(f"Unable to export Hermes uv.lock: {(result.stderr or result.stdout)[-1500:]}")
    return result.stdout


def _release_dependencies(harness):
    source = harness / "hermes"
    lock = tomllib.loads((source / "uv.lock").read_text())
    registry = {(p["name"], p["version"]) for p in lock["package"]
                if p["source"].get("registry", "").rstrip("/") == "https://pypi.org/simple"}
    uv = _provision_python()
    requirements = _export_requirements(source, uv).encode()
    pins = python_harness_runtime.select_locked_requirements(
        harness, requirements, python=hermes_runtime.PYTHON)
    if not pins or not set(pins.items()) <= registry:
        raise ValueError("Selected Hermes dependencies must be exact public registry pins from upstream uv.lock")
    overrides = sorted({entry["name"] for entry in lock.get("manifest", {}).get("overrides", [])
                        if entry["name"] in pins and entry.get("specifier") == f"=={pins[entry['name']]}"})
    manifest_path = harness / "harness.json"
    manifest = json.loads(manifest_path.read_text())
    manifest["runtime"].pop("overrides", None)
    if overrides:
        manifest["runtime"]["overrides"] = overrides
    (harness / "requirements.lock").write_text(
        "# Derived from the selected Hermes release uv.lock.\n"
        + "".join(f"{name}=={version}\n" for name, version in sorted(pins.items())))
    atomic_json(manifest_path, manifest)


def _probe(harness, artifact):
    argv, version = hermes_runtime.launch(harness, artifact["python"])
    manifest = json.loads((harness / "harness.json").read_text())
    paths = manifest["runtime_paths"] or artifact["runtime_paths"]
    with tempfile.TemporaryDirectory(prefix="hg-hermes-probe-") as directory:
        root = Path(directory)
        work, task = root / "work", root / "task"
        work.mkdir()
        task.mkdir()
        result = sandbox.run([*argv, "--version"], platform=ROOT, work_root=work, task_dir=task,
                             repo=harness, cwd=task, env={"HOME": str(task), "PATH": os.defpath,
                                                         "HERMES_HOME": str(task / ".hermes")},
                             timeout_s=30, runtime_paths=tuple(map(Path, paths)),
                             platform_interpreter=False, network="none")
        if result.returncode or not result.stdout.startswith(f"Hermes Agent v{version} "):
            raise ValueError(f"Hermes version probe failed: {(result.stderr or result.stdout)[-1200:]}")


def _bind_fixed(harness, fixed, artifact, version, forbidden, *, verified=True):
    manifest_path = harness / "harness.json"
    manifest = json.loads(manifest_path.read_text())
    source = harness.parent / "fixed-source" / "source"
    source.parent.mkdir()
    (harness / "hermes").rename(source)
    if not verified or VERIFIED_REQUIREMENTS[version] != "requirements.lock":
        declaration = source / "harness.json"
        lock = source / manifest["runtime"]["requirements"]
        if any(path.exists() or path.is_symlink() for path in (declaration, lock)):
            raise ValueError("Hermes release collides with fixed dependency binding files")
        atomic_json(declaration, {"entrypoint": "hermes_cli/main.py", "runtime": manifest["runtime"]})
        shutil.copyfile(harness / "requirements.lock", lock)
    freeze(source)
    source_sha = hermes_runtime.inventory(source, read_only=True)
    published = fixed / source_sha / "source"
    if published.resolve() != published:
        raise ValueError("Hermes fixed source must belong to the installation store")
    if not published.exists():
        fixed.mkdir(parents=True, exist_ok=True)
        source.parent.rename(published.parent)
    record = hermes_runtime.fixed_installation(published, artifact, version, forbidden=forbidden)
    if source.exists():
        remove_instance(source.parent)
    manifest.pop("runtime")
    (harness / "requirements.lock").unlink()
    manifest["components"]["reliability"].remove("requirements.lock")
    manifest.update(runtime_paths=record["runtime_paths"], **{hermes_runtime.RECORD: record})
    atomic_json(manifest_path, manifest)


def install(version, root, *, mode="editable"):
    if mode not in ("editable", "fixed"):
        raise ValueError("Hermes installation mode must be editable or fixed")
    version = release_version(version)
    machine = platform.machine()
    if platform.system() != "Linux" or machine != "x86_64":
        raise ValueError("Hermes Agent installation requires Linux x86-64")
    root = root.expanduser().resolve()
    if mode == "fixed":
        hermes_runtime.require_fixed_storage(root)
    pin = RELEASES.get(version)
    verified = pin is not None
    if not verified:
        warn_unverified("Hermes Agent", version)
    forbidden = (ROOT, main_checkout(ROOT))
    if any(root.is_relative_to(path) or path.is_relative_to(root) for path in forbidden):
        raise ValueError("Choose an installation root outside the platform checkout")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    release = root / "hermes-agent" / version
    seeds = release / machine / "seeds"
    with locked(root, timeout_s=1800):
        if seeds.resolve() != seeds:
            raise ValueError("Hermes source storage must belong to the installation root")
        seeds.mkdir(parents=True, exist_ok=True)
        repository, commit = _repository(release, version, pin)
        artifact = None
        with tempfile.TemporaryDirectory(prefix=".prepare-", dir=seeds) as directory:
            stage = Path(directory)
            prepared = stage / "harness"
            shutil.copytree(TEMPLATE, prepared, ignore=shutil.ignore_patterns(
                "__pycache__", "*.pyc", "requirements-*.lock"))
            files = _export(repository, prepared / "hermes", stage / "source.tar", version, commit, verified=verified)
            if verified:
                requirements = VERIFIED_REQUIREMENTS[version]
                if requirements != "requirements.lock":
                    shutil.copyfile(TEMPLATE / requirements, prepared / "requirements.lock")
                if version in VERIFIED_OVERRIDES:
                    manifest_path = prepared / "harness.json"
                    manifest = json.loads(manifest_path.read_text())
                    manifest["runtime"]["overrides"] = VERIFIED_OVERRIDES[version]
                    atomic_json(manifest_path, manifest)
            else:
                _release_dependencies(prepared)
            if mode == "fixed":
                artifact = _prepare_python(prepared)
                _bind_fixed(prepared, seeds.parent / "fixed", artifact, version, forbidden, verified=verified)
            else:
                manifest_path = prepared / "harness.json"
                manifest = json.loads(manifest_path.read_text())
                manifest[CHECKPOINT_FILES] = files
                atomic_json(manifest_path, manifest)
            source_sha = python_harness_runtime.source_fingerprint(prepared)
            harness = seeds / source_sha / "harness"
            if harness.resolve() != harness:
                raise ValueError("Hermes candidate must belong to the installation store")
            if harness.exists():
                if python_harness_runtime.source_fingerprint(harness) != source_sha:
                    raise ValueError("Installed Hermes seed changed. Use a copy for local edits")
                if artifact is None:
                    _prepare_python(harness)
                return harness
            if artifact is None:
                artifact = _prepare_python(prepared)
            _probe(prepared, artifact)
            harness.parent.mkdir(parents=True, exist_ok=True)
            prepared.rename(harness)
        return harness
