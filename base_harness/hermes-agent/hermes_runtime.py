"""Hermes launcher and validation of fixed source snapshots."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import platform
import re
import stat

RECORD = "_hermes_runtime"
FIXED_SCHEMA = 2
RELEASES = {
    "0.23.4": "8fc0374447313e276f6b9a2764bfc750190c966a",
    "0.23.6": "a6d60eda2aa6d0bf59189a79647ca8e35600a141",
    "1.0.0": "2e0157dd930767521e3f9ed1a7f61a7b59a0576d",
    "1.0.1": "1432f26bd6df5474ce36fb3c77acf4555de283c7",
    "1.0.2": "750c82d8c6ea29fe0d431cd71d4baef86692eb64",
    "1.0.4": "3158e0779add50282a6fa69e16e4eb2a26a9a623",
    "1.0.6": "bfc3c81caa2837c53baa6930c3c9a458b1c0acc0",
}
RELEASE_VERSION = re.compile(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?")
PYTHON = "3.14.10"
BOOTSTRAP = (
    "import runpy,sys; sys.path.insert(0,sys.argv.pop(1)); "
    "runpy.run_module('hermes_cli.main',run_name='__main__',alter_sys=True)"
)


def _release_stamp(source):
    stamp = json.loads((source / "install-stamp.json").read_text())
    version, commit = stamp["baseVersion"], stamp["commit"]
    if stamp.get("verified") is False:
        valid = (isinstance(version, str) and RELEASE_VERSION.fullmatch(version)
                 and stamp.get("displayVersion") == version
                 and isinstance(commit, str) and re.fullmatch(r"[0-9a-f]{40}", commit))
    else:
        valid = isinstance(version, str) and version in RELEASES and RELEASES[version] == commit
    if not valid:
        raise ValueError("Invalid Hermes candidate release stamp")
    return stamp


def candidate_launch(source, python):
    if not (source / "hermes_cli/main.py").is_file():
        raise ValueError("Prepare a candidate with harnessgrad harness install hermes-agent")
    version = _release_stamp(source)["baseVersion"]
    return [str(python), "-I", "-B", "-c", BOOTSTRAP, str(source)], version


def launch(harness, python):
    manifest = json.loads((harness / "harness.json").read_text())
    if RECORD in manifest:
        record = manifest[RECORD]
        return record["argv"], record["version"]
    return candidate_launch(harness / "hermes", python)


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def inventory(root, *, read_only=False):
    """Fingerprint owned paths and file bytes without following directory links."""
    rows = []
    if read_only and root.stat().st_mode & 0o222:
        raise ValueError("Hermes fixed source must be read-only")

    def fail(error):
        raise error

    for directory, folders, files in os.walk(root, followlinks=False, onerror=fail):
        folders.sort()
        for filename in sorted(folders + files):
            path = Path(directory) / filename
            mode = path.lstat().st_mode
            if read_only and not stat.S_ISLNK(mode) and mode & 0o222:
                raise ValueError(f"Hermes fixed source is writable: {path}")
            if stat.S_ISLNK(mode):
                target = path.resolve(strict=True)
                if not target.is_relative_to(root):
                    raise ValueError(f"Hermes runtime link escapes its binding: {path}")
                link = os.readlink(path)
                value = ["link", target.relative_to(root).as_posix(),
                         None if Path(link).is_absolute() else link]
            elif stat.S_ISREG(mode):
                value = ["file", digest(path)]
            elif stat.S_ISDIR(mode):
                value = ["directory"]
            else:
                raise ValueError(f"Unsupported Hermes runtime file: {path}")
            rows.append([path.relative_to(root).as_posix(), stat.S_IMODE(mode), value])
    return hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()


def dependency_key(source):
    """The lock and project declaration select a reusable Python environment."""
    pins = [PYTHON, digest(source / "uv.lock"), digest(source / "pyproject.toml")]
    return hashlib.sha256(json.dumps(pins).encode()).hexdigest()


def require_fixed_storage(path):
    if path.is_relative_to("/tmp") or path.is_relative_to(Path("/tmp").resolve()):
        raise ValueError("Install Hermes fixed source outside /tmp, which the sandbox hides")


def fixed_installation(source, artifact, version, *, forbidden=()):
    machine = platform.machine()
    if platform.system() != "Linux" or machine != "x86_64":
        raise ValueError("Hermes Agent installation requires Linux x86-64")
    if (len(source.parts) < 7 or source.parts[-6:-2] != ("hermes-agent", version, machine, "fixed")
            or source.name != "source"):
        raise ValueError("Invalid Hermes fixed source layout")
    require_fixed_storage(source)
    blocked = (*forbidden, Path("/usr"), Path("/etc"), Path("/proc"), Path("/sys"), Path("/dev"),
               Path("/run"), Path.home() / ".config", Path.home() / ".ssh", Path.home() / ".hermes")
    if (not source.is_absolute() or source.resolve(strict=True) != source
            or any(char in str(source) for char in (",", "\n", "\r"))
            or any(source.is_relative_to(path.resolve()) or path.resolve().is_relative_to(source)
                   for path in blocked)):
        raise ValueError("Hermes fixed source needs dedicated physical storage")
    source_sha = inventory(source, read_only=True)
    argv, stamped_version = candidate_launch(source, artifact["python"])
    if source_sha != source.parent.name or stamped_version != version:
        raise ValueError("Hermes fixed source differs from its installed release")
    stamp = _release_stamp(source)
    return {"schema": FIXED_SCHEMA, "version": version, "architecture": machine, "python": PYTHON,
            "release_commit": stamp["commit"], "source_sha256": source_sha, "artifact": artifact,
            "argv": argv, "runtime_paths": [str(source), *artifact["runtime_paths"]], "cacheable": True,
            **({"verified": False} if stamp.get("verified") is False else {})}


def installation(source, environment, version, *, forbidden=()):
    machine = platform.machine()
    if version not in RELEASES or platform.system() != "Linux" or machine != "x86_64":
        raise ValueError("Hermes Agent installation requires a supported release on Linux x86-64")
    if len(source.parents) < 5 or len(environment.parents) < 3:
        raise ValueError("Invalid Hermes source and environment layout")
    base = source.parents[2]
    if (source.name != "source" or source.parents[1].name != "snapshots"
            or base.name != machine or base.parent.name != version or base.parents[1].name != "hermes-agent"
            or environment.name != "runtime" or not environment.parent.name.startswith("install-")
            or environment.parents[2] != base / "environments"):
        raise ValueError("Invalid Hermes source and environment layout")
    blocked = (*forbidden, Path("/tmp"), Path("/var/tmp"), Path("/usr"), Path("/etc"),
               Path("/proc"), Path("/sys"), Path("/dev"), Path("/run"),
               Path.home() / ".config", Path.home() / ".ssh", Path.home() / ".hermes")
    for root in (source, environment):
        if (not root.is_absolute() or root.resolve(strict=True) != root
                or any(char in str(root) for char in (",", "\n", "\r"))
                or any(root.is_relative_to(path.resolve()) or path.resolve().is_relative_to(root) for path in blocked)):
            raise ValueError("Hermes runtime needs dedicated physical storage")

    source_sha = inventory(source)
    if source_sha != source.parent.name or environment.parents[1].name != dependency_key(source):
        raise ValueError("Hermes source snapshot or Python dependency binding changed")
    stamp = json.loads((source / "install-stamp.json").read_text())
    commit = stamp["commit"]
    if (stamp.get("baseVersion") != version or stamp.get("displayVersion") != version
            or not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit)):
        raise ValueError("Invalid Hermes source version stamp")
    python = environment / "venv/bin/python"
    if not python.resolve(strict=True).is_relative_to(environment) or not os.access(python, os.X_OK):
        raise ValueError("Hermes Python interpreter is outside the frozen environment")
    return {"schema": 1, "version": version, "architecture": machine, "python": PYTHON,
            "release_commit": RELEASES[version], "source_commit": commit, "source_sha256": source_sha,
            "lock_sha256": digest(source / "uv.lock"), "environment_sha256": inventory(environment),
            "argv": [str(python), "-I", "-B", "-c", BOOTSTRAP, str(source)],
            "runtime_paths": [str(source), str(environment)], "cacheable": True}


def resolve(harness, _env, *, forbidden=()):
    """Recheck a fixed binding, including the original format for recorded runs."""
    manifest = json.loads((harness / "harness.json").read_text())
    record = manifest.get(RECORD)
    if not isinstance(record, dict):
        raise ValueError("Prepare a copy with harnessgrad harness install hermes-agent")
    paths, version = record.get("runtime_paths"), record.get("version")
    if (not isinstance(paths, list) or len(paths) < 2 or not all(isinstance(path, str) for path in paths)
            or manifest.get("runtime_paths") != paths or not isinstance(version, str)):
        raise ValueError("Invalid Hermes runtime binding")
    if record.get("schema") == FIXED_SCHEMA and not manifest.get("runtime"):
        expected = fixed_installation(Path(paths[0]), record["artifact"], version, forbidden=(*forbidden, harness))
    elif record.get("schema") == 1 and len(paths) == 2:
        expected = installation(Path(paths[0]), Path(paths[1]), version, forbidden=(*forbidden, harness))
    else:
        raise ValueError("Invalid Hermes runtime binding")
    if expected != record:
        raise ValueError("Hermes runtime changed after preparation")
    return record
