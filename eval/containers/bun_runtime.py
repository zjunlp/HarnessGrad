"""Offline Bun dependency preparation at the trusted platform boundary.

Candidates contain source, never a copied installation. Bun re-links cached
third-party packages and resolves workspace links against this candidate.
Neither lifecycle scripts nor package downloads are permitted here.
"""
from __future__ import annotations

from contextlib import ExitStack
import errno
from functools import lru_cache
import hashlib
import json
import os
import platform
import re
import shutil
import stat
import subprocess
import tempfile
import time
from pathlib import Path

from eval.ckpt.source_tree import runtime_spec, BUN_GENERATED
from eval.ckpt.bun_dependencies import (RuntimeUnavailable, _module_dirs, attach_layout,
                                        dependency_identity)


MINIMUM_INSTALL_VERSION = (1, 4, 4)
MANAGED_BUN_VERSION = "1.4.4"
MANAGED_BUN_SHA256 = "10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235"


def _file_stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size,
            info.st_mtime_ns, info.st_ctime_ns)


def _stamp_entry(digest, relative, info):
    digest.update(os.fsencode(relative) + b"\0" + repr(_file_stamp(info)).encode() + b"\0")


def _raise_walk_error(error):
    raise error


def _source_stamp(source):
    digest = hashlib.sha256()
    for directory, dirs, files in os.walk(source, onerror=_raise_walk_error):
        dirs[:] = sorted(d for d in dirs if d not in BUN_GENERATED)
        for name in sorted(dirs + files):
            path = Path(directory) / name
            relative = path.relative_to(source)
            info = path.lstat()
            if not stat.S_ISDIR(info.st_mode):
                _stamp_entry(digest, relative, info)
            if stat.S_ISLNK(info.st_mode):
                target = path.resolve()
                if not target.is_relative_to(source):
                    raise RuntimeUnavailable(f"Bun source link escapes candidate: {relative}")
                if target.exists():
                    _stamp_entry(digest, target.relative_to(source), target.stat())
    return digest.hexdigest()


def runtime_settings():
    bun = Path(os.environ.get("HG_BUN_BINARY") or shutil.which("bun") or "").resolve()
    cache_value = os.environ.get("HG_BUN_CACHE") or os.environ.get("BUN_INSTALL_CACHE_DIR")
    if not bun.is_file() or not cache_value or not Path(cache_value).is_dir():
        raise RuntimeUnavailable("Bun requires a configured Bun binary and a populated offline dependency cache")
    return bun, Path(cache_value).resolve()


def _settings(repo, spec):
    if "installation" not in spec:
        return runtime_settings()
    from harnessgrad.paths import main_checkout

    installation = Path(spec["installation"])
    platform_root = Path(__file__).resolve().parents[2]
    forbidden = [Path(repo).resolve(), platform_root, main_checkout(platform_root),
                 Path("/tmp"), Path("/var/tmp")]
    if os.environ.get("HARNESSGRAD_WORK_ROOT"):
        forbidden.append(Path(os.environ["HARNESSGRAD_WORK_ROOT"]).resolve())
    if installation.resolve() != installation or any(
        installation.is_relative_to(path) or path.is_relative_to(installation) for path in forbidden
    ):
        raise RuntimeUnavailable("Bun installation must be outside temporary, work and platform storage")
    bun, cache = installation / "bun", installation / "cache"
    if (not bun.is_file() or bun.is_symlink() or not cache.is_dir() or cache.is_symlink()
            or (installation / "bun-dependencies").is_symlink()
            or _binary_digest(bun, _file_stamp(bun.stat())) != MANAGED_BUN_SHA256):
        raise RuntimeUnavailable("Bun installation is missing its prepared cache or verified executable")
    return bun, cache


def _declared_roots(repo) -> list[Path]:
    """Read the manifest paths the platform binds read-only for external sources."""
    try:
        manifest = json.loads((Path(repo) / "harness.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    return [Path(str(entry)).expanduser() for entry in manifest.get("runtime_paths") or []]


def owned_source(repo):
    """The bun runtime spec and the source tree it names, inside the candidate or declared.

    Returns `(spec, source, entry, external)`. `external` is true when the source came from a
    declared `runtime_paths` entry rather than from the candidate itself; preparation and
    validation treat those two differently (an external tree is already installed and must not
    be written to).
    """
    spec = runtime_spec(repo)
    if spec is None or spec["kind"] != "bun":
        return None
    root = Path(repo).resolve()
    candidates = [root] + _declared_roots(root)
    for index, base in enumerate(candidates):
        base = base.resolve()
        # A declared entry may *be* the source tree, or may *contain* a directory named by
        # `runtime.source`. Both are unambiguous once the entrypoint has to exist inside it,
        # and the narrower one lets a manifest bind just the source directory.
        source = base if (index and base.name == spec["source"]) else (base / spec["source"]).resolve()
        if not index and not source.is_relative_to(root):
            continue
        entry = (source / spec["entrypoint"]).resolve()
        if not source.is_dir() or not entry.is_file():
            continue
        if not entry.is_relative_to(source):
            raise RuntimeUnavailable("Bun entry must belong to its declared source")
        if index and not (source == base or source.is_relative_to(base)):
            raise RuntimeUnavailable(
                f"Bun source escapes its declared runtime path: {source}")
        return spec, source, entry, bool(index)
    raise RuntimeUnavailable(
        "Bun source and entry must belong to this candidate, or be declared in "
        "harness.json's `runtime_paths`")


def admit(repo, env):
    """Resolve a declared Bun source and reject conflicting environment overrides."""
    try:
        spec = runtime_spec(repo)
        if spec is None or spec["kind"] != "bun":
            return {}
        _, source, entry, _external = owned_source(repo)
        for name, expected in (("HG_HARNESS_SOURCE", source), ("HG_HARNESS_ENTRYPOINT", entry)):
            if env.get(name) and Path(env[name]).resolve() != expected:
                raise RuntimeUnavailable(f"{name} differs from the declared Bun runtime")
        return {"HG_HARNESS_SOURCE": str(source), "HG_HARNESS_ENTRYPOINT": str(entry)}
    except (OSError, ValueError) as exc:
        raise RuntimeUnavailable(str(exc)) from exc


def _run(argv, *, cwd, env, timeout=120):
    try:
        result = subprocess.run(argv, cwd=cwd, env=env, capture_output=True,
                                text=True, errors="replace", timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise RuntimeUnavailable(f"Bun preparation failed: {type(exc).__name__}") from exc
    if result.returncode:
        # No credentials are passed to preparation; diagnostics are package/parser data.
        raise RuntimeUnavailable(f"Bun preparation exit {result.returncode}: {result.stderr[-1800:]}")
    return result.stdout


def validate_source(repo: Path, *, raise_runtime_errors: bool = False) -> list[str]:
    """Parse source; opt in to distinguishing syntax findings from runtime faults."""
    try:
        owned = owned_source(repo)
        if owned is None:
            return []
        spec, source, _, external = owned
        if external:
            # External trees are prepared by their installer and mounted read-only.
            return []
        bun, _ = _settings(repo, spec)
        problem = _parse_source(bun, _file_stamp(bun.stat()), source, _source_stamp(source))
        return [problem] if problem is not None else []
    except (ValueError, OSError) as exc:
        if raise_runtime_errors:
            raise RuntimeUnavailable(str(exc)) from exc
        return [str(exc)]


@lru_cache(maxsize=16)
def _parse_source(bun, binary_stamp, source, source_stamp):
    # Cache parser results in the platform process, keyed by the Bun and source snapshots.
    # Parse runtime source without importing or evaluating it.
    script = """const fs = require('fs'), path = require('path');
const root = process.argv[1];
const generated = new Set(JSON.parse(process.argv[2]));
function walk(dir) { for (const e of fs.readdirSync(dir, {withFileTypes:true})) {
 if (e.isDirectory() && generated.has(e.name)) continue;
 const p=path.join(dir,e.name);
 if(e.isDirectory()) walk(p);
 else if (/\\.[cm]?[jt]sx?$/.test(p) && !p.endsWith('.d.ts')) {
  const loader=p.endsWith('tsx')?'tsx':p.endsWith('jsx')?'jsx':p.endsWith('ts')?'ts':'js';
  try { new Bun.Transpiler({loader}).transformSync(fs.readFileSync(p,'utf8')); }
  catch(e) { console.log(JSON.stringify({syntax_error:p+': '+e.message})); process.exit(0); }
 }
}}
walk(root); console.log(JSON.stringify({ok:true}));"""
    with tempfile.TemporaryDirectory(prefix="hg-bun-parser-") as neutral:
        output = _run([str(bun), f"--config={os.devnull}", "--no-env-file", "--no-install",
                       "--no-macros", "-e", script, str(source), json.dumps(sorted(BUN_GENERATED))],
                      cwd=neutral, env={"PATH": os.environ.get("PATH", ""), "HOME": neutral})
    try:
        result = json.loads(output)
    except ValueError as exc:
        raise RuntimeUnavailable("Bun parser returned an invalid receipt") from exc
    if isinstance(result, dict) and isinstance(result.get("syntax_error"), str):
        return result["syntax_error"]
    if result != {"ok": True}:
        raise RuntimeUnavailable("Bun parser returned an invalid receipt")
    return None


def _dependency_layout(source, bun, cache, key, env, *, package):
    """Publish an atomic, dependency-only store and relocatable workspace layout."""
    import fcntl

    stores = cache.parent / "bun-dependencies"
    stores.mkdir(exist_ok=True)
    store = stores / key
    with store.with_suffix(".lock").open("a+b") as lock:
        fcntl.flock(lock, fcntl.LOCK_SH)
        try:
            return store, _verified_store(store, key), True
        except RuntimeUnavailable:
            pass
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeUnavailable(
                "Bun dependency store is in use; retry configuration after active tasks or setup finish") from exc
        # A lock upgrade is not atomic. Another setup may have repaired the store.
        try:
            return store, _verified_store(store, key), True
        except RuntimeUnavailable:
            pass  # An explicit setup can rebuild a missing or damaged store.
        with tempfile.TemporaryDirectory(prefix=key[:12] + "-", dir=stores) as temporary:
            staging = Path(temporary) / "store"
            staging.mkdir()
            build = staging / "build"
            shutil.copytree(source, build, symlinks=True,
                            ignore=shutil.ignore_patterns(*BUN_GENERATED, "_harnessgrad"))
            _run([str(bun), f"--config={os.devnull}", "--no-env-file", "install",
                  "--offline", "--frozen-lockfile", "--ignore-scripts", "--linker", "isolated",
                  "--backend", "copyfile", "--filter", package + "..."],
                 cwd=build, env={**env, "HOME": str(staging)})
            packages = build / "node_modules/.bun"
            if not packages.is_dir():
                raise RuntimeUnavailable("Bun isolated package store was not produced")
            # A shared package must not resolve a workspace from the build template.
            for path in packages.rglob("*"):
                if path.is_symlink() and not path.resolve().is_relative_to(packages):
                    raise RuntimeUnavailable("Third-party dependency store contains a workspace/external link")
            layout = []
            for directory in _module_dirs(build):
                relative = directory.relative_to(build)
                layout.append(relative.as_posix())
                shutil.copytree(directory, staging / "layout" / relative, symlinks=True,
                                ignore=shutil.ignore_patterns(".bun"))
            shutil.move(str(packages), staging / "packages")
            shutil.rmtree(build)
            (staging / "layout.json").write_text(json.dumps(layout))
            store_sha256 = store_digest(staging)
            (staging / "provenance.json").write_text(json.dumps({
                "dependency_key": key, "store_sha256": store_sha256}))
            # Keep the old tree in place until the replacement is complete.
            previous = Path(temporary) / "previous"
            if os.path.lexists(store):
                store.rename(previous)
            try:
                staging.rename(store)
            except OSError:
                if os.path.lexists(previous):
                    previous.rename(store)
                raise
    return store, store_sha256, False


def prepare(repo: Path, *, lifetime: ExitStack | None = None, environment=None) -> dict | None:
    """Prepare offline, keeping the store locked for the caller's lifetime if supplied."""
    try:
        with ExitStack() as pending:
            receipt = _prepare(repo, build=False, lifetime=pending, environment=environment)
            if lifetime is not None:
                lifetime.enter_context(pending.pop_all())
            return receipt
    except RuntimeUnavailable:
        raise
    except (OSError, ValueError) as exc:
        raise RuntimeUnavailable(f"Bun preparation failed: {type(exc).__name__}: {exc}") from exc


def configure(repo: Path) -> dict | None:
    """Explicit setup only: no network downloads or lifecycle scripts."""
    try:
        return _prepare(repo, build=True)
    except RuntimeUnavailable:
        raise
    except (OSError, ValueError) as exc:
        raise RuntimeUnavailable(f"Bun configuration failed: {type(exc).__name__}: {exc}") from exc


def identity(repo: Path) -> dict | None:
    """Read-only cache admission: verify the same runtime that a task would use."""
    try:
        receipt = _prepare(repo, build=False, attach=False)
        return receipt["identity"] if receipt else None
    except RuntimeUnavailable:
        raise
    except (OSError, ValueError) as exc:
        raise RuntimeUnavailable(f"Bun identity unavailable: {exc}") from exc


def file_digest(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


@lru_cache(maxsize=8)
def _binary_digest(bun, stamp):
    digest = file_digest(bun)
    if _file_stamp(bun.stat()) != stamp:
        raise RuntimeUnavailable("Bun executable changed during verification")
    return digest


def _store_entries(store):
    for path in sorted(store.rglob("*")):
        relative = path.relative_to(store).as_posix()
        if relative != "provenance.json":
            yield path, relative, path.lstat()


def _store_stamp(store):
    digest = hashlib.sha256()
    _stamp_entry(digest, ".", store.lstat())
    for _, relative, info in _store_entries(store):
        _stamp_entry(digest, relative, info)
    return digest.hexdigest()


def store_digest(store):
    """Reuse a content digest only while the full filesystem inventory matches."""
    store = Path(store)
    return _store_content_digest(store, _store_stamp(store))


@lru_cache(maxsize=16)
def _store_content_digest(store, stamp):
    digest = hashlib.sha256()
    for path, relative, info in _store_entries(store):
        if stat.S_ISLNK(info.st_mode):
            payload = ("link:" + os.readlink(path)).encode()
        elif stat.S_ISREG(info.st_mode):
            payload = ("file:" + str(stat.S_IMODE(info.st_mode)) + ":" + file_digest(path)).encode()
        elif stat.S_ISDIR(info.st_mode):
            payload = ("directory:" + str(stat.S_IMODE(info.st_mode))).encode()
        else:
            raise RuntimeUnavailable("Unsupported file type in prepared Bun store")
        digest.update(relative.encode() + b"\0" + payload + b"\0")
    if _store_stamp(store) != stamp:
        raise RuntimeUnavailable("Prepared Bun store changed during verification")
    return digest.hexdigest()


def _verified_store(store, key):
    provenance_path = store / "provenance.json"
    if not os.path.lexists(store):
        raise RuntimeUnavailable("Prepared Bun store missing; run tools/configure_bun_harness.py first")
    try:
        layout = store / "layout.json"
        packages = store / "packages"
        if (store.is_symlink() or provenance_path.is_symlink() or not provenance_path.is_file()
                or layout.is_symlink() or not layout.is_file()
                or packages.is_symlink() or not packages.is_dir()):
            raise ValueError("incomplete store")
        provenance = json.loads(provenance_path.read_text())
        if provenance == {"dependency_key": key, "store_sha256": store_digest(store)}:
            return provenance["store_sha256"]
    except (FileNotFoundError, ValueError):
        pass
    raise RuntimeUnavailable("Prepared Bun store identity mismatch; run tools/configure_bun_harness.py to rebuild it")


def _open_store_lock(store):
    lock = store.with_suffix(".lock")
    try:
        return lock.open("rb")
    except FileNotFoundError:
        # Older or copied stores may lack the sidecar. Both readers and writers
        # must use the same lock before validating or replacing the directory.
        try:
            return lock.open("a+b")
        except OSError as exc:
            if not isinstance(exc, PermissionError) and exc.errno != errno.EROFS:
                raise
            try:
                # A publisher may have created the lock between the two opens.
                return lock.open("rb")
            except FileNotFoundError:
                raise RuntimeUnavailable(
                    f"Missing Bun dependency store lock {lock}. Prepare the store in writable storage "
                    f"and publish {lock.name} alongside {store.name}/.") from exc


def lookup_store(cache, key, *, lifetime=None):
    import fcntl

    store = cache.parent / "bun-dependencies" / key
    if not os.path.lexists(store) and not store.with_suffix(".lock").is_file():
        raise RuntimeUnavailable("Prepared Bun store missing; run tools/configure_bun_harness.py first")
    with ExitStack() as pending:
        lock = pending.enter_context(_open_store_lock(store))
        fcntl.flock(lock, fcntl.LOCK_SH)
        digest = _verified_store(store, key)
        if lifetime is not None:
            lifetime.enter_context(pending.pop_all())
        return store, digest


def _owned_state(repo: Path) -> Path:
    """Never follow candidate-controlled links when writing a runtime receipt."""
    state = repo / ".state"
    receipt = state / "bun-runtime.json"
    if state.is_symlink() or (state.exists() and not state.is_dir()):
        raise RuntimeUnavailable("Bun state directory must belong to the candidate")
    if receipt.is_symlink() or (receipt.exists() and
                               (not receipt.is_file() or receipt.stat().st_nlink != 1)):
        raise RuntimeUnavailable("Bun state receipt must not link to another file")
    return state


def _prepare(repo: Path, *, build: bool, attach: bool = True, lifetime=None, environment=None) -> dict | None:
    declaration = runtime_spec(repo)
    if declaration is None or declaration["kind"] != "bun":
        return None
    owned = owned_source(repo)
    repo = repo.resolve()
    _owned_state(repo)
    spec, source, entry, external = owned
    if external:
        # **A declared external source is already installed; preparation is admitting it.**
        # Copying or linking into it would write to a tree the platform bound read-only, and
        # the offline store this function builds exists for candidates that carry their own
        # source and rely on a cache. This tree carries its own `node_modules`, so the receipt
        # names the paths the harness needs and nothing is touched.
        bun = Path(os.environ.get("HG_BUN_BINARY") or shutil.which("bun") or "").resolve()
        if not bun.is_file():
            raise RuntimeUnavailable(
                "An external Bun source needs a Bun binary; set HG_BUN_BINARY or put bun on PATH")
        with tempfile.TemporaryDirectory(prefix="hg-bun-version-") as neutral:
            version = _run([str(bun), f"--config={os.devnull}", "--no-env-file", "--no-install", "--no-macros", "--version"],
                           cwd=neutral, env={"PATH": os.defpath, "HOME": neutral}).strip()
        binary_sha256 = _binary_digest(bun, _file_stamp(bun.stat()))
        key = "external-" + hashlib.sha256(str(source).encode()).hexdigest()[:16]
        identity = {"kind": "bun", "binary_sha256": binary_sha256, "version": version,
                    "cacheable": False,
                    "dependency_key": key, "store_sha256": None, "declaration": spec,
                    "external_source": str(source), "system": platform.system(),
                    "arch": platform.machine(), "responses_overlay": None}
        return {"kind": "bun", "dependency_key": key, "bun_version": version,
                "identity": identity, "binary": str(bun), "execution_binary": str(bun),
                "source": str(source), "external": True, "offline": True,
                "installed": True, "cache_hit": True, "backend": "external-tree",
                "system": platform.system(), "arch": platform.machine(),
                "runtime_paths": [str(source), str(bun)], "seconds": 0.0}
    started = time.monotonic()
    bun, cache = _settings(repo, spec)
    from eval.containers import responses_overlay
    transport = responses_overlay.selected(bun, repo, environment=environment)
    if cache.is_relative_to(repo) or repo.is_relative_to(cache):
        raise RuntimeUnavailable("Bun dependency cache must be outside candidate source")
    env = {"PATH": os.environ.get("PATH", ""), "HOME": "/tmp",
           "BUN_INSTALL_CACHE_DIR": str(cache), "CI": "true"}
    version = _run([str(bun), f"--config={os.devnull}", "--version"], cwd=bun.parent, env=env).strip()
    if build:
        release = re.fullmatch(r"([0-9]+)\.([0-9]+)\.([0-9]+)(-[^+\s]+)?(?:\+\S+)?", version)
        number = tuple(map(int, release.groups()[:3])) if release else ()
        if number < MINIMUM_INSTALL_VERSION or (number == MINIMUM_INSTALL_VERSION and release[4]):
            minimum = ".".join(map(str, MINIMUM_INSTALL_VERSION))
            raise RuntimeUnavailable(f"Offline Bun dependency setup requires Bun {minimum} or newer (found {version!r})")
    if attach:
        problems = validate_source(repo)
        if problems:
            raise RuntimeUnavailable("; ".join(problems))
    binary_sha256 = _binary_digest(bun, _file_stamp(bun.stat()))
    key = dependency_identity(source, version, platform.system(), platform.machine(),
                              package=spec["package"], binary_sha256=binary_sha256)
    if not (source / "bun.lock").is_file():
        raise RuntimeUnavailable("Bun frozen bun.lock is required")
    if build:
        store, store_sha256, hit = _dependency_layout(source, bun, cache, key, env, package=spec["package"])
    else:
        store, store_sha256 = lookup_store(cache, key, lifetime=lifetime)
        hit = True
    # Recreate only link directories. Never trust a candidate-written cache stamp.
    if attach:
        attach_layout(source, store)
        for directory in _module_dirs(source):
            for link in directory.rglob("*"):
                if link.is_symlink() and not (link.resolve().is_relative_to(source)
                                             or link.resolve().is_relative_to(store)):
                    raise RuntimeUnavailable("Bun workspace link escapes candidate and prepared store")
    identity = {"kind": "bun", "binary_sha256": binary_sha256, "version": version,
                "dependency_key": key, "store_sha256": store_sha256, "declaration": spec,
                "system": platform.system(), "arch": platform.machine(),
                "responses_overlay": transport["identity"] if transport else None}
    receipt = {"kind": "bun", "dependency_key": key, "bun_version": version,
               "identity": identity, "binary": str(bun),
               "execution_binary": transport["launcher"] if transport else str(bun),
               "responses_overlay": transport,
               "system": platform.system(), "arch": platform.machine(),
               "source": str(source), "cache": str(cache), "offline": True,
               "lifecycle_scripts": False, "cache_hit": hit, "installed": not hit,
               "backend": "shared-third-party-store", "dependency_store": str(store),
               "seconds": round(time.monotonic() - started, 4),
               "runtime_paths": [str(bun), str(store)] + ([transport["path"]] if transport else [])}
    if not attach:
        return receipt
    state = _owned_state(repo)
    state.mkdir(exist_ok=True)
    fd, name = tempfile.mkstemp(prefix=".dependencies-", dir=state)
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w") as stream:
            stream.write(json.dumps(receipt, indent=2) + "\n")
        temporary.replace(state / "bun-runtime.json")
    finally:
        temporary.unlink(missing_ok=True)
    return receipt
