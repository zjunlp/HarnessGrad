"""Inspect local harness receipts and optionally verify their contents offline."""
from __future__ import annotations

import json
from pathlib import Path
import platform
import re
import sys

from tools import loop_releases as loop
from tools.harness_setup import installation_store as store, portable, runtime_receipt


_MODES = {**store.MODES, "loop": ("source",)}
_INVALID = (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, RuntimeError)


def _recorded(root, name, filename):
    versions = set()
    for release in store._directory(root / name).glob("*"):
        if not store._VERSION.fullmatch(release.name):
            continue
        path = release / filename
        if path.exists() or path.is_symlink():
            versions.add(release.name)
    return versions


def _releases(root, name, mode):
    """Keep experiment selections distinct from standalone fixed runtime receipts."""
    if name == "loop":
        return _recorded(root, name, "installation.json"), set()
    runtimes = _recorded(root, name, Path(platform.machine()) / "runtime.json") if mode == "fixed" else set()
    return store.versions(root, name, mode), runtimes


def _hermes_adapter(root, version, mode):
    # Legacy Hermes installations put the seeds of both modes in the same directory.
    if mode == "fixed" and store._portable(root, "hermes-agent", version):
        return True
    index = store._records(root, "hermes-agent", mode) / f"{version}.json"
    if index.exists() or index.is_symlink():
        return True
    seeds = store._directory(root / "hermes-agent" / version / platform.machine() / "seeds")
    return any(store._manifest_binding(store._directory(path), "hermes-agent")[0] == mode
               for path in seeds.glob("*/harness") if store._SHA.fullmatch(path.parent.name))


def _loop_source(root, version, check):
    release = root / "loop" / version
    receipt = store._json(release / "installation.json")
    instance = receipt.get("instance")
    if (receipt.get("schema") != 1 or receipt.get("version") != version or receipt.get("name") != "loop"
            or not isinstance(instance, str) or not re.fullmatch(r"install-[A-Za-z0-9_-]+", instance)
            or not isinstance(receipt.get("files"), dict)):
        raise ValueError("Invalid Loop source receipt")
    harness = store._directory(release / instance / "harness")
    manifest = store._json(harness / "harness.json")
    if manifest.get("name") != "loop" or manifest.get("version") != version.removesuffix("-study"):
        raise ValueError("Loop manifest differs from its selected release")
    if check and loop._inventory(harness) != receipt["files"]:
        raise ValueError("Installed Loop source differs from its receipt")
    return harness, manifest["version"]


def _runtime_directory(root, receipt, entry):
    name = receipt["name"]
    if name in store._NPM and "instance" in receipt:
        return root / name / receipt["version"] / receipt["instance"] / "package"
    return entry.parents[1] if name == "hermes-agent" else entry.parent


def _inspect(root, name, version, mode, *, adapter, runtime, approved, check):
    if adapter and name == "hermes-agent":
        adapter = _hermes_adapter(root, version, mode)
    if not adapter and not runtime:
        return None
    path = entry = adapter_version = admitted = None
    verified = approved
    if name == "loop":
        path, adapter_version = _loop_source(root, version, check)
    elif adapter:
        selected = store.read(root, name, mode, version, approved=approved)
        path, adapter_version, verified = selected.path, selected.adapter_version, selected.verified
        if check:
            identities = selected.validate({})
            admitted = identities.get(name, {}).get("installation_sha256")
    if runtime:
        result = runtime_receipt.read(root, name, version, validate=check, admitted_sha256=admitted)
        if result is None:
            raise ValueError("Missing fixed runtime receipt")
        receipt, entry = result
        if check and receipt["schema"] == 2:
            native = root / name / version / platform.machine()
            template = portable.archived_template(native, receipt)
            if adapter and template is None:
                raise ValueError("Missing archived adapter template for this installation")
        if adapter:
            selected.check_runtime(receipt)
        verified = verified and receipt["verified"]
        path = path or _runtime_directory(root, receipt, entry)
    return {"name": name, "version": version, "mode": mode, "verified": verified,
            "path": str(path), "adapter_version": adapter_version, "entrypoint": str(entry) if entry else None,
            "runtime_only": not adapter}


def _print(action, root, rows, errors):
    columns = "{:<17} {:<16} {:<10} {:<10} {}"
    if not rows and not errors:
        print(f"No harnesses installed in {root}.")
    if rows and action == "list":
        print(columns.format("NAME", "VERSION", "MODE", "VERIFIED", "ADAPTER"))
    for row in rows:
        key = [row["name"], row["version"], row["mode"]]
        adapter = row["adapter_version"] or ("runtime only" if row["runtime_only"] else "unknown")
        if action == "list":
            print(columns.format(*key, "yes" if row["verified"] else "no", adapter))
        elif action == "doctor":
            print("OK", *key)
        else:
            print(*key, "(verified)" if row["verified"] else "(unverified)")
            print("  Path             ", row["path"])
            print("  Adapter version  ", adapter)
            if row["entrypoint"]:
                print("  Entrypoint       ", row["entrypoint"])
    for error in errors:
        print("ERROR", error, file=sys.stderr)


def report(action: str, root: Path, name: str | None, version: str | None, mode: str | None,
           *, as_json: bool, verified_versions, version_key) -> int:
    """Report every selected local installation, including failures alongside healthy releases."""
    rows, errors = [], []
    try:
        root = root.expanduser().resolve()
        if root.exists() and not root.is_dir():
            raise ValueError(f"Installation root is not a directory: {root}")
        if name is not None and name not in _MODES:
            raise ValueError(f"Unknown harness {name!r}")
        if name and mode and mode not in _MODES[name]:
            raise ValueError(f"Unsupported mode {mode!r} for {name}")
        for harness in [name] if name else sorted(_MODES):
            for choice in _MODES[harness]:
                if mode is not None and mode != choice:
                    continue
                try:
                    adapters, receipts = _releases(root, harness, choice)
                except _INVALID as exc:
                    errors.append(f"{harness} {choice}: {exc}")
                    continue
                found = adapters | receipts
                if version is not None:
                    found &= {version.removeprefix("v")}
                approved = verified_versions(harness, choice)
                for release in sorted(found, key=version_key, reverse=True):
                    try:
                        row = _inspect(root, harness, release, choice, adapter=release in adapters,
                                       runtime=release in receipts, approved=release in approved,
                                       check=action == "doctor")
                    except _INVALID as exc:
                        errors.append(f"{harness} {release} {choice}: {exc}")
                    else:
                        if row is not None:
                            rows.append(row)
    except _INVALID as exc:
        errors.append(str(exc))
    if not rows and not errors and (version is not None or (name and action != "list")):
        requested = " ".join(filter(None, (name, version, mode)))
        errors.append(f"No installation of {requested} found in {root}.")
    if as_json:
        print(json.dumps({"installations": rows, "errors": errors}))
    else:
        _print(action, root, rows, errors)
    return int(bool(errors))
