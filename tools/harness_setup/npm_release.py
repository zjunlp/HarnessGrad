"""Pinned npm releases and runtime receipts shared by installation and diagnostics."""
from __future__ import annotations

from dataclasses import dataclass
import json
import os
from pathlib import Path
import re

from harnessgrad.execution import node_toolchain
from harnessgrad.execution.python_runtime.python_artifacts import digest
from tools.harness_setup import configure_openclaw_harness as openclaw

CODEX_PACKAGE = "@openai/codex"
CODEX_NATIVE_PACKAGE = "@openai/codex-linux-x64"
CODEX_RELEASES = {
    "0.166.0": (
        "sha512-2Szlp1l1cz5TX1ccpX4Zok3DZrot9xeZe0km+6/1v8JmqxADwyJxKBJah4dBymkwtS25j/u6dipJusTOI97Z8Q==",
        "sha512-CxDm3+D1cpbGJeHrdzINoG+3wn9BVncP4qpZaaNYkxe8iPtRJOYyCJnnPoVjWRIBvI9vPKbRoifsMSA5xDaUpw==",
    ),
    "0.167.0": (
        "sha512-1FSQgbTIKAdTub5Ln6z36NT4eXDmBRkinfigzycbgn9yLZdJ3UdkQZqr0N7jnl8/D1xxT/Pz3Fl2l7S2dmRaFA==",
        "sha512-FNc7danfUng9Sp6w+Fh7kofNHHZpA6VMyNKWsWrS3OwHly69gywTWeiuwrUPXpJSho8Df4xqRsHfHRPzj7zYQg==",
    ),
    "0.167.1": (
        "sha512-39uApTRT9bkhE8tMXTIfZxaZ27oi7hPqWoF2Coyp+iQFAD3NVHgH838IYVUfJaX85leMSP2s4JOmVw0mMSCN5Q==",
        "sha512-qZteglyvMCj1QVymMyPyKdtw38HaXCv5gvw8WN+N0+JJstu3k/d8xiYj9ciL7OwFLhcujgP8bCGJgaREeqrHkw==",
    ),
    "0.167.2": (
        "sha512-6OFkr2ndzTdFb32OEiUlM9BgpeY8+wnMe8vRhuvt+22TnxVR39KnJ22Ghay98IY9OmEltoNgFN4GALUkxFQCOw==",
        "sha512-2Rw3VkWonMxwCSgOw+NkiKLOuOzyoQNWmxU7x8GniesdMfhKc4asNqOzTgQwJLKCrSlPc4/6fYTaH7fYcuGWGQ==",
    ),
    "0.169.0": (
        "sha512-KhzYlkKPxoNssR8CEm45IjqnFWn7UtlF4CiD3tOJPea51xBs7MaHy0UQG9GSbCqk6Lrjn5QdJDV0QD1/FgWlGw==",
        "sha512-o05NyAOCDygSPRo1yinzxvkRSdmsZyBD9E7mbpmjRanSfM8lypqWtQgEo4XfNkwhuCR2aFu8mlGOsQGFXVbVww==",
    ),
    "0.172.0": (
        "sha512-yHf/6wbw4Zvha2M2ylDhDrU9FgfKLYgV6xSzSjlz3gxQNsiVLkXo+fPGwBqvP0A5geLtZs9wAbq+1v7+ZVWJ0g==",
        "sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==",
    ),
    "0.173.0": (
        "sha512-DmeLXq5gNEktKqi4k3/VolB8oS5g36gtGbd5Oovuwj7wk5pRbtRb90KOvtUz4+2nZPh2GKC0apNxkVyYz/OD1A==",
        "sha512-1iXZmfXdp3fWRIAeqrExaXVubw695SpJS/HEMM7dfwTVkUdbGK1fVLkQIFT68HNwOAUkHZpvjEDargiRzNfBAg==",
    ),
    "0.174.0": (
        "sha512-lPOTUPn9688OtXstkfYbllzTrvOjdQQO5n6Z9k6+H6R4G8Yn6ZIJULBlDoDCEmZkQkRhJB0eohT2i7PjjYjxTQ==",
        "sha512-QLkH+KleMFfkEZpVojdhbJkjSKpVi01CHu43KM8aeQ/prbp+6q1184cs061kFRdpSVI94xnKG85+iVfXAj0L8Q==",
    ),
    "0.175.0": (
        "sha512-sKjmKQxqx9+m5pQGuh1jfEQpr9J2e5mDd12tIeppLpQmNMVOeNBaX/fjUxzMEw5IXtIBod/HMCQxezB2nNn7pw==",
        "sha512-Kl0Q6Kb+1/bNJn9p7N08e4bnW0S3vHQVzzJkVOMgamm8CNLs7EqjSb2sNu39LZmR3OibyLWJTakj21trlj99sg==",
    ),
    "0.177.0": (
        "sha512-g7Swxs8DLqN5RvuYSOXpozXUQVyFunwXy5MRIQ2Y+AVzgK4OA7/alAmsagCUSnXc5bJ/WtBaKU0z6L6IEuNdRg==",
        "sha512-7T1eRVbLPfNmC24jrUDrWBGT6VajwQhW3OfocT5bFGq/0SQt4JWO959EEdH3QVoUoh8r0K9xxMrgV9ULcOP3pQ==",
    ),
    "0.177.3": (
        "sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==",
        "sha512-l6avzBA53njl5CfebGNa2PN/sYb7QrNMgb598P9SRgpGmemNGVrt3IeW8Ov4ZCsZdMzkoZvl897mBzR+RjzRmg==",
    ),
    "0.178.0": (
        "sha512-DuGFizIjJCu0g9bAfstSBgZDlmAj1IxelDnzWQD0yzRp9AZP/ZSYnf8TcoAUA3znmi+kusmAvqZF+gugeB04AQ==",
        "sha512-B/+rnXGqC65TJO29PE38R2W/q+fdUe3l/+EMtStML5l2+0RHWO++8U2nOYMz26CYIeXO4b/m6eQluGbi9Upb+g==",
    ),
    "0.179.0": (
        "sha512-lLH1ba5CW1xIqlyMLUttVB/zL+TZ+z+2BpBIJ0aczOooIhiNA+XgDpPiG9PMh4XwKAxFBwl5bPeyoiICYVRtgA==",
        "sha512-4+3scHuHLyLkwveuIEifTvBeNJq+P66Y1S/e/b6DhJ07egobs0yjfLqDt4eLgrKHqGjjZOZGPC7D6ExlGWBMqA==",
    ),
    "0.180.0": (
        "sha512-zzTQhaseqFwVMeOSQmZEsNfdB/WfNwntpu2AQ9LBpolgdCPJswsdPSbjqT4e4jzrUjM/bcNyCtzoVEfk3UUNXA==",
        "sha512-J4NDVus5omTCK+onN+a8KFUcXmP2ddc3FB/FPikrGQfIU5eJyMZ/5gu5bvp49+9pbbvx2YwO6VDMqmT+arcyQg==",
    ),
}
DSH_RELEASES = {
    "0.2.2-rc.1": "sha512-ijR9UEVYkG15Q/Q79JzvzLBzQOQfc63VLr9n6flpwHPhr5IKn2UxthnSoto/P9l7qGd7pPvI1Ra6TW7LH3oKpg==",
    "0.2.2-rc.3": "sha512-S+4oUYVKWuc1SCMMp1mpUa2llxVy0o9gIgp7TDg/Ea7PuvXVkAfnykqSH1/oDXVB+y5VzEm0QIJulo1LIB3qRg==",
    "0.2.2-rc.5": "sha512-cNbp12tLYLUTXaVli7zwwMjzmmEVCD1PRldg4oKtXM4+lFYckcaliMS2PU/FoThB4iAN/fKOSID0nrtRZU4Gjw==",
    "0.3.0-rc.3": "sha512-ASBp5S7iLwPiXq4F2ieQm7dxuXJllid2BcKgxkI2kkOUBIZBXbXblhIBP44Oes+Uq/j5189J6/nIPgcXTNPxUA==",
    "0.3.0-rc.4": "sha512-oFCpk2UMNSwwVECCq7HIbOD7zwg7z9CXkaDKXhUd00AdsE7fG6WFd4P32AN+qmO+uwvloK5QqHMReu1823p37Q==",
    "0.3.0-rc.5": "sha512-EhmlJGikusfAdsk1JNXL6xZB56KL534ABYAzPFAX+/iRoiJuWrFE1ODtIp3goasOMCK6bVOShf0CNhHvO3K85g==",
}
# Official Linux/glibc payload. Installing this package directly avoids the
# wrapper's postinstall download while retaining the registry's exact integrity.
CLAUDE_RELEASES = {
    "2.1.201": "sha512-pJaih99BHjY2WvBoPYvDMFhs90DwTXUaC8LIqQe/W+2g4jJr7VYMTVv0C60vIoxg17nxaMUTtlBhY87U3qP5kA==",
    "2.1.335": "sha512-HOLW4KEPmT7OkedzJgz3D1RnPgNvstmu1LIfZZy65sJR5o/ZP5DPLr4RpD5vu7CbtzBEeKTf8/4Db8ZC+MEavA==",
    "2.1.337": "sha512-Wce/AADPVSsX4txVsbtajQ8dHgqUZo5JP6DskT91BUHEMsnzlO4oodZMXpc8skllMfIdj6s3sd6ClGQ6ebnOAg==",
    "2.1.341": "sha512-/RFy7Mpgfj+RNDr8u8FAIYMvC/utAAmJHJ5fvMIi6lkOr7WRV7i+AnbqChSvqWhRfC2kvo7e/nPIKXx1aDB6zQ==",
    "2.1.346": "sha512-Q6rFxBhRL4snF1iEsAVkDXGYQbSEDjgkbDmmtCBhFHYt1N3v0k7AB0R6MZFbqkUBvRclX5RD9lDNfYMqrPrM8w==",
    "2.1.348": "sha512-Iv4CYqkqq2qW5HaucNXZxc+iww//KiZqpgjoKRm/uT4NcXxSGJAdCUE5t2MCar7K9L5N+UuRb3G+L3Awvea9qQ==",
    "2.1.351": "sha512-/P3ZLAFSDDfeEs2Uo3HSZ/g1RPOdNJ4Jl5n+aGNiFbvDyazzBlUj7AP+CX876oRwCgfTugSvRz5AG74gL7JdYg==",
    "2.1.355": "sha512-CSrXimA9mQr3AwlocgHq2Z0lIgEx23ISql434RXyrbVCVShcg5UWKJc0whjK9r5rrqsnTHjNV8lUPGOm6u+tjQ==",
}
EXACT_SEMVER = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"


@dataclass(frozen=True)
class NpmRelease:
    package: str
    version: str
    integrity: str | None
    rebuild: bool = False
    native_integrity: str | None = None


def recipe_for(name: str, version: str) -> NpmRelease:
    if name == "codex":
        if not re.fullmatch(EXACT_SEMVER, version):
            raise ValueError("Codex version must be an exact X.Y.Z release")
        wrapper, native = CODEX_RELEASES.get(version, (None, None))
        return NpmRelease(CODEX_PACKAGE, version, wrapper, native_integrity=native)
    if name == "deepseek-harness":
        if not re.fullmatch(EXACT_SEMVER + r"(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?", version):
            raise ValueError("DeepSeek Harness version must be an exact X.Y.Z release or prerelease")
        return NpmRelease("@deepseek-ai/dsh", version, DSH_RELEASES.get(version))
    if name == "claude-code":
        if not re.fullmatch(EXACT_SEMVER, version):
            raise ValueError("Claude Code version must be an exact X.Y.Z release")
        return NpmRelease("@anthropic-ai/claude-code-linux-x64", version, CLAUDE_RELEASES.get(version))
    if name != "openclaw":
        raise ValueError(f"unknown npm harness {name}")
    openclaw.source_identity(version)
    release = openclaw.RELEASES.get(version)
    return NpmRelease("openclaw", version, release.integrity if release else None,
                      rebuild=release is None or release.rebuild)


def _check_locked_package(package: dict, name: str, version: str, expected: str | None) -> str:
    if not isinstance(package, dict):
        raise ValueError(f"invalid npm lock entry for {name}")
    integrity = package.get("integrity")
    if expected is None:
        filename = name.rsplit("/", 1)[-1]
        url = f"https://registry.npmjs.org/{name}/-/{filename}-{version}.tgz"
        matches = (package.get("resolved") == url and isinstance(integrity, str)
                   and re.fullmatch(r"sha512-[A-Za-z0-9+/]{86}==", integrity))
    else:
        matches = integrity == expected
    if package.get("version") != version or not matches:
        raise ValueError(f"npm lock does not match the published {name}@{version} package")
    return integrity


def locked_integrity(lockfile: Path, release: NpmRelease) -> str:
    try:
        packages = json.loads(lockfile.read_text())["packages"]
    except (ValueError, KeyError, TypeError) as exc:
        raise ValueError(f"invalid npm lock file: {lockfile}") from exc
    if not isinstance(packages, dict):
        raise ValueError(f"invalid npm lock packages: {lockfile}")
    integrity = _check_locked_package(packages.get(f"node_modules/{release.package}", {}),
                                      release.package, release.version, release.integrity)
    if release.package == CODEX_PACKAGE:
        _check_locked_package(packages.get(f"node_modules/{CODEX_NATIVE_PACKAGE}", {}),
                              CODEX_PACKAGE, f"{release.version}-linux-x64", release.native_integrity)
    return integrity


def launcher(name: str, recipe: NpmRelease) -> Path:
    script = {"codex": "bin/codex.js", "deepseek-harness": "lib/bin.js",
              "claude-code": "claude", "openclaw": "openclaw.mjs"}[name]
    return Path("package/node_modules") / recipe.package / script


def receipt_toolchain(receipt: dict) -> node_toolchain.NodeToolchain:
    return node_toolchain.recorded(receipt.get("node_version"), receipt.get("npm_version"))


def runtime_record(name: str, recipe: NpmRelease, instance: Path, toolchain: node_toolchain.NodeToolchain) -> dict:
    """Identify the payload without depending on an experiment adapter."""
    script = instance / launcher(name, recipe)
    entrypoint = script
    if name == "codex":
        vendor = (instance / "package/node_modules" / CODEX_NATIVE_PACKAGE
                  / "vendor/x86_64-unknown-linux-musl")
        entrypoint = vendor / "bin/codex"
        if not entrypoint.exists() and (vendor / "codex/codex").exists():
            entrypoint = vendor / "codex/codex"
    lockfile = instance / "package/package-lock.json"
    for path in (lockfile, script, entrypoint):
        if path.resolve() != path or not path.is_file():
            raise ValueError(f"invalid installed {name} runtime file: {path}")
    if name in ("codex", "claude-code") and not os.access(entrypoint, os.X_OK):
        raise ValueError(f"installed {name} is not executable: {entrypoint}")
    integrity = locked_integrity(lockfile, recipe)
    entry_digest = digest(entrypoint)
    return {"schema": 1, "name": name, "version": recipe.version, "mode": "fixed",
            "verified": recipe.integrity is not None, "base": "release", "instance": instance.name,
            "entrypoint": entrypoint.relative_to(instance.parent).as_posix(), "sha256": entry_digest,
            "node_version": toolchain.node_version, "npm_version": toolchain.npm_version,
            "package_integrity": integrity,
            "lock_sha256": digest(lockfile),
            "launcher_sha256": entry_digest if entrypoint == script else digest(script)}


def read_runtime(path: Path, name: str, recipe: NpmRelease) -> dict | None:
    if path.resolve() != path:
        raise ValueError(f"invalid runtime receipt path: {path}")
    if not path.exists():
        return None
    receipt = json.loads(path.read_text())
    instance = receipt.get("instance") if isinstance(receipt, dict) else None
    if not isinstance(instance, str) or not re.fullmatch(r"install-[a-zA-Z0-9_-]+", instance):
        raise ValueError(f"invalid runtime receipt: {path}")
    current = runtime_record(name, recipe, path.parent.parent / instance, receipt_toolchain(receipt))
    if receipt.get("schema") == 2:
        from tools.harness_setup import portable
        base = path.parent.parent
        current = portable.seal(current, base, base / instance / "package")
    # A newly pinned version may have an old unverified receipt. Preserve its
    # status until the installation policy for this provider has been applied.
    if receipt.get("schema") == 1 and receipt.get("verified") is False:
        current["verified"] = False
    if type(receipt.get("schema")) is not int or not isinstance(receipt.get("verified"), bool) or receipt != current:
        changed = "entrypoint" if current["sha256"] != receipt.get("sha256") else "lock or runtime"
        raise ValueError(f"installed {name} {changed} differs from its receipt: {path}")
    return receipt
