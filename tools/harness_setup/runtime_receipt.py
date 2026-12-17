"""Read a fixed runtime without executing it or preparing an experiment adapter."""
from __future__ import annotations

import json
from pathlib import Path
import platform
import re

from tools.harness_setup import installation_store as store


def _owned_file(path: Path) -> Path:
    if path.resolve() != path or not path.is_file():
        raise ValueError(f"Expected a regular file inside the installation store: {path}")
    return path


def read(root: Path, name: str, version: str, *, validate: bool = True,
         admitted_sha256: str | None = None) -> tuple[dict, Path] | None:
    """Return the receipt and absolute entrypoint, skipping content hashes for inventory views."""
    if name not in store.MODES or not store._VERSION.fullmatch(version):
        raise ValueError("Invalid harness name or version")
    release = root.expanduser().resolve() / name / version
    native = release / platform.machine()
    path = native / "runtime.json"
    if path.resolve() != path:
        raise ValueError(f"Runtime receipt must belong to the installation store: {path}")
    if not path.exists():
        return None
    receipt = json.loads(_owned_file(path).read_bytes())
    npm = name in store._NPM
    if (not isinstance(receipt, dict) or type(receipt.get("schema")) is not int or receipt["schema"] not in (1, 2)
            or receipt.get("name") != name or receipt.get("version") != version or receipt.get("mode") != "fixed"
            or not isinstance(receipt.get("verified"), bool)
            or not isinstance(receipt.get("sha256"), str) or not store._SHA.fullmatch(receipt["sha256"])
            or not isinstance(receipt.get("entrypoint"), str)
            or receipt.get("base") != ("release" if npm else None)):
        raise ValueError(f"Invalid runtime receipt: {path}")
    if receipt["schema"] == 2 and (
            receipt.get("platform") != platform.system().lower() or receipt.get("arch") != platform.machine()
            or receipt["verified"] is not True or not isinstance(receipt.get("payload_sha256"), str)
            or not store._SHA.fullmatch(receipt["payload_sha256"])):
        raise ValueError(f"Invalid portable runtime or incompatible platform: {path}")
    relative = Path(receipt["entrypoint"])
    if relative.is_absolute() or not relative.parts or ".." in relative.parts:
        raise ValueError(f"Invalid runtime entrypoint in {path}")
    instance = receipt.get("instance")
    if "instance" in receipt and (instance != relative.parts[0]
                                  or not re.fullmatch(r"install-[A-Za-z0-9_-]+", instance)):
        raise ValueError(f"Runtime entrypoint differs from its installation in {path}")
    entry = _owned_file((release if npm else native) / relative)
    if not validate:
        return receipt, entry
    if name in ("pi", "oh-my-pi", "opencode"):
        from tools.harness_setup import native_release
        native_release.validate_runtime(receipt, entry, admitted_sha256=admitted_sha256)
    elif name == "hermes-agent":
        from tools.harness_setup import install_hermes_harness as hermes
        if hermes.read_runtime(root, version) != receipt:
            raise ValueError(f"Hermes runtime differs from {path}")
    elif npm:
        from tools.harness_setup import npm_release
        if npm_release.read_runtime(path, name, npm_release.recipe_for(name, version)) != receipt:
            raise ValueError(f"Installed package changed during verification: {path}")
    return receipt, entry
