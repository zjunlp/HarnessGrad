"""Read installed external harnesses without preparing or downloading anything."""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import platform
import re
import shlex

from base_harness.opencode import opencode_runtime
from eval.containers import external_runtime
from harnessgrad.execution import harness_validation
from harnessgrad.execution.python_runtime import python_harness_runtime
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest


MODES = {
    # The first mode is the default even if only another mode is installed.
    name: ("fixed", "editable") if name in {"pi", "opencode", "hermes-agent"} else ("fixed",)
    for name in external_runtime.INSTALLATION_RECORDS
}
_NPM = {"claude-code", "codex", "deepseek-harness", "openclaw"}
_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?")
_SHA = re.compile(r"[0-9a-f]{64}")


def _directory(path):
    if path.resolve() != path:
        raise ValueError("installation path must be owned by the configured store")
    return path


def _json(path):
    value = json.loads(_directory(path).read_text(encoding="utf-8"))
    if not isinstance(value, dict):
        raise ValueError(f"invalid installation record {path.name}")
    return value


def _records(root, name, mode):
    return _directory(root / ".launchable" / platform.machine() / name / mode)


def publish(root, name, version, mode, harness):
    root = root.expanduser().resolve()
    harness = _directory(harness)
    relative = harness.relative_to(root)
    if not _VERSION.fullmatch(version) or mode not in MODES[name]:
        raise ValueError("invalid installed version or mode")
    index = _records(root, name, mode)
    index.mkdir(parents=True, exist_ok=True, mode=0o700)
    atomic_json(index / f"{version}.json", {
        "schema": 1, "path": relative.as_posix(),
        "source_sha256": python_harness_runtime.source_fingerprint(harness),
    })


def versions(root, name, mode):
    """List recorded versions cheaply. Integrity is checked when selected."""
    root = root.expanduser().resolve()
    indexed = {path.stem for path in _records(root, name, mode).glob("*.json")}
    legacy = set()
    for path in _directory(root / name).glob("*"):
        if path.is_symlink() or not _VERSION.fullmatch(path.name):
            continue
        location = _legacy_location(path, name, mode)
        if location.resolve() != location:
            continue
        if name == "hermes-agent":
            if any(location.glob("*/harness/harness.json")):
                legacy.add(path.name)
        elif _receipt_path(location).is_file():
            legacy.add(path.name)
    return {version for version in indexed | legacy if _VERSION.fullmatch(version)}


def _legacy_location(release, name, mode):
    if name in _NPM:
        return release
    machine = platform.machine()
    native = release / machine
    if name == "hermes-agent":
        return native / "seeds"
    if mode == "editable":
        return native / "editable"
    if (name == "opencode" and machine == "x86_64" and platform.system() == "Linux"
            and native.resolve() == native):
        receipt = _receipt_path(native)
        npm_receipt = release / "installation.json"
        if not (receipt.exists() or receipt.is_symlink()) and (npm_receipt.exists() or npm_receipt.is_symlink()):
            return release
    return native


def _receipt_path(location):
    receipt = location / "installation.json"
    return receipt if receipt.exists() or receipt.is_symlink() else location / "unverified-installation.json"


@dataclass(frozen=True)
class InstalledHarness:
    path: Path
    name: str
    version: str
    mode: str
    verified: bool
    source_sha256: str | None = None
    manifest_sha256: str | None = None
    adapter_version: str | None = None

    def validate(self, env):
        problems = harness_validation.check(self.path)
        if problems:
            raise ValueError(problems[0]["detail"])
        if self.source_sha256 and self.source_sha256 != python_harness_runtime.source_fingerprint(self.path):
            raise ValueError("installed harness source differs from its receipt")
        if self.manifest_sha256 and self.manifest_sha256 != digest(self.path / "harness.json"):
            raise ValueError("installed harness manifest differs from its receipt")
        external_runtime.require_prepared(self.path, env)
        identities = external_runtime.identities(self.path, env)
        if self.name == "hermes-agent" and self.mode == "editable":
            python = python_harness_runtime.identity(self.path)
            if not python:
                raise ValueError("Hermes managed Python dependencies are not prepared")
            identities["python"] = {"sha256": python["sha256"]}
        return identities


def _manifest_binding(harness, name):
    manifest = _json(harness / "harness.json")
    if manifest.get("name") != name:
        raise ValueError("installed harness manifest has a different name")
    runtime = manifest.get("runtime") or {}
    record = manifest.get(external_runtime.INSTALLATION_RECORDS[name])
    adapter_version = manifest.get("version")
    if not isinstance(adapter_version, str) or not _VERSION.fullmatch(adapter_version):
        adapter_version = None
    if name == "hermes-agent" and record is None:
        stamp = _json(harness / "hermes/install-stamp.json")
        return "editable", stamp["baseVersion"], stamp.get("verified") is not False, adapter_version
    if name == "opencode" and "_opencode_source" in manifest:
        record = manifest["_opencode_source"]
    if not isinstance(record, dict):
        raise ValueError("missing installed runtime binding")
    mode = "editable" if name in {"opencode", "pi"} and runtime.get("kind") in {"bun", "npm"} else "fixed"
    version = record["version"]
    if name == "codex":
        version = version.removeprefix("codex-cli ")
    source = record.get("source_identity") or record
    return mode, version, source.get("verified") is not False, adapter_version


def _legacy_receipt(release, name, mode, version):
    location = _directory(_legacy_location(release, name, mode))
    if name == "hermes-agent":
        seeds = []
        for path in location.glob("*/harness"):
            if not _SHA.fullmatch(path.parent.name):
                continue
            try:
                binding = _manifest_binding(_directory(path), name)
            except (OSError, TypeError, ValueError, KeyError):
                continue
            if binding[:2] == (mode, version):
                seeds.append(path)
        if len(seeds) != 1:
            raise ValueError("no unique Hermes seed for this mode and version; install it again to register the selection")
        return seeds[0], {"source_sha256": seeds[0].parent.name}

    receipt = _json(_receipt_path(location))
    hash_field = "source_sha256" if mode == "editable" else "manifest_sha256"
    if not isinstance(receipt.get(hash_field), str) or not _SHA.fullmatch(receipt[hash_field]):
        raise ValueError("installation receipt has no valid source or manifest digest")
    instance = receipt.get("instance")
    seed = receipt.get("seed", "seed" if mode == "editable" and name == "opencode" else "harness")
    if (not isinstance(instance, str) or not re.fullmatch(r"install-[A-Za-z0-9_-]+", instance)
            or not isinstance(seed, str) or not re.fullmatch(r"seed|harness(?:-[0-9a-f]{64})?", seed)):
        raise ValueError("invalid installation instance or seed")
    harness = location / instance / seed
    if seed == "seed" and not harness.exists():
        harness = location / instance / "harness"
    if location == release:
        if receipt.get("version") != version:
            raise ValueError("installation receipt has a different version")
        lock = _directory(location / instance / "package/package-lock.json")
        if receipt.get("lock_sha256") != digest(lock):
            raise ValueError("installed package lock differs from its receipt")
    return harness, receipt


def read(root, name, mode, version, *, approved):
    root = root.expanduser().resolve()
    if mode not in MODES[name] or not _VERSION.fullmatch(version):
        raise ValueError("invalid installed version or mode")
    if name == "opencode":
        opencode_runtime.require_v2(version)
    index = _records(root, name, mode) / f"{version}.json"
    if index.exists() or index.is_symlink():
        receipt = _json(index)
        relative = Path(receipt["path"])
        if (receipt.get("schema") != 1 or relative.is_absolute() or ".." in relative.parts
                or relative.parts[:2] != (name, version) or not _SHA.fullmatch(receipt.get("source_sha256", ""))):
            raise ValueError("invalid registered installation")
        harness = root / relative
    else:
        harness, receipt = _legacy_receipt(root / name / version, name, mode, version)
    harness = _directory(harness)
    actual_mode, actual_version, verified, adapter_version = _manifest_binding(harness, name)
    if (actual_mode, actual_version) != (mode, version):
        raise ValueError("installation mode or version differs from its manifest")
    return InstalledHarness(harness, name, version, mode, verified and approved, receipt.get("source_sha256"),
                            receipt.get("manifest_sha256"), adapter_version)


def catalogue(root, names, verified_versions, version_key, *, include_adapter_version=False):
    result = {}
    for name in MODES.keys() & set(names):
        options = {}
        for mode in MODES[name]:
            rows = []
            approved = verified_versions(name, mode)
            try:
                found = versions(root, name, mode)
            except (OSError, ValueError):
                found = ()
            for version in sorted(found, key=version_key, reverse=True):
                try:
                    installation = read(root, name, mode, version, approved=version in approved)
                except (OSError, TypeError, ValueError, KeyError):
                    continue  # Missing and broken selections are diagnosed on preview.
                row = {"version": version, "verified": installation.verified}
                if include_adapter_version:
                    row["adapter_version"] = installation.adapter_version
                rows.append(row)
            options[mode] = rows
        result[name] = {"default_mode": MODES[name][0], "modes": options}
    return result


def select(root, name, mode, version, *, verified_versions, version_key, env, custom_root=False):
    if name not in MODES:
        return None
    mode = mode or MODES[name][0]
    if mode not in MODES[name] or version and not _VERSION.fullmatch(version):
        raise ValueError(f"Invalid installation mode or version for {name}.")
    if name == "opencode" and version:
        opencode_runtime.require_v2(version)
    approved = verified_versions(name, mode)
    command = ["harnessgrad", "harness", "install", name]
    if len(MODES[name]) > 1:
        command += ["--mode", mode]
    if version:
        command += ["--version", version]
    if custom_root:
        command += ["--install-root", str(root)]
    hint = shlex.join(command)
    failure = None
    try:
        candidates = [version] if version else sorted(
            versions(root, name, mode) & set(approved), key=version_key, reverse=True)
    except (OSError, ValueError) as exc:
        raise ValueError(f"Cannot read the installation store for {name}. {exc}. Run {hint}.") from exc
    for candidate in candidates:
        try:
            installation = read(root, name, mode, candidate, approved=candidate in approved)
            if not version and not installation.verified:
                continue
            runtime = installation.validate(env)
            path = installation.path
            source = harness_validation.source_identity(path)["submission_sha256"]
            filesystem = harness_validation.filesystem_identity(path)["sha256"]
        except (OSError, TypeError, ValueError, KeyError) as exc:
            failure = failure or exc
            continue
        binding = [name, mode, candidate, installation.verified, str(path), source, filesystem, runtime]
        identity = hashlib.sha256(json.dumps(binding, sort_keys=True).encode()).hexdigest()
        return {"mode": mode, "version": candidate, "verified": installation.verified, "sha256": identity,
                "argv": ["--harness-path", str(path), "--expected-harness-sha256", source,
                         "--expected-harness-filesystem-sha256", filesystem]}
    context = f"{name} {mode}" + (f" {version}" if version else "")
    reason = f" {failure}." if failure else ""
    raise ValueError(f"No usable installation of {context} was found.{reason} Run {hint}.")
