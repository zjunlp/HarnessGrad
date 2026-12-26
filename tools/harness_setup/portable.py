"""Shared fixed releases, sealed adapter sources and durable per-host bindings."""
from __future__ import annotations

from collections.abc import Callable
import hashlib
import os
from pathlib import Path
import platform
import shutil
import stat
import tempfile

from harnessgrad.execution.python_runtime.python_artifacts import (
    atomic_json, canonical, digest, locked,
)
from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint
from tools.harness_setup import installation_store as store


def _payload_sha256(root: Path) -> str:
    """Include modes, empty directories and internal relative links, never host paths."""
    store._directory(root)
    result = hashlib.sha256()

    def visit(path):
        info = path.lstat()
        mode = info.st_mode
        if stat.S_ISLNK(mode):
            value = os.readlink(path)
            if os.path.isabs(value) or not path.resolve(strict=True).is_relative_to(root):
                raise ValueError(f"Runtime symlink escapes the installed payload: {path}")
        elif stat.S_ISREG(mode):
            value = digest(path)
        elif stat.S_ISDIR(mode):
            value = None
        else:
            raise ValueError(f"Invalid runtime file: {path}")
        result.update(canonical([path.relative_to(root).as_posix(), mode, value]) + b"\n")
        if stat.S_ISDIR(mode):
            for child in sorted(path.iterdir()):
                visit(child)

    visit(root)
    return result.hexdigest()


def seal(receipt: dict, base: Path, payload: Path) -> dict:
    """The native profile is a strict subset for consumers of the answer CLI."""
    name = receipt["name"]
    if receipt["verified"] is not True or not payload.is_relative_to(base):
        raise ValueError("Portable releases require a verified local payload")
    result = {**receipt, "schema": 2, "platform": platform.system().lower(), "arch": platform.machine(),
              "payload_sha256": _payload_sha256(payload)}
    if name not in {"codex", "pi", "opencode"}:
        return result
    entry = base / receipt["entrypoint"]
    roles = {"executable": entry}
    if name == "codex":
        vendor = entry.parent.parent
        roles.update({"code-mode-host": vendor / "bin/codex-code-mode-host",
                      "rg": vendor / "codex-path/rg", "bwrap": vendor / "codex-resources/bwrap"})
    elif name == "pi":
        roles["package.json"] = entry.parent / "package.json"
    files = []
    for role, path in roles.items():
        # Some older Codex releases have no native customization tools. Keep
        # the experiment adapter usable without advertising an incomplete CLI.
        if name == "codex" and role != "executable" and not os.path.lexists(path):
            return result
        if (not path.is_relative_to(payload) or path.resolve() != path or not path.is_file()
                or (role != "package.json" and not os.access(path, os.X_OK))):
            raise ValueError(f"Invalid native {role}: {path}")
        files.append({"role": role, "path": path.relative_to(base).as_posix(),
                      "mode": stat.S_IMODE(path.stat().st_mode),
                      "sha256": receipt["sha256"] if path == entry else digest(path)})
    result["profiles"] = {"native": {"entrypoint": receipt["entrypoint"], "files": files}}
    return result


# Bump this when the bundled preparation code can no longer bind existing
# adapter sources. Archived sources are data, never imported as installer code.
_BINDER = 1
_IGNORED = shutil.ignore_patterns(".git", ".env", ".state", "__pycache__", "*.pyc")


def archived_template(native, receipt):
    path = store._directory(native / "adapter.json")
    if not path.exists():
        return None
    spec = store._json(path)
    sha = spec.get("source_sha256")
    if (spec.get("schema") != 1 or spec.get("binder") != _BINDER
            or spec.get("runtime_sha256") != hashlib.sha256(canonical(receipt)).hexdigest()
            or not isinstance(sha, str) or not store._SHA.fullmatch(sha)):
        raise ValueError(f"Incompatible adapter template or runtime in {path}")
    directory = store._directory(native / "adapters" / sha)
    if source_fingerprint(directory) != sha:
        raise ValueError(f"Archived adapter template differs from its receipt: {directory}")
    return directory


def _stage_template(template, directory, delegation_sources):
    shutil.copytree(template, directory, symlinks=True, ignore=_IGNORED)
    if delegation_sources:
        manifest = store._json(directory / "harness.json")
        for source in delegation_sources:
            shutil.copy2(source, directory / source.name)
            manifest["components"]["delegation"].append(source.name)
        atomic_json(directory / "harness.json", manifest)


def _archive_template(native, template, sha, receipt):
    target = store._directory(native / "adapters" / sha)
    if target.exists():
        if source_fingerprint(target) != sha:
            raise ValueError(f"Conflicting archived template: {target}")
    else:
        target.parent.mkdir(mode=0o700, exist_ok=True)
        with tempfile.TemporaryDirectory(prefix=".template-", dir=target.parent) as tmp:
            copy = Path(tmp) / "source"
            shutil.copytree(template, copy, symlinks=True)
            if source_fingerprint(copy) != sha:
                raise ValueError("Adapter changed while archiving")
            copy.rename(target)
    atomic_json(native / "adapter.json", {
        "schema": 1, "binder": _BINDER, "source_sha256": sha,
        "runtime_sha256": hashlib.sha256(canonical(receipt)).hexdigest(),
    })


def bind(root: Path, receipt: dict, template: Path, configure: Callable[[Path], None], *,
         offline: bool, delegation_sources: tuple[Path, ...] = ()) -> Path:
    """Publish the selection last. Offline preparation never writes into the shared store."""
    name, version = receipt["name"], receipt["version"]
    native = store._directory(root / name / version / platform.machine())
    local = store._directory(store.binding_root(root, name) / version)
    with locked(local), tempfile.TemporaryDirectory(prefix=".bind-", dir=local) as temp:
        previous = store.local_binding(root, name, version)
        archived = archived_template(native, receipt)
        if offline:
            if archived is None:
                raise ValueError("No archived adapter template. Run install without --offline to prepare one.")
            source = archived
        else:
            source = Path(temp) / "template"
            _stage_template(template, source, delegation_sources)
        fingerprint = archived.name if offline else source_fingerprint(source)
        staged = Path(temp) / "harness"
        shutil.copytree(source, staged, symlinks=True, ignore=_IGNORED)
        if source_fingerprint(staged) != fingerprint:
            raise ValueError("Adapter template changed during preparation")
        configure(staged)
        sha = source_fingerprint(staged)
        target = store._directory(local / sha / "harness")
        if target.exists():
            if source_fingerprint(target) != sha:
                raise ValueError(f"Installed adapter was modified: {target}")
        else:
            target.parent.mkdir(mode=0o700, exist_ok=True)
            staged.rename(target)
        if store._json(native / "runtime.json") != receipt:
            raise ValueError("Runtime changed during adapter preparation")
        if not offline and (archived is None or archived.name != fingerprint):
            # Two users may share a read-only payload but publish through
            # different local locks. Serialize writes to the shared selector.
            with locked(store._directory(native / "adapters")):
                current = archived_template(native, receipt)
                if current is None or current.name != fingerprint:
                    _archive_template(native, source, fingerprint, receipt)
        if target != previous:
            store.publish(root, name, version, "fixed", target)
        return target
