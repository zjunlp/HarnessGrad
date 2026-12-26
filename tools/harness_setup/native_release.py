"""Shared native release publication and isolated command execution."""
from __future__ import annotations

from collections.abc import Callable
from contextlib import contextmanager
import hashlib
from importlib import import_module
import json
from pathlib import Path
import platform
import re
import shutil
import sys
import tempfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen


def release_version(version: str) -> str:
    version = version.removeprefix("v")
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?",
                        version):
        raise ValueError("Specify an exact release version, such as 1.2.3 or 1.2.3-rc.1")
    return version


def warn_unverified(name: str, version: str) -> None:
    print(f"Warning: {name} {version} is unverified. Trying its adapter.", file=sys.stderr)


def _github_json(repository: str, resource: str) -> dict:
    url = f"https://api.github.com/repos/{repository}/{resource}"
    request = Request(url, headers={"Accept": "application/vnd.github+json",
                                   "User-Agent": "HarnessGrad"})
    try:
        with urlopen(request, timeout=30) as response:
            return json.load(response)
    except HTTPError as exc:
        raise ValueError(f"GitHub release metadata unavailable for {repository}/{resource}: HTTP {exc.code}") from exc


def release_asset_sha256(repository: str, version: str, filename: str) -> str:
    tag = f"v{version}"
    release = _github_json(repository, f"releases/tags/{tag}")
    if release.get("tag_name") != tag:
        raise ValueError(f"GitHub returned a different release for {repository} {tag}")
    assets = [item for item in release.get("assets", ())
              if item.get("name") == filename and item.get("state") == "uploaded"]
    if len(assets) != 1:
        raise ValueError(f"GitHub release {repository} {tag} has no unique asset named {filename}")
    checksum = assets[0].get("digest")
    if not isinstance(checksum, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", checksum):
        raise ValueError(f"GitHub release asset has no usable SHA-256: {filename}")
    return checksum.removeprefix("sha256:")


def release_commit(repository: str, version: str) -> str:
    tag = f"refs/tags/v{version}"
    ref = _github_json(repository, f"git/ref/tags/v{version}")
    if ref.get("ref") != tag:
        raise ValueError(f"GitHub returned a different ref for {repository} {tag}")
    target = ref["object"]
    # Annotated tags have their own object ID and can point to another tag.
    seen = set()
    while target.get("type") == "tag":
        uid = target.get("sha")
        if not isinstance(uid, str) or not re.fullmatch(r"[0-9a-f]{40}", uid) or uid in seen:
            raise ValueError(f"GitHub returned an invalid tag object for {repository} {tag}")
        seen.add(uid)
        target = _github_json(repository, f"git/tags/{uid}")["object"]
    commit = target.get("sha")
    if target.get("type") != "commit" or not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise ValueError(f"GitHub tag does not identify a commit: {repository} {tag}")
    return commit


def probe_version(record: dict, *, template: Path, argv: list[str], expected: str | tuple[str, ...],
                  environment: Callable[[Path], dict[str, str]]) -> None:
    """Run the installer's version command in a private network namespace."""
    from eval.containers import sandbox

    name = template.name
    with tempfile.TemporaryDirectory(prefix=f"hg-{name}-probe-") as temporary:
        root = Path(temporary)
        work, task = root / "work", root / "task"
        work.mkdir()
        task.mkdir()
        result = sandbox.run(argv, platform=template.parents[1], work_root=work,
                             task_dir=task, repo=work, env=environment(task), cwd=task, timeout_s=30,
                             runtime_paths=tuple(map(Path, record["runtime_paths"])),
                             platform_interpreter=False, network="none")
        accepted = (expected,) if isinstance(expected, str) else expected
        if result.returncode or result.stdout.strip() not in accepted:
            raise ValueError(f"{name} sandbox version probe failed for {record['version']}: "
                             f"{(result.stderr or result.stdout)[-1200:]}")


def _configure(harness, record_field, record, delegation_sources=()):
    from harnessgrad.execution.python_runtime.python_artifacts import atomic_json

    manifest_path = harness / "harness.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for source in delegation_sources:
        shutil.copy2(source, harness / source.name)
        manifest["components"]["delegation"].append(source.name)
    manifest.update({"runtime_paths": record["runtime_paths"], record_field: record})
    atomic_json(manifest_path, manifest)


def _publish_seed(harness, template, delegation_sources, record_field, record, receipt_path, receipt):
    from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest
    from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint

    instance = harness.parent
    with tempfile.TemporaryDirectory(prefix=".seed-", dir=instance) as temporary:
        prepared = Path(temporary) / "harness"
        shutil.copytree(template, prepared, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
        _configure(prepared, record_field, record, delegation_sources)
        fingerprint = source_fingerprint(prepared)
        # Keep the original layout on first publication. Never overwrite a seed
        # that could still be referenced by a historical run.
        if harness.resolve() != harness:
            raise ValueError("Native release seed must belong to the installation")
        seed = harness
        if harness.exists() and source_fingerprint(harness) != fingerprint:
            seed = instance / f"harness-{fingerprint}"
            if seed.resolve() != seed or (seed.exists() and source_fingerprint(seed) != fingerprint):
                raise ValueError("Native release seed changed after publication")
        elif "manifest_sha256" in receipt:
            return harness
        if not seed.exists():
            prepared.rename(seed)
        atomic_json(receipt_path, {**receipt, **({"seed": seed.name} if seed.name != "harness" else {}),
                                   "manifest_sha256": digest(seed / "harness.json")})
    return seed


def _read_receipt(path, hash_field, expected):
    if path.resolve() != path or (path.exists() and not path.is_file()):
        raise ValueError(f"Native installation receipt must be an owned file: {path}")
    if not path.exists():
        return None
    receipt = json.loads(path.read_text(encoding="utf-8"))
    schemas = (1, 2) if path.name == "runtime.json" and expected is not None else (1,)
    if (not isinstance(receipt, dict) or type(receipt.get("schema")) is not int or receipt["schema"] not in schemas
            or (receipt["schema"] == 2 and receipt.get("verified") is not True)
            or not isinstance(receipt.get("instance"), str)
            or not re.fullmatch(r"install-[A-Za-z0-9_-]+", receipt["instance"])
            or not isinstance(receipt.get(hash_field), str)
            or not re.fullmatch(r"[0-9a-f]{64}", receipt[hash_field])
            or (expected is not None and receipt[hash_field] != expected)):
        raise ValueError(f"Invalid native installation receipt: {path}")
    return receipt


@contextmanager
def _publication(root, path, hash_field, expected, offline):
    """A sealed release may live on a read-only share. Lock only to publish or adopt a legacy release."""
    from harnessgrad.execution.python_runtime.python_artifacts import locked

    native = _read_receipt(path, hash_field, expected)
    if native and native["schema"] == 2:
        yield native
        return
    if offline:
        raise ValueError(f"Offline installation requires an existing portable runtime: {path}")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with locked(root, timeout_s=1800):
        # A concurrent installer may have published a complete release.
        native = _read_receipt(path, hash_field, expected)
        if native is None:
            path.parent.mkdir(parents=True, exist_ok=True)
        yield native


def _installed_seed(release, receipt, runtime, forbidden, payload):
    from harnessgrad.execution.python_runtime.python_artifacts import digest

    seed = receipt.get("seed", "harness")
    if not isinstance(seed, str) or not re.fullmatch(r"harness(?:-[0-9a-f]{64})?", seed):
        raise ValueError(f"Invalid native installation seed in {release}")
    harness = release / receipt["instance"] / seed
    manifest = harness / "harness.json"
    if (manifest.resolve() != manifest or not manifest.is_file()
            or receipt.get("manifest_sha256") != digest(manifest)):
        raise ValueError(f"Native installed manifest changed: {harness}")
    if json.loads(manifest.read_bytes()).get("runtime_paths") != [str(payload)]:
        raise ValueError(f"Legacy native installation is bound to its original location: {harness}")
    return harness, runtime.resolve(harness, {}, forbidden=forbidden)


def _runtime_receipt(name, version, payload, record, hash_field, expected, verified):
    from harnessgrad.execution.python_runtime.python_artifacts import digest

    if (record["version"] != version or record["runtime_paths"] != [str(payload)]
            or record.get("verified", True) is not verified or record.get(hash_field, expected) != expected):
        raise ValueError(f"{name} installed binding differs from the selected release: {payload}")
    entry = Path(record.get("argv", record["runtime_paths"])[0])
    if entry.resolve() != entry or entry not in (payload, payload / payload.name) or not entry.is_file():
        raise ValueError(f"Invalid {name} entrypoint: {entry}")
    # OpenCode and OMP already authenticated the executable bytes. Pi's
    # inventory covers the whole tree and does not expose a per-file digest.
    if "asset_sha256" in record:
        checksum = record["asset_sha256"]
    elif entry == payload and "sha256" in record:
        checksum = record["sha256"][0]
    else:
        checksum = digest(entry)
    instance = payload.parent
    return {"schema": 1, "instance": instance.name, hash_field: expected,
            "name": name, "version": version, "mode": "fixed", "verified": verified,
            "entrypoint": entry.relative_to(instance.parent).as_posix(), "sha256": checksum,
            "runtime": record}, entry


def _seal(publication, payload, entry):
    """Keep the validated machine-specific record exclusively in the local adapter."""
    from tools.harness_setup import portable

    relative = publication.copy()
    record = relative.pop("runtime")
    if relative["name"] == "pi":
        relative["inventory_sha256"] = record["inventory_sha256"]
    return portable.seal(relative, payload.parents[1], payload if relative["name"] == "pi" else entry)


def validate_runtime(receipt: dict, entry: Path, *, admitted_sha256: str | None = None) -> None:
    """Verify a native receipt without publishing, downloading or executing anything.

    admitted_sha256 may come only from the adapter's admission in this same
    lookup. Its digest binds the full runtime record, including Pi's inventory.
    """
    from harnessgrad.execution.python_runtime.python_artifacts import canonical
    from harnessgrad.paths import main_checkout

    name = receipt["name"]
    if name not in ("pi", "oh-my-pi", "opencode"):
        raise ValueError(f"Unknown native runtime: {name}")
    executable = "omp" if name == "oh-my-pi" else name
    runtime = import_module(f"base_harness.{name}.{executable}_runtime")
    version = release_version(receipt["version"])
    if name == "opencode":
        runtime.require_v2(version)
    payload = entry if name == "opencode" else entry.parent
    release = payload.parents[1]
    machine = platform.machine()
    if (platform.system() != "Linux" or release.parts[-3:] != (name, version, machine)
            or payload.name != executable or entry.name != executable):
        raise ValueError(f"Invalid {name} runtime location: {entry}")
    hash_field = "asset_sha256" if name == "oh-my-pi" else "archive_sha256"
    verified = receipt["verified"]
    if verified and version not in runtime.RELEASES:
        raise ValueError(f"Unknown verified {name} release: {version}")
    expected = runtime.asset(version, machine)[1] if version in runtime.RELEASES else receipt[hash_field]
    portable = receipt["schema"] == 2
    if portable and verified is not True:
        raise ValueError(f"Portable {name} runtime requires a verified release")
    if portable or admitted_sha256 is None:
        platform_root = Path(__file__).resolve().parents[2]
        record = runtime.installation(payload, version, forbidden=(platform_root, main_checkout(platform_root)),
                                      unverified_sha256=None if verified else expected)
    else:
        record = receipt["runtime"]
    if admitted_sha256 is not None and hashlib.sha256(canonical(record)).hexdigest() != admitted_sha256:
        raise ValueError(f"{name} runtime differs from its installed adapter")
    publication, actual = _runtime_receipt(name, version, payload, record, hash_field, expected, verified)
    if portable:
        publication = _seal(publication, payload, actual)
    if entry != actual or canonical(publication) != canonical(receipt):
        raise ValueError(f"{name} runtime differs from its receipt: {entry}")


def install_native_release(version: str, root: Path, *, template: Path,
                           runtime, repository: str, payload_name: str, hash_field: str, download,
                           probe: Callable[[dict], None], delegation_sources: tuple[Path, ...] = (),
                           runtime_only: bool = False, offline: bool = False) -> Path:
    """Return the executable directory for runtime_only, or a bound experiment seed."""
    from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, canonical
    from harnessgrad.paths import main_checkout

    name = template.name
    platform_root = template.parents[1]
    if platform.system() != "Linux":
        raise ValueError(f"{name} installation requires Linux")
    version = release_version(version)
    machine = platform.machine()
    verified = version in runtime.RELEASES
    if verified:
        asset, expected = runtime.asset(version, machine)
    else:
        asset, expected = runtime.unverified_asset(machine), None
        warn_unverified(name.replace("-", " ").title(), version)
    root = root.expanduser().resolve()
    forbidden = (platform_root, main_checkout(platform_root))
    if (root.is_relative_to("/tmp") or root.is_relative_to("/var/tmp")
            or any(root.is_relative_to(path) or path.is_relative_to(root) for path in forbidden)):
        raise ValueError("choose an installation root outside temporary storage and the platform checkout")
    release = root / name / version / machine
    native_path = release / "runtime.json"

    with _publication(root, native_path, hash_field, expected, offline) as native:
        sealed = native is not None and native["schema"] == 2
        receipt_path = release / ("installation.json" if verified else runtime.UNVERIFIED_RECEIPT)
        # An independent runtime does not rely on the adapter. Older stores
        # have only a seed receipt, so authenticate that binding before adoption.
        receipt = None if sealed or (native and runtime_only) else _read_receipt(receipt_path, hash_field, expected)
        # A release can become pinned after the user installed it. Preserve
        # the old unverified receipt and seed for their original experiments.
        historical = None
        if verified and not native and not receipt and hasattr(runtime, "UNVERIFIED_RECEIPT"):
            historical = _read_receipt(release / runtime.UNVERIFIED_RECEIPT, hash_field, expected)
        saved = receipt or native or historical
        # Keep existing verified v1 installations bound in place. An earlier
        # unverified one must match both the new pin and its original record.
        upgrade = verified and native is not None and native.get("verified") is False
        if saved:
            expected = saved[hash_field]
        elif not verified:
            expected = release_asset_sha256(repository, version, asset)
        instance = release / saved["instance"] if saved else Path(tempfile.mkdtemp(prefix="install-", dir=release))
        payload = instance / payload_name
        harness = instance / "harness"
        try:
            if not saved:
                download(version, asset, expected, instance)
            if payload.resolve() != payload:
                raise ValueError(f"{name} payload must belong to its installation")
            if receipt:
                harness, record = _installed_seed(release, receipt, runtime, forbidden, payload)
            else:
                release_info = {} if verified else {"unverified_sha256": expected}
                record = runtime.installation(payload, version, forbidden=(*forbidden, harness), **release_info)
            if receipt and not verified and receipt.get("runtime") != record:
                raise ValueError(f"{name} installed binding differs from the selected release: {payload}")
            publication, entry = _runtime_receipt(name, version, payload, record, hash_field, expected, verified)
            if not saved:
                probe(record)
            if historical:
                _, old = _installed_seed(release, historical, runtime, forbidden, payload)
                if old != historical.get("runtime") or old != {**record, "verified": False}:
                    raise ValueError(f"{name} unverified installation differs from the selected release")
            if upgrade:
                old = {**publication, "verified": False, "runtime": {**record, "verified": False}}
                if canonical(native) != canonical(old):
                    raise ValueError(f"{name} runtime differs from its receipt: {native_path}")
            if sealed or (verified and not receipt and (native is None or upgrade)):
                publication = _seal(publication, payload, entry)
            if native is None or upgrade:
                atomic_json(native_path, publication)
            elif canonical(native) != canonical(publication):
                raise ValueError(f"{name} runtime differs from its receipt: {native_path}")
        except BaseException:
            if not saved and not native_path.exists():
                shutil.rmtree(instance)
            raise
        if runtime_only:
            return entry.parent
        if publication["schema"] == 1:
            binding = {"schema": 1, "instance": instance.name, hash_field: expected}
            if not verified:
                binding["runtime"] = record
            return _publish_seed(harness, template, delegation_sources, runtime.RECORD,
                                 record, receipt_path, receipt or binding)

    from tools.harness_setup import portable
    return portable.bind(root, publication, template, lambda seed: _configure(seed, runtime.RECORD, record),
                         offline=offline, delegation_sources=delegation_sources)
