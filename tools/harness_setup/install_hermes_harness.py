"""Prepare a Hermes release as candidate source or a fixed runtime."""
from __future__ import annotations

from importlib import import_module
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import tomllib

from eval.ckpt.git_state import CHECKPOINT_FILES, checkpoint_file
from eval.containers import sandbox
from harnessgrad.execution.python_runtime import python_harness_runtime
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, canonical, freeze, locked, remove_instance
from harnessgrad.paths import main_checkout
from tools.harness_setup import portable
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
    "1.0.6": "requirements-1.0.0.lock",
}
VERIFIED_OVERRIDES = {
    "1.0.0": ["cryptography", "pillow"],
    "1.0.1": ["cryptography", "pillow"],
    "1.0.2": ["cryptography", "pillow"],
    "1.0.4": ["cryptography", "pillow"],
    "1.0.6": ["cryptography", "pillow"],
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


def _publish_source(harness, fixed, artifact, version, forbidden):
    manifest_path = harness / "harness.json"
    manifest = json.loads(manifest_path.read_text())
    source = harness.parent / "fixed-source" / "source"
    source.parent.mkdir()
    (harness / "hermes").rename(source)
    # Every new release carries its own declaration, including 0.23.4. An
    # offline machine need not have the original installer template.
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
    return record


def _release_fields(native, source, version):
    entry = source / "hermes_cli/main.py"
    if not entry.is_file() or entry.resolve(strict=True) != entry:
        raise ValueError("Hermes entrypoint must be an owned file")
    return {"name": "hermes-agent", "version": version, "mode": "fixed",
            "entrypoint": entry.relative_to(native).as_posix(), "sha256": hermes_runtime.digest(entry)}


def _runtime_receipt(native, record):
    """Original machine-bound receipt for legacy and unverified installations."""
    fields = _release_fields(native, Path(record["runtime_paths"][0]), record["version"])
    return {"schema": 1, **fields, "verified": record.get("verified") is not False,
            hermes_runtime.RECORD: record}


def _declaration(source):
    # The original 0.23.4 snapshots used the lock shipped with the adapter.
    return source if (source / "harness.json").is_file() else TEMPLATE


def _portable_receipt(native, source, version):
    fields = _release_fields(native, source, version)
    if (source / "harness.json").is_symlink():
        raise ValueError("Hermes dependency declaration must be an owned file")
    spec = python_harness_runtime.descriptor(source)
    if not spec or spec["requirements"] != "requirements.lock":
        raise ValueError("Hermes fixed runtime is missing its managed dependency declaration")
    return portable.seal({
        **fields, "verified": True, "release_commit": RELEASES[version],
        "source_sha256": source.parent.name, "python": hermes_runtime.PYTHON,
        "declaration_sha256": spec["declaration_sha256"],
    }, native, source)


def _local_artifact(source, *, prepare=False):
    """Rebuild missing local dependencies only on an explicit online install."""
    # The fixed source can contain internal links. Only stage its dependency
    # declaration for the managed Python API, which requires a link-free tree.
    with tempfile.TemporaryDirectory(prefix="hg-hermes-deps-") as directory:
        staged = Path(directory)
        spec = json.loads((source / "harness.json").read_bytes())["runtime"]
        atomic_json(staged / "harness.json", {"entrypoint": "main.py", "runtime": spec})
        (staged / "main.py").touch()
        shutil.copyfile(source / "requirements.lock", staged / "requirements.lock")
        try:
            artifact = python_harness_runtime.prepare(staged, build=False)["identity"]["artifact"]
        except python_harness_runtime.RuntimeUnavailable as exc:
            if prepare and isinstance(exc.__cause__, python_harness_runtime.RuntimeNotPrepared):
                artifact = _prepare_python(staged)
            else:
                raise ValueError("Hermes requires prepared local managed Python dependencies "
                                 f"(offline lookup): {exc}") from exc
    # The managed store key selects a Python minor. Hermes pins a patch too.
    manifest = json.loads(Path(artifact["manifest_path"]).read_bytes())
    if manifest["base_python"]["version"].split()[0] != hermes_runtime.PYTHON:
        raise ValueError(f"Hermes requires managed CPython {hermes_runtime.PYTHON}")
    return artifact


def _legacy_record(root, native, version):
    """Recover the binding from the selected pre-runtime.json installation."""
    index = root / ".launchable" / native.name / "hermes-agent/fixed" / f"{version}.json"
    seeds = native / "seeds"
    if index.exists() or index.is_symlink():
        from tools.harness_setup import installation_store
        selected = installation_store.read(root, "hermes-agent", "fixed", version, approved=version in RELEASES)
        if selected.path != seeds / selected.source_sha256 / "harness":
            raise ValueError("Invalid registered Hermes seed")
        candidates = [selected.path]
    else:
        # Older callers installed directly without registering an active adapter.
        if seeds.resolve() != seeds:
            raise ValueError("Hermes source storage must belong to the installation root")
        candidates = seeds.glob("*/harness")
    found = None
    for seed in candidates:
        if not re.fullmatch(r"[0-9a-f]{64}", seed.parent.name):
            continue
        manifest_path = seed / "harness.json"
        if manifest_path.resolve() != manifest_path:
            raise ValueError("Hermes seed must belong to the installation store")
        manifest = json.loads(manifest_path.read_bytes())
        record = manifest.get(hermes_runtime.RECORD)
        if record is None:
            continue  # Editable seed.
        if (python_harness_runtime.source_fingerprint(seed) != seed.parent.name
                or manifest.get("runtime_paths") != record.get("runtime_paths")):
            raise ValueError("Installed Hermes seed changed. Use a copy for local edits")
        if found is not None and found != record:
            raise ValueError("No unique fixed Hermes runtime for the installed seeds")
        found = record
    return found


def _read_fixed(root, native, version, *, portable_only=False, prepare=False):
    path = native / "runtime.json"
    if path.resolve() != path:
        raise ValueError("Hermes runtime receipt must belong to the installation root")
    try:
        receipt = None
        if path.exists():
            receipt = json.loads(path.read_bytes())
            if not isinstance(receipt, dict):
                raise ValueError("Invalid Hermes runtime receipt")
        shared = receipt is not None and receipt.get("schema") == 2
        if portable_only and not shared:
            return None
        if receipt is None:
            record = _legacy_record(root, native, version)
            if record is None:
                return None
        else:
            record = receipt if shared else receipt[hermes_runtime.RECORD]
        sha = record["source_sha256"]
        if not re.fullmatch(r"[0-9a-f]{64}", sha):
            raise ValueError("Invalid Hermes source digest")
        source = native / "fixed" / sha / "source"
        if shared:
            if version not in RELEASES:
                raise ValueError("Portable Hermes runtimes require a verified release")
            if canonical(receipt) != canonical(_portable_receipt(native, source, version)):
                raise ValueError("Hermes fixed runtime differs from its portable receipt")
            artifact = _local_artifact(source, prepare=prepare)
        else:
            artifact = record["artifact"]
        expected = hermes_runtime.fixed_installation(
            source, artifact, version, forbidden=(ROOT, main_checkout(ROOT)))
        if shared:
            if expected.get("verified") is False:
                raise ValueError("Portable Hermes runtimes require a verified release")
            result = receipt
        else:
            result = _runtime_receipt(native, expected)
            if (canonical(record) != canonical(expected) or result["verified"] != (version in RELEASES)
                    or (receipt is not None and canonical(receipt) != canonical(result))):
                raise ValueError("Hermes fixed runtime differs from its receipt")
        python_harness_runtime.admit_external_artifact(source, _declaration(source), expected["artifact"])
        return result, expected
    except (AttributeError, IndexError, KeyError, TypeError) as exc:
        raise ValueError("Invalid Hermes runtime binding") from exc


def read_runtime(root, version):
    """Read and validate the fixed runtime, including legacy installations, without publishing."""
    version = release_version(version)
    root = root.expanduser().resolve()
    native = root / "hermes-agent" / version / platform.machine()
    binding = _read_fixed(root, native, version)
    return binding[0] if binding is not None else None


def _copy_adapter(harness):
    shutil.copytree(TEMPLATE, harness, ignore=shutil.ignore_patterns(
        "__pycache__", "*.pyc", "requirements-*.lock"))


def _bind_adapter(harness, record):
    manifest_path = harness / "harness.json"
    manifest = json.loads(manifest_path.read_text())
    manifest.pop("runtime")
    (harness / "requirements.lock").unlink()
    for lock in harness.glob("requirements-*.lock"):
        lock.unlink()
    manifest["components"]["reliability"].remove("requirements.lock")
    manifest.update(runtime_paths=record["runtime_paths"], **{hermes_runtime.RECORD: record})
    atomic_json(manifest_path, manifest)


def _prepare_release(stage, release, version, pin, *, fixed):
    repository, commit = _repository(release, version, pin)
    harness = stage / "harness"
    if fixed:
        # Stage only the dependency declaration. The adapter can be added independently.
        harness.mkdir()
        runtime = json.loads((TEMPLATE / "harness.json").read_text())["runtime"]
        atomic_json(harness / "harness.json", {"entrypoint": "hermes/hermes_cli/main.py", "runtime": runtime})
    else:
        _copy_adapter(harness)
    files = _export(repository, harness / "hermes", stage / "source.tar", version, commit, verified=pin is not None)
    if pin is not None:
        requirements = VERIFIED_REQUIREMENTS[version]
        if fixed or requirements != "requirements.lock":
            shutil.copyfile(TEMPLATE / requirements, harness / "requirements.lock")
        if version in VERIFIED_OVERRIDES:
            manifest_path = harness / "harness.json"
            manifest = json.loads(manifest_path.read_text())
            manifest["runtime"]["overrides"] = VERIFIED_OVERRIDES[version]
            atomic_json(manifest_path, manifest)
    else:
        _release_dependencies(harness)
    return harness, files


def _install_fixed(root, native, version, pin, forbidden):
    path = native / "runtime.json"
    existing = _read_fixed(root, native, version)
    if existing is not None:
        receipt, record = existing
    else:
        with tempfile.TemporaryDirectory(prefix=".prepare-", dir=native) as directory:
            prepared, _ = _prepare_release(Path(directory), native.parent, version, pin, fixed=True)
            artifact = _prepare_python(prepared)
            record = _publish_source(prepared, native / "fixed", artifact, version, forbidden)
            atomic_json(prepared / "harness.json", {
                hermes_runtime.RECORD: record, "runtime_paths": record["runtime_paths"]})
            _probe(prepared, artifact)
            receipt = (_portable_receipt(native, Path(record["runtime_paths"][0]), version)
                       if pin is not None else _runtime_receipt(native, record))
    if not path.exists():
        atomic_json(path, receipt)
    return receipt, record


def _portable_install(root, receipt, record, *, runtime_only, offline):
    if runtime_only:
        return Path(record["runtime_paths"][0])
    return portable.bind(root, receipt, TEMPLATE, lambda harness: _bind_adapter(harness, record), offline=offline)


def install(version, root, *, mode="fixed", runtime_only=False, offline=False) -> Path:
    """Return the fixed source directory for runtime-only installs, otherwise an adapter seed."""
    if mode not in ("editable", "fixed"):
        raise ValueError("Hermes installation mode must be editable or fixed")
    if runtime_only and mode != "fixed":
        raise ValueError("Hermes runtime-only installation requires fixed mode")
    version = release_version(version)
    machine = platform.machine()
    if platform.system() != "Linux" or machine != "x86_64":
        raise ValueError("Hermes Agent installation requires Linux x86-64")
    root = root.expanduser().resolve()
    if mode == "fixed":
        hermes_runtime.require_fixed_storage(root)
    pin = RELEASES.get(version)
    verified = pin is not None
    if offline and (mode != "fixed" or not verified):
        raise ValueError("Offline Hermes binding requires a verified fixed release")
    if not verified:
        warn_unverified("Hermes Agent", version)
    forbidden = (ROOT, main_checkout(ROOT))
    if any(root.is_relative_to(path) or path.is_relative_to(root) for path in forbidden):
        raise ValueError("Choose an installation root outside the platform checkout")
    release = root / "hermes-agent" / version
    native = release / machine
    if mode == "fixed" and verified:
        # Reuse a sealed runtime without creating even a lock file in its store.
        existing = _read_fixed(root, native, version, portable_only=True, prepare=not offline)
        if existing is not None:
            return _portable_install(root, *existing, runtime_only=runtime_only, offline=offline)
        if offline:
            raise ValueError("Offline Hermes binding requires a verified v2 runtime and sealed adapter template")
    seeds = native / "seeds"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with locked(root, timeout_s=1800):
        if native.resolve() != native:
            raise ValueError("Hermes source storage must belong to the installation root")
        native.mkdir(parents=True, exist_ok=True)
        if mode == "fixed":
            receipt, record = _install_fixed(root, native, version, pin, forbidden)
            if receipt["schema"] == 2:
                return _portable_install(root, receipt, record, runtime_only=runtime_only, offline=False)
            if runtime_only:
                return Path(record["runtime_paths"][0])
        if seeds.resolve() != seeds:
            raise ValueError("Hermes source storage must belong to the installation root")
        seeds.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".prepare-", dir=seeds) as directory:
            stage = Path(directory)
            prepared = stage / "harness"
            if mode == "fixed":
                _copy_adapter(prepared)
                _bind_adapter(prepared, record)
            else:
                prepared, files = _prepare_release(stage, release, version, pin, fixed=False)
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
                if mode == "editable":
                    _prepare_python(harness)
                return harness
            if mode == "editable":
                _probe(prepared, _prepare_python(prepared))
            harness.parent.mkdir(parents=True, exist_ok=True)
            prepared.rename(harness)
        return harness
