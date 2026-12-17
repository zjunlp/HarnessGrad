"""Manage installed base runtimes and prepare experiment adapters."""
from __future__ import annotations

import argparse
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
from harnessgrad.execution import node_toolchain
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
from tools.harness_setup import installation_store, npm_release, portable, runtime_receipt
from tools.harness_setup.npm_release import (
    CLAUDE_RELEASES, CODEX_PACKAGE, CODEX_RELEASES, DSH_RELEASES, NpmRelease,
    locked_integrity as _locked_integrity, recipe_for as _recipe,
)

ROOT = Path(__file__).resolve().parents[1]
LABELS = {"loop": "Loop", "openclaw": "OpenClaw", "codex": "Codex", "opencode": "OpenCode",
          "claude-code": "Claude Code", "deepseek-harness": "DeepSeek Harness", "pi": "Pi", "oh-my-pi": "Oh My Pi",
          "hermes-agent": "Hermes Agent"}
TEMPLATE_IGNORES = (".git", ".env", ".state", "__pycache__", "*.pyc")


def default_root() -> Path:
    custom = os.environ.get("HG_HARNESS_INSTALL_ROOT") or os.environ.get("HG_CONSOLE_HARNESS_INSTALL_ROOT")
    if custom:
        return Path(custom).expanduser().resolve()
    data_home = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return data_home / "harnessgrad" / "base-harnesses"


def _npm_argv(node_root: Path) -> list[str]:
    return [str(node_root / "bin/node"), str(node_root / "lib/node_modules/npm/bin/npm-cli.js")]


def _check_toolchain(node_root: Path, toolchain: node_toolchain.NodeToolchain) -> None:
    npm = _npm_argv(node_root)
    with tempfile.TemporaryDirectory(prefix="hg-node-version-") as home:
        env = {"PATH": os.defpath, "HOME": home, "NODE_DISABLE_COMPILE_CACHE": "1"}
        for argv, version in ((npm[:1], f"v{toolchain.node_version}"), (npm, toolchain.npm_version)):
            actual = subprocess.check_output([*argv, "--version"], cwd=home, env=env,
                                             text=True, errors="strict", timeout=20).strip()
            if actual != version:
                raise ValueError(f"{Path(argv[-1]).name} version mismatch: expected {version}, found {actual}")


def _installed_toolchain(root: Path, toolchain: node_toolchain.NodeToolchain) -> Path:
    target = root / toolchain.dist
    if target.is_symlink() or not target.is_dir():
        raise ValueError(f"Recorded Node.js installation must be an owned directory: {target}")
    node, npm = map(Path, _npm_argv(target))
    manifest = target / ".harnessgrad-node.json"
    for file in (node, npm, manifest):
        if file.resolve() != file or not file.is_file():
            raise ValueError(f"Expected an owned Node toolchain file: {file}")
    receipt = json.loads(manifest.read_text())
    expected = {"archive_sha256": toolchain.archive_sha256, "node_sha256": digest(node), "npm_sha256": digest(npm)}
    if receipt != expected:
        raise ValueError(f"installed Node executable or npm launcher changed: {target}")
    _check_toolchain(target, toolchain)
    return target


def _toolchain(root: Path) -> Path:
    toolchain = node_toolchain.DEFAULT
    target = root / toolchain.dist
    if target.exists() or target.is_symlink():
        return _installed_toolchain(root, toolchain)

    with tempfile.TemporaryDirectory(prefix=".node-download-", dir=root) as temporary:
        staging = Path(temporary)
        archive = staging / f"{toolchain.dist}.tar.xz"
        url = f"https://nodejs.org/dist/v{toolchain.node_version}/{archive.name}"
        print(f"Downloading Node.js {toolchain.node_version}", file=sys.stderr)
        with urlopen(url, timeout=45) as response, archive.open("wb") as stream:
            shutil.copyfileobj(response, stream)
        if digest(archive) != toolchain.archive_sha256:
            raise ValueError("Node release archive SHA-256 mismatch")
        with tarfile.open(archive) as source:
            source.extractall(staging, filter="data")
        extracted = staging / toolchain.dist
        _check_toolchain(extracted, toolchain)
        node, npm = map(Path, _npm_argv(extracted))
        atomic_json(extracted / ".harnessgrad-node.json",
                    {"archive_sha256": toolchain.archive_sha256, "node_sha256": digest(node), "npm_sha256": digest(npm)})
        extracted.rename(target)
    return target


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


def _publish_npm_runtime(path: Path, record: dict) -> None:
    path.parent.mkdir(mode=0o700, exist_ok=True)
    if path.resolve() != path:
        raise ValueError(f"invalid runtime receipt path: {path}")
    atomic_json(path, record)


def _existing(receipt_path: Path, release: NpmRelease) -> tuple[Path, dict]:
    receipt = json.loads(receipt_path.read_text())
    name = receipt.get("instance")
    if (receipt.get("schema") != 1 or receipt.get("version") != release.version or not isinstance(name, str)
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
        return pi.RELEASES if mode != "editable" else pi.pi_runtime.SOURCE_RELEASES
    if name == "opencode":
        return opencode.RELEASES if mode != "editable" else opencode.SOURCE_RELEASES
    return {"loop": loop.RELEASES, "openclaw": openclaw.RELEASES, "codex": CODEX_RELEASES,
            "claude-code": CLAUDE_RELEASES, "deepseek-harness": DSH_RELEASES, "oh-my-pi": omp.RELEASES,
            "hermes-agent": hermes.RELEASES}[name]


def install_harness(name: str, version: str, root: Path, *, mode: str | None = None,
                    runtime_only: bool = False, offline: bool = False) -> Path:
    """Install a fixed runtime by default. Editable source is always opt-in."""
    if name not in LABELS:
        raise ValueError(f"unknown base harness {name!r}")
    modes = installation_store.MODES.get(name, ())
    if mode is not None and mode not in modes:
        raise ValueError(f"{name} does not support --mode {mode}")
    if modes:
        mode = mode or modes[0]
    if runtime_only and mode != "fixed":
        raise ValueError("--runtime-only requires a fixed external harness")
    normalized_version = version.removeprefix("v")
    options = {"runtime_only": True} if runtime_only else {}
    if offline:
        if mode != "fixed" or normalized_version not in verified_versions(name, mode):
            raise ValueError("--offline requires a verified fixed release")
        found = runtime_receipt.read(root, name, normalized_version, validate=False)
        if not found or found[0]["schema"] != 2:
            raise ValueError("--offline requires an installed portable (schema 2) runtime at this location")
        options["offline"] = True
    harness = _install_harness(name, version, root, mode=mode, **options)
    # Portable bindings own their local index. Legacy Codex also publishes
    # inside its lock. Keep the original selector for in-store source seeds.
    if (modes and not runtime_only and name != "codex"
            and harness.is_relative_to(root.expanduser().resolve())):
        installation_store.publish(root, name, normalized_version, mode, harness)
    return harness


def _install_harness(name: str, version: str, root: Path, *, mode: str | None,
                     runtime_only: bool = False, offline: bool = False) -> Path:
    if name == "loop":
        return loop.install(version, root)
    options = {"runtime_only": True} if runtime_only else {}
    if offline:
        options["offline"] = True
    if name == "pi":
        return pi.install(version, root, mode=mode, provision_node=_toolchain, **options)
    if name == "opencode":
        return opencode.install(version, root, mode=mode, **options)
    if name == "oh-my-pi":
        return omp.install(version, root, **options)
    if name == "hermes-agent":
        return hermes.install(version, root, mode=mode, **options)
    return _install_npm(name, version, root, runtime_only=runtime_only, offline=offline)


def _configure_npm(name: str, recipe: NpmRelease, instance: Path, harness: Path,
                   node_root: Path | None) -> None:
    version = recipe.version
    launcher = instance / npm_release.launcher(name, recipe)
    node = str(node_root / "bin/node") if node_root else None
    env = {"PATH": os.defpath}
    if name == "deepseek-harness":
        record = dsh.configure(harness, instance / "package", node, npm_version=version)["identity"]
    elif name == "claude-code":
        record = claude.configure(harness, launcher, expected_version=version)
    elif name == "codex":
        record = codex.configure(harness, str(launcher), node=node, env=env,
                                 sandbox_only=recipe.integrity is None)
    else:
        record = openclaw.configure(harness, str(launcher), node=node,
                                     runtime_paths=(instance / "package",), env=env, version=version, warn=False)
    argv = [str(launcher)] if name == "claude-code" else [node, str(launcher)]
    _check_binding(record, argv, f"codex-cli {version}" if name == "codex" else version)


def _new_npm_payload(name: str, recipe: NpmRelease, release: Path, native_path: Path, node_root: Path) -> dict:
    instance = Path(tempfile.mkdtemp(prefix="install-", dir=release))
    try:
        _install_package(instance, node_root, recipe)
        record = npm_release.runtime_record(name, recipe, instance, node_toolchain.DEFAULT)
        payload = portable.seal(record, release, instance / "package")
        _publish_npm_runtime(native_path, payload)
        return payload
    except BaseException:
        if not native_path.exists():
            shutil.rmtree(instance)
        raise


def _install_npm(name: str, version: str, root: Path, *, runtime_only: bool, offline: bool = False) -> Path:
    recipe = _recipe(name, version)
    if name == "codex":
        template = ROOT / "base_harness/codex"
        helper, source = codex._adapter, None
        expected_version = f"codex-cli {version}"
    elif name == "deepseek-harness":
        template = dsh.TEMPLATE
        helper, source = dsh._helper, None
        expected_version = version
    elif name == "claude-code":
        template = ROOT / "base_harness/claude-code"
        helper, source = claude._helper, None
        expected_version = version
    else:
        template = openclaw.TEMPLATE
        helper, source = openclaw._helper, openclaw.source_identity(version)
        expected_version = version
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError(f"{name} installation currently supports Linux x86-64")
    root = root.expanduser().resolve()
    forbidden = (ROOT, main_checkout(ROOT))
    if root.is_relative_to("/tmp") or any(root.is_relative_to(path) or path.is_relative_to(root)
                                         for path in forbidden):
        raise ValueError("choose an installation root outside /tmp and the platform checkout")
    if not offline:
        root.mkdir(parents=True, exist_ok=True, mode=0o700)
    helper(template).validate_binding(root, forbidden=forbidden)
    release = root / name / version
    native_path = release / platform.machine() / "runtime.json"

    def prepare(receipt, node_root=None):
        instance = release / receipt["instance"]
        if node_root is None and name != "claude-code" and not (runtime_only and name == "codex"):
            node_root = _installed_toolchain(root, npm_release.receipt_toolchain(receipt))
        if runtime_only:
            return instance / "package"
        return portable.bind(root, receipt, template,
                             lambda target: _configure_npm(name, recipe, instance, target, node_root),
                             offline=offline)

    # Never create the shared installation lock when rebinding a read-only store.
    if native_path.is_file() and installation_store._json(native_path).get("schema") == 2:
        return prepare(npm_release.read_runtime(native_path, name, recipe))
    if offline:
        raise ValueError("No portable npm release available offline")
    with locked(root, timeout_s=1800):
        if release.resolve() != release:
            raise ValueError(f"{name} release must be stored inside the installation root: {release}")
        release.mkdir(parents=True, exist_ok=True)
        receipt_path = release / "installation.json"
        if receipt_path.is_symlink():
            raise ValueError(f"{name} installation receipt must be an owned file: {receipt_path}")
        launcher_path = npm_release.launcher(name, recipe)
        if source is None and recipe.integrity is None:
            print(f"Warning: {LABELS[name]} {version} is unverified. Trying its adapter.", file=sys.stderr)
        native = npm_release.read_runtime(native_path, name, recipe)
        if native and native["schema"] == 2:
            return prepare(native)
        if not native and not receipt_path.exists() and recipe.integrity is not None:
            node_root = _toolchain(root)
            return prepare(_new_npm_payload(name, recipe, release, native_path, node_root), node_root)
        # A legacy release must retain its original seed, version admission and
        # receipts. Unverified packages cannot be promoted just by rehashing.
        if runtime_only and native:
            # The native Codex and Claude executables run without Node.
            if name not in ("codex", "claude-code"):
                _installed_toolchain(root, npm_release.receipt_toolchain(native))
            return release / native["instance"] / "package"

        archived_receipt = None
        if receipt_path.exists():
            harness, receipt = _existing(receipt_path, recipe)
            instance = harness.parent
            if native and native["instance"] != instance.name:
                # A process can exit between the two atomic writes when replacing
                # an unverified OpenClaw installation. Only accept that transition
                # if the previous active receipt was archived at its own instance.
                archived = release / native["instance"] / receipt_path.name
                if (source is None or native["verified"] or archived.resolve() != archived
                        or not archived.is_file() or json.loads(archived.read_bytes()).get("instance") != native["instance"]):
                    raise ValueError(f"{name} runtime and experiment adapter use different installations")
                native = None
            toolchain = npm_release.receipt_toolchain(receipt)
            if native and npm_release.receipt_toolchain(native) != toolchain:
                raise ValueError(f"{name} runtime and experiment adapter use different Node.js toolchains")
            node = _installed_toolchain(root, toolchain) / "bin/node"
            prefix = [] if name == "claude-code" else [str(node)]
            record = helper(harness).resolve(harness, {})
            argv = [*prefix, str(instance / launcher_path)]
            _check_binding(record, argv, expected_version)
            installed_source = record.get("source_identity")
            if runtime_only or source is None or recipe.integrity is None or installed_source == source:
                if native is None:
                    payload = npm_release.runtime_record(name, recipe, instance, toolchain)
                    if source is not None and installed_source.get("verified") is False:
                        payload["verified"] = False
                    _publish_npm_runtime(native_path, payload)
                if runtime_only:
                    return instance / "package"
                if name == "codex":
                    if _codex_template_needs_refresh(harness, template):
                        harness = _refresh_codex_template(template, harness, receipt_path, receipt,
                                                          argv, expected_version,
                                                          sandbox_only=recipe.integrity is None)
                    installation_store.publish(root, name, version, "fixed", harness)
                if source is not None:
                    openclaw.warn_unverified(installed_source)
                return harness
            if installed_source.get("verified") is not False or installed_source.get("upstream_commit") is not None:
                raise ValueError(f"installed OpenClaw source identity differs from the verified release: {harness}")
            archived_receipt = instance / receipt_path.name
            print(f"Preparing a new verified OpenClaw {version} installation.", file=sys.stderr)
        if source is not None:
            openclaw.warn_unverified(source)
        # A previous runtime-only install already owns its npm tree. Binding a
        # new adapter must neither download nor delete that tree on failure.
        reuse = native is not None and archived_receipt is None
        if reuse:
            toolchain = npm_release.receipt_toolchain(native)
            node_root = _installed_toolchain(root, toolchain)
        else:
            toolchain = node_toolchain.DEFAULT
            node_root = _toolchain(root)
        instance = release / native["instance"] if reuse else Path(tempfile.mkdtemp(prefix="install-", dir=release))
        harness = instance / "harness"
        if reuse and os.path.lexists(harness):
            raise ValueError(f"unregistered experiment adapter at {harness}")
        try:
            if not reuse:
                _install_package(instance, node_root, recipe)
            if runtime_only:
                _publish_npm_runtime(native_path, npm_release.runtime_record(name, recipe, instance, toolchain))
                return instance / "package"
            shutil.copytree(template, harness, ignore=shutil.ignore_patterns(*TEMPLATE_IGNORES))
            _configure_npm(name, recipe, instance, harness, node_root)
            payload = native if reuse else npm_release.runtime_record(name, recipe, instance, toolchain)
            receipt = {key: payload[key] for key in ("schema", "version", "node_version", "npm_version",
                                                      "instance", "package_integrity", "lock_sha256")}
            receipt["manifest_sha256"] = digest(harness / "harness.json")
            if archived_receipt is not None:
                # Keep the original receipt when the active path is atomically replaced.
                try:
                    os.link(receipt_path, archived_receipt, follow_symlinks=False)
                except FileExistsError:
                    if archived_receipt.is_symlink() or not archived_receipt.samefile(receipt_path):
                        raise ValueError(f"cannot preserve original OpenClaw receipt: {archived_receipt}")
            atomic_json(receipt_path, receipt)
            if not reuse:
                try:
                    _publish_npm_runtime(native_path, payload)
                except BaseException:
                    # Do not leave a promoted adapter paired with the old runtime.
                    if archived_receipt is not None:
                        atomic_json(receipt_path, json.loads(archived_receipt.read_bytes()))
                    else:
                        receipt_path.unlink()
                    raise
        except BaseException:
            if not receipt_path.exists() or json.loads(receipt_path.read_text()).get("instance") != instance.name:
                if reuse:
                    shutil.rmtree(harness, ignore_errors=True)
                else:
                    shutil.rmtree(instance)
            raise
        if name == "codex":
            installation_store.publish(root, name, version, "fixed", harness)
        return harness


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="harnessgrad harness", description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    show = actions.add_parser("list", help="list locally installed versions")
    show.add_argument("--available", action="store_true", help="show verified releases available for installation")
    info = actions.add_parser("info", help="show local runtime and adapter details")
    info.add_argument("harness", choices=LABELS)
    doctor = actions.add_parser("doctor", help="check local installation integrity")
    doctor.add_argument("harness", choices=LABELS, nargs="?")
    for command in (show, info, doctor):
        command.add_argument("--install-root", type=Path, default=default_root())
        command.add_argument("--json", action="store_true", help="print the local inventory as JSON")
    for command in (info, doctor):
        command.add_argument("--version", help="filter by exact installed version")
        command.add_argument("--mode", choices=("fixed", "editable"))
    install = actions.add_parser("install", help="install and bind a harness version")
    catalogs = {"loop": loop.RELEASES, "openclaw": openclaw.RELEASES, "codex": CODEX_RELEASES,
                "opencode": dict.fromkeys((*opencode.RELEASES, *opencode.SOURCE_RELEASES)),
                "claude-code": CLAUDE_RELEASES, "deepseek-harness": DSH_RELEASES, "pi": dict.fromkeys((*pi.RELEASES, *pi.pi_runtime.SOURCE_RELEASES)),
                "oh-my-pi": omp.RELEASES, "hermes-agent": hermes.RELEASES}
    install.add_argument("harness", choices=catalogs)
    install.add_argument("--version", help="exact release version (default: latest verified version)")
    install.add_argument("--mode", choices=("fixed", "editable"),
                         help="default: fixed. Pi, OpenCode and Hermes Agent also support editable source")
    install.add_argument("--offline", action="store_true",
                         help="rebind a verified fixed installation from local sealed sources (requires --version)")
    install.add_argument("--runtime-only", action="store_true",
                         help="install only the fixed runtime, without preparing an experiment adapter")
    install.add_argument("--install-root", type=Path, default=default_root())
    args = parser.parse_args(argv)
    if args.action == "list" and args.available:
        if args.json:
            print(json.dumps({name: list(versions) for name, versions in catalogs.items()}))
            return 0
        toolchain = node_toolchain.DEFAULT
        node_summary = f"Node.js {toolchain.node_version}, npm {toolchain.npm_version}"
        for name, releases in catalogs.items():
            for version in releases:
                if name == "loop":
                    print(f"loop {version} (bundled Python source; prepare dependencies separately)")
                elif name == "pi":
                    modes = []
                    if version in pi.pi_runtime.SOURCE_RELEASES:
                        modes.append(f"editable {node_summary} on Linux x86-64")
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
                    print(f"{name} {version} ({node_summary}, Linux x86-64)")
        return 0
    try:
        if args.action != "install":
            from tools.harness_setup.inventory import report
            return report(args.action, args.install_root.expanduser().resolve(), getattr(args, "harness", None),
                          getattr(args, "version", None), getattr(args, "mode", None), as_json=args.json,
                          verified_versions=verified_versions, version_key=_version_key)
        version = args.version
        if args.offline and version is None:
            raise ValueError("--offline requires --version with an exact installed release")
        if version is None:
            versions = verified_versions(args.harness, args.mode)
            version = max(versions, key=_version_key)
            name = LABELS[args.harness]
            print(f"Using latest verified {name} version {version} (--version omitted).", file=sys.stderr)
        mode = {"mode": args.mode} if args.mode is not None else {}
        if args.offline:
            mode["offline"] = True
        if args.runtime_only:
            mode["runtime_only"] = True
        harness = install_harness(args.harness, version, args.install_root, **mode)
    except (OSError, ValueError, KeyError, RuntimeError, tarfile.TarError, subprocess.SubprocessError) as exc:
        print(f"{parser.prog}: {exc}", file=sys.stderr)
        return 1
    print(harness)
    return 0
