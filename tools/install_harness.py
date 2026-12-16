"""Install base harness releases into an experiment runtime store."""
from __future__ import annotations

import argparse
from dataclasses import dataclass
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
from urllib.request import urlopen

from eval.containers import sandbox
from harnessgrad.paths import main_checkout
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest, locked
from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint
from tools import loop_releases as loop
from tools.harness_setup import configure_codex_harness as codex
from tools.harness_setup import configure_dsh_harness as dsh
from tools.harness_setup import configure_openclaw_harness as openclaw
from tools.harness_setup import configure_claude_harness as claude
from tools.harness_setup import install_hermes_harness as hermes
from tools.harness_setup import install_omp_harness as omp
from tools.harness_setup import install_opencode_harness as opencode
from tools.harness_setup import install_pi_harness as pi
from tools.harness_setup import installation_store

ROOT = Path(__file__).resolve().parents[1]
NODE_VERSION = "24.22.2"
NPM_VERSION = "11.19.1"
NODE_DIST = f"node-v{NODE_VERSION}-linux-x64"
NODE_SHA256 = "48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75"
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
}
DSH_RELEASES = {
    "0.2.2-rc.1": "sha512-ijR9UEVYkG15Q/Q79JzvzLBzQOQfc63VLr9n6flpwHPhr5IKn2UxthnSoto/P9l7qGd7pPvI1Ra6TW7LH3oKpg==",
    "0.2.2-rc.3": "sha512-S+4oUYVKWuc1SCMMp1mpUa2llxVy0o9gIgp7TDg/Ea7PuvXVkAfnykqSH1/oDXVB+y5VzEm0QIJulo1LIB3qRg==",
    "0.2.2-rc.5": "sha512-cNbp12tLYLUTXaVli7zwwMjzmmEVCD1PRldg4oKtXM4+lFYckcaliMS2PU/FoThB4iAN/fKOSID0nrtRZU4Gjw==",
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
}
EXACT_SEMVER = r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
LABELS = {"loop": "Loop", "openclaw": "OpenClaw", "codex": "Codex", "opencode": "OpenCode",
          "claude-code": "Claude Code", "deepseek-harness": "DeepSeek Harness", "pi": "Pi", "oh-my-pi": "Oh My Pi",
          "hermes-agent": "Hermes Agent"}
TEMPLATE_IGNORES = (".git", ".env", ".state", "__pycache__", "*.pyc")


@dataclass(frozen=True)
class NpmRelease:
    package: str
    version: str
    integrity: str | None
    rebuild: bool = False
    native_integrity: str | None = None


def _recipe(name: str, version: str) -> NpmRelease:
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
    release = openclaw.RELEASES.get(version)
    return NpmRelease("openclaw", version, release.integrity if release else None,
                      rebuild=release is None or release.rebuild)


def default_root() -> Path:
    data_home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return data_home / "harnessgrad" / "base-harnesses"


def _npm_argv(node_root: Path) -> list[str]:
    return [str(node_root / "bin/node"), str(node_root / "lib/node_modules/npm/bin/npm-cli.js")]


def _check_toolchain(node_root: Path) -> None:
    npm = _npm_argv(node_root)
    with tempfile.TemporaryDirectory(prefix="hg-node-version-") as home:
        env = {"PATH": os.defpath, "HOME": home, "NODE_DISABLE_COMPILE_CACHE": "1"}
        for argv, version in ((npm[:1], f"v{NODE_VERSION}"), (npm, NPM_VERSION)):
            actual = subprocess.check_output([*argv, "--version"], cwd=home, env=env,
                                             text=True, errors="strict", timeout=20).strip()
            if actual != version:
                raise ValueError(f"{Path(argv[-1]).name} version mismatch: expected {version}, found {actual}")


def _toolchain(root: Path) -> Path:
    target = root / NODE_DIST
    if target.exists() or target.is_symlink():
        if target.is_symlink():
            raise ValueError(f"Node installation must be an owned directory: {target}")
        node, npm = map(Path, _npm_argv(target))
        receipt = json.loads((target / ".harnessgrad-node.json").read_text())
        if receipt != {"archive_sha256": NODE_SHA256, "node_sha256": digest(node), "npm_sha256": digest(npm)}:
            raise ValueError(f"installed Node executable or npm launcher changed: {target}")
        _check_toolchain(target)
        return target

    with tempfile.TemporaryDirectory(prefix=".node-download-", dir=root) as temporary:
        staging = Path(temporary)
        archive = staging / f"{NODE_DIST}.tar.xz"
        url = f"https://nodejs.org/dist/v{NODE_VERSION}/{archive.name}"
        print(f"Downloading Node.js {NODE_VERSION}", file=sys.stderr)
        with urlopen(url, timeout=45) as response, archive.open("wb") as stream:
            shutil.copyfileobj(response, stream)
        if digest(archive) != NODE_SHA256:
            raise ValueError("Node release archive SHA-256 mismatch")
        with tarfile.open(archive) as source:
            source.extractall(staging, filter="data")
        extracted = staging / NODE_DIST
        _check_toolchain(extracted)
        node, npm = map(Path, _npm_argv(extracted))
        atomic_json(extracted / ".harnessgrad-node.json",
                    {"archive_sha256": NODE_SHA256, "node_sha256": digest(node), "npm_sha256": digest(npm)})
        extracted.rename(target)
    return target


def _check_locked_package(package: dict, name: str, version: str, expected: str | None) -> str:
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


def _locked_integrity(lockfile: Path, release: NpmRelease) -> str:
    packages = json.loads(lockfile.read_text())["packages"]
    integrity = _check_locked_package(packages.get(f"node_modules/{release.package}", {}),
                                      release.package, release.version, release.integrity)
    if release.package == CODEX_PACKAGE:
        _check_locked_package(packages.get(f"node_modules/{CODEX_NATIVE_PACKAGE}", {}),
                              CODEX_PACKAGE, f"{release.version}-linux-x64", release.native_integrity)
    return integrity


def _install_package(instance: Path, node_root: Path, release: NpmRelease) -> Path:
    project = instance / "package"
    project.mkdir()
    manifest = {"private": True, "dependencies": {release.package: release.version}}
    if release.rebuild:
        manifest["allowScripts"] = {f"{release.package}@{release.version}": True}
    (project / "package.json").write_text(
        json.dumps(manifest) + "\n",
        encoding="utf-8",
    )
    lockfile = project / "package-lock.json"
    print(f"Installing {release.package}@{release.version}", file=sys.stderr)
    with tempfile.TemporaryDirectory(prefix=".npm-", dir=instance) as temporary:
        scratch = Path(temporary)
        work = scratch / "empty"
        work.mkdir()
        env = {"PATH": os.pathsep.join((str(node_root / "bin"), os.defpath)),
               "NODE_DISABLE_COMPILE_CACHE": "1", "GIT_CONFIG_GLOBAL": "/dev/null",
               "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}
        for scope in ("user", "global"):
            config = scratch / f"{scope}.npmrc"
            config.touch()
            env[f"npm_config_{scope}config"] = str(config)
        for name, folder in {"HOME": "home", "XDG_CONFIG_HOME": "config", "XDG_DATA_HOME": "data",
                             "XDG_CACHE_HOME": "cache", "TMPDIR": "tmp", "npm_config_cache": "npm-cache"}.items():
            path = scratch / folder
            path.mkdir()
            env[name] = str(path)
        npm = [*_npm_argv(node_root), "--registry=https://registry.npmjs.org",
               "--no-audit", "--no-fund", "--no-update-notifier"]

        def run_npm(*arguments: str) -> None:
            argv = sandbox.command([*npm, *arguments], platform=ROOT,
                                   work_root=work, repo=work, task_dir=project, env=env,
                                   runtime_paths=(node_root,), writable_paths=(scratch,),
                                   platform_interpreter=False)
            result = subprocess.run(argv, cwd=project, env=env, stdin=subprocess.DEVNULL,
                                    stdout=sys.stderr, timeout=900)
            if result.returncode:
                raise ValueError(f"npm {arguments[0]} failed with exit code {result.returncode}")

        run_npm("install", "--ignore-scripts", "--package-lock-only")
        _locked_integrity(lockfile, release)
        run_npm("ci", "--ignore-scripts")
        if release.rebuild:
            run_npm("rebuild", str(project / "node_modules" / release.package))
    return lockfile


def _existing(receipt_path: Path, release: NpmRelease) -> tuple[Path, dict]:
    receipt = json.loads(receipt_path.read_text())
    name = receipt.get("instance")
    if (receipt.get("schema") != 1 or receipt.get("version") != release.version
            or receipt.get("node_version") != NODE_VERSION
            or receipt.get("npm_version") != NPM_VERSION or not isinstance(name, str)
            or not name.startswith("install-") or Path(name).name != name):
        raise ValueError(f"invalid installation receipt: {receipt_path}")
    instance = receipt_path.parent / name
    seed = receipt.get("seed", "harness") if release.package == CODEX_PACKAGE else "harness"
    if seed != "harness" and (not isinstance(seed, str) or not re.fullmatch(r"harness-[0-9a-f]{64}", seed)
                              or seed != f"harness-{receipt.get('manifest_sha256')}"):
        raise ValueError(f"invalid installation seed: {receipt_path}")
    harness = instance / seed
    manifest = harness / "harness.json"
    lockfile = instance / "package" / "package-lock.json"
    if (instance.is_symlink() or harness.is_symlink()
            or receipt.get("manifest_sha256") != digest(manifest)
            or receipt.get("lock_sha256") != digest(lockfile)
            or receipt.get("package_integrity") != _locked_integrity(lockfile, release)):
        raise ValueError(f"installed {release.package} binding or lock changed: {instance}")
    return harness, receipt


def _check_binding(record: dict, argv: list[str], expected_version: str) -> None:
    if record["version"] != expected_version:
        raise ValueError(f"CLI version mismatch: expected {expected_version}, found {record['version']}")
    if record["argv"] != argv:
        raise ValueError(f"CLI binding differs from the selected launch command: {argv}")


def _codex_uses_marketplaces(manifest: dict) -> bool:
    capabilities = manifest.get("plugin_capabilities")
    skill = capabilities.get("skill") if isinstance(capabilities, dict) else None
    return isinstance(skill, dict) and skill.get("installation") == "codex-marketplace"


def _codex_template_needs_refresh(installed: Path, template: Path) -> bool:
    previous = json.loads((installed / "harness.json").read_text())
    current = json.loads((template / "harness.json").read_text())
    previous_version, current_version = previous.get("version"), current.get("version")
    if not isinstance(previous_version, str) or not isinstance(current_version, str):
        raise ValueError("Codex adapter manifest needs a version")
    previous_key, current_key = _version_key(previous_version), _version_key(current_version)
    if previous_key != current_key:
        return previous_key < current_key
    return _codex_uses_marketplaces(current) and not _codex_uses_marketplaces(previous)


def _refresh_codex_template(template: Path, installed: Path, receipt_path: Path, receipt: dict,
                            argv: list[str], expected_version: str, *, sandbox_only: bool) -> Path:
    """Prepare a new adapter seed around the verified CLI bound to this instance."""
    instance = installed.parent
    with tempfile.TemporaryDirectory(prefix=".codex-template-", dir=instance) as directory:
        staged = Path(directory) / "harness"
        shutil.copytree(template, staged, ignore=shutil.ignore_patterns(*TEMPLATE_IGNORES))
        record = codex.configure(staged, argv[1], node=argv[0], env={"PATH": os.defpath},
                                 sandbox_only=sandbox_only)
        _check_binding(record, argv, expected_version)
        manifest_sha = digest(staged / "harness.json")
        updated = instance / f"harness-{manifest_sha}"
        created = not os.path.lexists(updated)
        if created:
            staged.rename(updated)
        elif (updated.resolve() != updated or not updated.is_dir()
              or source_fingerprint(updated) != source_fingerprint(staged)):
            raise ValueError(f"cannot reuse conflicting Codex adapter seed: {updated}")
        try:
            atomic_json(receipt_path, {**receipt, "seed": updated.name, "manifest_sha256": manifest_sha})
        except BaseException:
            if created and json.loads(receipt_path.read_text()).get("seed") != updated.name:
                shutil.rmtree(updated)
            raise
    return updated


def _version_key(version: str) -> tuple:
    base, _, prerelease = version.partition("-")
    identifiers = tuple((0, int(part)) if part.isdigit() else (1, part)
                        for part in prerelease.split(".")) if prerelease else ()
    return tuple(map(int, base.split("."))), not prerelease, identifiers


def verified_versions(name, mode=None):
    if name == "pi":
        return pi.RELEASES if mode == "fixed" else pi.pi_runtime.SOURCE_RELEASES
    if name == "opencode":
        return opencode.RELEASES if mode == "fixed" else opencode.SOURCE_RELEASES
    return {"loop": loop.RELEASES, "openclaw": openclaw.RELEASES, "codex": CODEX_RELEASES,
            "claude-code": CLAUDE_RELEASES, "deepseek-harness": DSH_RELEASES, "oh-my-pi": omp.RELEASES,
            "hermes-agent": hermes.RELEASES}[name]


def install_harness(name: str, version: str, root: Path, *, mode: str | None = None) -> Path:
    modes = installation_store.MODES.get(name, ())
    normalized_version = version.removeprefix("v")
    if mode is None and len(modes) > 1:
        verified_modes = (choice for choice in modes if normalized_version in verified_versions(name, choice))
        mode = next(verified_modes, modes[0])
    harness = _install_harness(name, version, root, mode=mode)
    if modes and name != "codex":
        installation_store.publish(root, name, normalized_version, mode or modes[0], harness)
    return harness


def _install_harness(name: str, version: str, root: Path, *, mode: str | None) -> Path:
    if name not in LABELS:
        raise ValueError(f"unknown base harness {name!r}")
    if mode is not None and len(installation_store.MODES.get(name, ())) != 2:
        raise ValueError("--mode is only supported for pi, opencode and hermes-agent")
    if name == "loop":
        return loop.install(version, root)
    if name == "pi":
        return pi.install(version, root, mode=mode, provision_node=_toolchain)
    if name == "opencode":
        return opencode.install(version, root, mode=mode)
    if name == "oh-my-pi":
        return omp.install(version, root)
    if name == "hermes-agent":
        return hermes.install(version, root, mode=mode or "editable")
    recipe = _recipe(name, version)
    if name == "codex":
        template = ROOT / "base_harness/codex"
        helper, source = codex._adapter, None
        entrypoint, expected_version = "bin/codex.js", f"codex-cli {version}"
    elif name == "deepseek-harness":
        template = dsh.TEMPLATE
        helper, source = dsh._helper, None
        entrypoint, expected_version = "lib/bin.js", version
    elif name == "claude-code":
        template = ROOT / "base_harness/claude-code"
        helper, source = claude._helper, None
        entrypoint, expected_version = "claude", version
    else:
        template = openclaw.TEMPLATE
        helper, source = openclaw._helper, openclaw.source_identity(version)
        entrypoint, expected_version = "openclaw.mjs", version
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError(f"{name} installation currently supports Linux x86-64")
    root = root.expanduser().resolve()
    forbidden = (ROOT, main_checkout(ROOT))
    if root.is_relative_to("/tmp") or any(root.is_relative_to(path) or path.is_relative_to(root)
                                         for path in forbidden):
        raise ValueError("choose an installation root outside /tmp and the platform checkout")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    helper(template).validate_binding(root, forbidden=forbidden)
    with locked(root, timeout_s=1800):
        release = root / name / version
        if release.resolve() != release:
            raise ValueError(f"{name} release must be stored inside the installation root: {release}")
        release.mkdir(parents=True, exist_ok=True)
        receipt_path = release / "installation.json"
        if receipt_path.is_symlink():
            raise ValueError(f"{name} installation receipt must be an owned file: {receipt_path}")
        node_root = _toolchain(root)
        node = node_root / "bin/node"
        launcher_path = Path("package/node_modules") / recipe.package / entrypoint
        prefix = [] if name == "claude-code" else [str(node)]
        if source is None and recipe.integrity is None:
            print(f"Warning: {LABELS[name]} {version} is unverified. Trying its adapter.", file=sys.stderr)
        archived_receipt = None
        if receipt_path.exists():
            harness, receipt = _existing(receipt_path, recipe)
            record = helper(harness).resolve(harness, {})
            argv = [*prefix, str(harness.parent / launcher_path)]
            _check_binding(record, argv, expected_version)
            if source is None:
                if name == "codex":
                    if _codex_template_needs_refresh(harness, template):
                        harness = _refresh_codex_template(template, harness, receipt_path, receipt,
                                                          argv, expected_version,
                                                          sandbox_only=recipe.integrity is None)
                    installation_store.publish(root, name, version, "fixed", harness)
                return harness
            installed_source = record["source_identity"]
            if recipe.integrity is None or installed_source == source:
                openclaw.warn_unverified(installed_source)
                return harness
            if installed_source.get("verified") is not False or installed_source.get("upstream_commit") is not None:
                raise ValueError(f"installed OpenClaw source identity differs from the verified release: {harness}")
            archived_receipt = harness.parent / receipt_path.name
            print(f"Preparing a new verified OpenClaw {version} installation.", file=sys.stderr)
        if source is not None:
            openclaw.warn_unverified(source)
        instance = Path(tempfile.mkdtemp(prefix="install-", dir=release))
        try:
            lockfile = _install_package(instance, node_root, recipe)
            launcher = instance / launcher_path
            harness = instance / "harness"
            shutil.copytree(template, harness, ignore=shutil.ignore_patterns(*TEMPLATE_IGNORES))
            env = {"PATH": os.defpath}
            if name == "deepseek-harness":
                record = dsh.configure(harness, lockfile.parent, str(node), npm_version=version)["identity"]
            elif name == "claude-code":
                record = claude.configure(harness, launcher, expected_version=version)
            elif source is None:
                record = codex.configure(harness, str(launcher), node=str(node), env=env,
                                         sandbox_only=recipe.integrity is None)
            else:
                record = openclaw.configure(harness, str(launcher), node=str(node),
                                             runtime_paths=(lockfile.parent,), env=env, version=version, warn=False)
            _check_binding(record, [*prefix, str(launcher)], expected_version)
            receipt = {"schema": 1, "version": version, "node_version": NODE_VERSION,
                       "npm_version": NPM_VERSION, "instance": instance.name,
                       "package_integrity": _locked_integrity(lockfile, recipe),
                       "lock_sha256": digest(lockfile), "manifest_sha256": digest(harness / "harness.json")}
            if archived_receipt is not None:
                # Keep the original receipt when the active path is atomically replaced.
                try:
                    os.link(receipt_path, archived_receipt, follow_symlinks=False)
                except FileExistsError:
                    if archived_receipt.is_symlink() or not archived_receipt.samefile(receipt_path):
                        raise ValueError(f"cannot preserve original OpenClaw receipt: {archived_receipt}")
            atomic_json(receipt_path, receipt)
        except BaseException:
            if not receipt_path.exists() or json.loads(receipt_path.read_text()).get("instance") != instance.name:
                shutil.rmtree(instance)
            raise
        if name == "codex":
            installation_store.publish(root, name, version, "fixed", harness)
        return harness


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="harnessgrad harness", description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("list", help="list verified harness versions")
    install = actions.add_parser("install", help="install and bind a harness version")
    catalogs = {"loop": loop.RELEASES, "openclaw": openclaw.RELEASES, "codex": CODEX_RELEASES,
                "opencode": dict.fromkeys((*opencode.RELEASES, *opencode.SOURCE_RELEASES)),
                "claude-code": CLAUDE_RELEASES, "deepseek-harness": DSH_RELEASES, "pi": dict.fromkeys((*pi.RELEASES, *pi.pi_runtime.SOURCE_RELEASES)),
                "oh-my-pi": omp.RELEASES, "hermes-agent": hermes.RELEASES}
    install.add_argument("harness", choices=catalogs)
    install.add_argument("--version", help="exact release version (default: latest verified version)")
    install.add_argument("--mode", choices=("editable", "fixed"),
                         help="installation mode for Pi, OpenCode and Hermes Agent "
                              "(default: editable unless the version is verified only for fixed)")
    install.add_argument("--install-root", type=Path, default=default_root())
    args = parser.parse_args(argv)
    if args.action == "list":
        for name, releases in catalogs.items():
            for version in releases:
                if name == "loop":
                    print(f"loop {version} (bundled Python source; prepare dependencies separately)")
                elif name == "pi":
                    modes = []
                    if version in pi.pi_runtime.SOURCE_RELEASES:
                        modes.append(f"editable Node.js {NODE_VERSION} on Linux x86-64")
                    if version in pi.RELEASES:
                        modes.append("fixed standalone release on Linux x86-64 and ARM64")
                    print(f"{name} {version} ({'; '.join(modes)})")
                elif name == "oh-my-pi":
                    print(f"{name} {version} (standalone Linux x86-64 release)")
                elif name == "opencode":
                    modes = []
                    if version in opencode.SOURCE_RELEASES:
                        modes.append(f"editable Bun {opencode.BUN_VERSION}")
                    if version in opencode.RELEASES:
                        modes.append("fixed GitHub Release")
                    print(f"{name} {version} ({'; '.join(modes)}, Linux x86-64)")
                elif name == "hermes-agent":
                    print(f"{name} {version} (editable or fixed, CPython {hermes.hermes_runtime.PYTHON}, Linux x86-64)")
                else:
                    print(f"{name} {version} (Node.js {NODE_VERSION}, npm {NPM_VERSION}, Linux x86-64)")
        return 0
    try:
        version = args.version
        if version is None:
            versions = verified_versions(args.harness, args.mode)
            version = max(versions, key=_version_key)
            name = LABELS[args.harness]
            print(f"Using latest verified {name} version {version} (--version omitted).", file=sys.stderr)
        mode = {"mode": args.mode} if args.mode is not None else {}
        harness = install_harness(args.harness, version, args.install_root, **mode)
    except (OSError, ValueError, KeyError, RuntimeError, tarfile.TarError, subprocess.SubprocessError) as exc:
        print(f"{parser.prog}: {exc}", file=sys.stderr)
        return 1
    print(harness)
    return 0
