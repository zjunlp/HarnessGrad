"""Offline npm workspace dependencies for editable Pi candidates."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import tempfile
from urllib.parse import urlsplit

from base_harness.pi import pi_runtime
from eval.ckpt.source_tree import BUN_GENERATED, runtime_spec
from eval.containers import sandbox
from harnessgrad.execution import node_toolchain
from harnessgrad.execution.python_runtime.python_artifacts import (
    atomic_json, digest, file_digest_cache, freeze, frozen_inventory_device, inventory_digest,
    locked, remove_instance,
)
from harnessgrad.paths import main_checkout

ROOT = Path(__file__).resolve().parents[2]
# Pi v1.6.0 alone has about 39,000 dependency files in its Linux installation.
_dependency_digest = file_digest_cache(maxsize=65536)


class DependenciesMissing(ValueError):
    pass


def owns_source(manifest):
    runtime = manifest.get("runtime") if isinstance(manifest, dict) else None
    return isinstance(runtime, dict) and runtime.get("kind") == "npm"


def _input_path(value):
    if not isinstance(value, str) or not value:
        raise ValueError("Pi npm lock contains an unsafe relative path")
    path = PurePosixPath(value)
    if (path == PurePosixPath(".") or path.is_absolute() or path.as_posix() != value or ".." in path.parts
            or "\\" in value or "\x00" in value):
        raise ValueError("Pi npm lock contains an unsafe relative path")
    return path


def _inputs(source):
    lock = source / "package-lock.json"
    if not lock.is_file() or lock.resolve() != lock:
        raise ValueError("Pi editable mode requires an owned package-lock.json")
    package_lock = json.loads(lock.read_text())
    if (not isinstance(package_lock, dict) or package_lock.get("lockfileVersion") != 3
            or not isinstance(package_lock.get("packages"), dict)):
        raise ValueError("Pi editable mode requires an npm v3 workspace lock")
    for name, package in package_lock["packages"].items():
        if name:
            _input_path(name)
        if not isinstance(package, dict):
            raise ValueError("Pi npm workspace lock entries must be objects")
        if package.get("link"):
            linked = source / _input_path(package.get("resolved"))
            if linked.resolve() != linked or not (linked / "package.json").is_file():
                raise ValueError("Pi npm workspace link must target an owned workspace")
        elif resolved := package.get("resolved"):
            url = urlsplit(resolved)
            integrity = package.get("integrity")
            if (url.scheme != "https" or url.netloc != "registry.npmjs.org" or url.query or url.fragment
                    or not isinstance(integrity, str) or not integrity.startswith("sha512-")):
                raise ValueError("Pi npm dependencies require an integrity-pinned npm registry archive")
    inputs = [lock]
    for directory, folders, files in os.walk(source, followlinks=False):
        folders[:] = sorted(set(folders) - BUN_GENERATED)
        for name in [*folders, *files]:
            path = Path(directory) / name
            if path.is_symlink():
                raise ValueError("Pi editable source must contain owned files and directories")
            if name in {"package.json", ".npmrc"} and name in files:
                inputs.append(path)
    return [(path.relative_to(source).as_posix(), digest(path)) for path in sorted(inputs)]


def _binding(repo):
    if runtime_spec(repo) != {"kind": "npm", "source": "pi"}:
        return None
    manifest = json.loads((repo / "harness.json").read_text())
    record = pi_runtime.editable(repo, manifest)
    node = Path(record["runtime_paths"][0])
    store = node.parent / "pi" / record["version"] / "x86_64" / "npm"
    blocked = (ROOT, main_checkout(ROOT), repo, Path("/usr"), Path("/etc"),
               Path("/proc"), Path("/sys"), Path("/dev"), Path("/run"),
               Path.home() / ".ssh", Path.home() / ".config")
    if os.environ.get("HARNESSGRAD_WORK_ROOT"):
        blocked += (Path(os.environ["HARNESSGRAD_WORK_ROOT"]).resolve(),)
    for path in (node, store):
        if (path.resolve() != path or any(c in str(path) for c in ",\n\r")
                or any(path.is_relative_to(p) or p.is_relative_to(path) for p in blocked)):
            raise ValueError("Pi Node.js and npm dependencies require dedicated installation storage")
    receipt = json.loads((node / ".harnessgrad-node.json").read_text())
    toolchain = node_toolchain.recorded(record["node_version"], record["npm_version"])
    expected = {"archive_sha256": toolchain.archive_sha256, "node_sha256": record["node_sha256"],
                "npm_sha256": record["npm_sha256"]}
    if (receipt != expected or digest(node / "bin/node") != expected["node_sha256"]
            or digest(node / "lib/node_modules/npm/bin/npm-cli.js") != expected["npm_sha256"]):
        raise ValueError("Pi Node.js/npm toolchain changed after installation")
    source = repo / "pi"
    payload = ["pi-npm-1", record["node_sha256"], record["npm_sha256"], _inputs(source)]
    key = hashlib.sha256(json.dumps(payload, separators=(",", ":")).encode()).hexdigest()
    return source, node, store, key, record


def _inventory(layout, *, reuse_frozen=False):
    sha = hashlib.sha256()
    frozen_device = frozen_inventory_device(layout) if reuse_frozen else None
    for directory, folders, files in os.walk(layout, followlinks=False):
        folders.sort()
        for name in sorted(folders + files):
            path = Path(directory) / name
            info = path.lstat()
            mode = info.st_mode
            if stat.S_ISLNK(mode):
                value = os.readlink(path)
                if Path(value).is_absolute() or not path.resolve().is_relative_to(layout):
                    raise ValueError("A Pi npm dependency link escapes the installed workspace")
            elif stat.S_ISREG(mode):
                value = inventory_digest(path, info, frozen_device=frozen_device,
                                         cached_digest=_dependency_digest)
            elif stat.S_ISDIR(mode):
                value = None
            else:
                raise ValueError("Unsupported Pi npm dependency entry")
            row = (path.relative_to(layout).as_posix(), mode, value)
            sha.update(json.dumps(row, separators=(",", ":")).encode() + b"\n")
    return sha.hexdigest()


def _installed(source, store, key):
    instance = store / key
    if instance.resolve() != instance:
        raise ValueError("Pi npm publication must belong to the installation store")
    if not instance.exists():
        return None
    layout = instance / "workspace"
    receipt = json.loads((instance / "receipt.json").read_text())
    directories = receipt["directories"]
    if (not isinstance(directories, list) or not directories or len(set(directories)) != len(directories)
            or any(_input_path(rel).name != "node_modules" for rel in directories)):
        raise ValueError("Invalid Pi npm dependency layout")
    pairs = []
    for rel in directories:
        origin, target = layout / rel, source / rel
        if (origin.resolve() != origin or not origin.is_dir() or target.parent.resolve() != target.parent
                or not target.parent.is_dir()):
            raise ValueError("Pi npm dependency layout differs from candidate workspaces")
        pairs.append((origin, target))
    if receipt["tree_sha256"] != _inventory(layout, reuse_frozen=True):
        raise ValueError("Pi npm dependency contents changed after installation")
    return receipt["tree_sha256"], pairs


def prepare(repo, *, downloads=False):
    """Publish dependencies from a sandboxed npm ci, offline during experiments."""
    repo = Path(repo).resolve()
    binding = _binding(repo)
    if binding is None:
        return
    source, node, store, key, _record = binding
    if _installed(source, store, key) is not None:
        return
    store.mkdir(parents=True, exist_ok=True)
    with locked(store, timeout_s=900):
        if _installed(source, store, key) is not None:
            return
        cache = store / "cache"
        cache.mkdir(exist_ok=True)
        if cache.resolve() != cache:
            raise ValueError("Pi npm download cache must belong to the installation store")
        with tempfile.TemporaryDirectory(prefix=".prepare-", dir=store) as temporary:
            stage = Path(temporary)
            build, neutral, home = stage / "build", stage / "neutral", stage / "home"
            neutral.mkdir()
            home.mkdir()
            (home / "npmrc").touch()
            shutil.copytree(source, build, ignore=shutil.ignore_patterns(*BUN_GENERATED))
            env = {"PATH": os.pathsep.join((str(node / "bin"), os.defpath)), "HOME": str(home),
                   "NPM_CONFIG_CACHE": str(cache), "NODE_DISABLE_COMPILE_CACHE": "1",
                   "GIT_CONFIG_NOSYSTEM": "1", "GIT_TERMINAL_PROMPT": "0"}
            argv = [str(node / "bin/node"), str(node / "lib/node_modules/npm/bin/npm-cli.js"),
                    "ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-update-notifier",
                    "--registry=https://registry.npmjs.org", f"--userconfig={home / 'npmrc'}", "--globalconfig=/dev/null"]
            argv.append("--prefer-offline" if downloads else "--offline")
            try:
                result = sandbox.run(argv, platform=ROOT, work_root=neutral, task_dir=build, repo=neutral,
                                     cwd=build, env=env, runtime_paths=(node,), writable_paths=(home, cache),
                                     network=None if downloads else "none",
                                     timeout_s=900, platform_interpreter=False)
            except sandbox.SandboxUnavailable as exc:
                raise ValueError(f"Pi npm sandbox unavailable: {exc}") from exc
            if result.returncode:
                raise ValueError(f"Pi npm ci failed: {(result.stderr or result.stdout)[-2400:]}")
            instance = stage / "instance"
            layout = instance / "workspace"
            layout.mkdir(parents=True)
            entries = []
            for directory, folders, _files in os.walk(build, followlinks=False):
                if "node_modules" not in folders:
                    continue
                folders.remove("node_modules")
                original = Path(directory) / "node_modules"
                relative = original.relative_to(build)
                target = layout / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                original.rename(target)
                entries.append(relative.as_posix())
            if not entries:
                raise ValueError("npm did not prepare a Pi workspace")
            try:
                freeze(layout)
                atomic_json(instance / "receipt.json", {"directories": sorted(entries), "tree_sha256": _inventory(layout)})
                instance.rename(store / key)
            finally:
                if instance.exists():
                    remove_instance(instance)


def identity(repo, *, mount_paths=None):
    binding = _binding(Path(repo).resolve())
    if binding is None:
        return None
    source, _node, store, key, record = binding
    if record.get("verified") is False:
        receipt = store.parent / "editable" / pi_runtime.UNVERIFIED_RECEIPT
        if not receipt.is_file() or receipt.resolve() != receipt:
            raise ValueError("Unverified Pi source requires an external installation receipt")
        release = {name: record[name] for name in ("verified", "release_commit", "source_archive_sha256")}
        if json.loads(receipt.read_text()).get("release") != release:
            raise ValueError("Unverified Pi source differs from its external installation receipt")
    installed = _installed(source, store, key)
    if installed is None:
        raise DependenciesMissing("Pi npm dependencies are not prepared; reinstall Pi or prepare the candidate offline")
    if mount_paths is not None:
        mount_paths.extend(installed[1])
    return {**{k: v for k, v in record.items() if k != "argv"}, "cacheable": True,
            "dependency_key": key, "dependency_tree_sha256": installed[0]}


def overlays(repo):
    binding = _binding(Path(repo).resolve())
    if binding is None:
        return ()
    source, _node, store, key, _record = binding
    installed = _installed(source, store, key)
    if installed is None:
        raise ValueError("Pi npm dependencies are not prepared")
    return mount_points(installed[1])


def mount_points(paths):
    for origin, target in paths:
        if origin.resolve() != origin or not origin.is_dir():
            raise ValueError("Pi npm dependency directory changed before mounting")
        if (target.parent.resolve() != target.parent or target.is_symlink()
                or (target.exists() and (not target.is_dir() or any(target.iterdir())))):
            raise ValueError("Pi npm mount point must be an empty owned directory")
        target.mkdir(exist_ok=True)
    return tuple(paths)
