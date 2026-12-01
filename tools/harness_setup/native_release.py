"""Shared native release publication and isolated command execution."""
from __future__ import annotations

from collections.abc import Callable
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


def _bound_seed(harness, template, delegation_sources, record_field, record):
    from harnessgrad.execution.python_runtime.python_artifacts import atomic_json

    shutil.copytree(template, harness, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    manifest_path = harness / "harness.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for source in delegation_sources:
        shutil.copy2(source, harness / source.name)
        manifest["components"]["delegation"].append(source.name)
    manifest.update({"runtime_paths": record["runtime_paths"], record_field: record})
    atomic_json(manifest_path, manifest)


def _refresh_seed(harness, template, delegation_sources, record_field, record, receipt_path, receipt):
    from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest
    from harnessgrad.execution.python_runtime.python_harness_runtime import source_fingerprint

    instance = harness.parent
    with tempfile.TemporaryDirectory(prefix=".seed-", dir=instance) as temporary:
        prepared = Path(temporary) / "harness"
        _bound_seed(prepared, template, delegation_sources, record_field, record)
        fingerprint = source_fingerprint(prepared)
        if source_fingerprint(harness) == fingerprint:
            return harness
        seed = instance / f"harness-{fingerprint}"
        if seed.resolve() != seed:
            raise ValueError("Native release seed must belong to the installation")
        if seed.exists():
            if source_fingerprint(seed) != fingerprint:
                raise ValueError("Native release seed changed after publication")
        else:
            prepared.rename(seed)
        atomic_json(receipt_path, {**receipt, "seed": seed.name,
                                   "manifest_sha256": digest(seed / "harness.json")})
    return seed


def install_native_release(version: str, root: Path, *, template: Path,
                           runtime, repository: str, payload_name: str, hash_field: str, download,
                           probe: Callable[[dict], None], delegation_sources: tuple[Path, ...] = ()) -> Path:
    """Prepare or reuse an installation with a checked runtime and atomic receipt."""
    from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest, locked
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
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    release = root / name / version / machine
    with locked(root, timeout_s=1800):
        if release.resolve() != release:
            raise ValueError(f"{name} release must be stored inside the installation root: {release}")
        release.mkdir(parents=True, exist_ok=True)
        receipt_path = release / ("installation.json" if verified else runtime.UNVERIFIED_RECEIPT)
        if receipt_path.is_symlink():
            raise ValueError(f"{name} installation receipt must be an owned file: {receipt_path}")
        if receipt_path.exists():
            receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
            instance_name = receipt.get("instance")
            seed = receipt.get("seed", "harness")
            if (receipt.get("schema") != 1 or (verified and receipt.get(hash_field) != expected)
                    or not isinstance(instance_name, str) or not instance_name.startswith("install-")
                    or Path(instance_name).name != instance_name
                    or not isinstance(seed, str) or not re.fullmatch(r"harness(?:-[0-9a-f]{64})?", seed)):
                raise ValueError(f"Invalid {name} installation receipt: {receipt_path}")
            harness = release / instance_name / seed
            if (harness.resolve() != harness
                    or receipt.get("manifest_sha256") != digest(harness / "harness.json")):
                raise ValueError(f"{name} installed manifest changed: {harness}")
            record = runtime.resolve(harness, {}, forbidden=forbidden)
            if record["version"] != version or record["runtime_paths"] != [str(harness.parent / payload_name)]:
                raise ValueError(f"{name} installed binding differs from the selected release: {harness}")
            if not verified and (record.get("verified") is not False or receipt.get(hash_field) != record[hash_field]
                                 or receipt.get("runtime") != record):
                raise ValueError(f"Invalid {name} unverified installation receipt: {receipt_path}")
            # Adopt the current adapter while retaining the checked binary and old seed.
            return _refresh_seed(harness, template, delegation_sources, runtime.RECORD,
                                 record, receipt_path, receipt)

        if not verified:
            expected = release_asset_sha256(repository, version, asset)
        instance = Path(tempfile.mkdtemp(prefix="install-", dir=release))
        try:
            download(version, asset, expected, instance)
            harness = instance / "harness"
            release_info = {} if verified else {"unverified_sha256": expected}
            record = runtime.installation(instance / payload_name, version, forbidden=(*forbidden, harness),
                                          **release_info)
            probe(record)
            _bound_seed(harness, template, delegation_sources, runtime.RECORD, record)
            receipt = {"schema": 1, "instance": instance.name, hash_field: expected,
                       "manifest_sha256": digest(harness / "harness.json")}
            if not verified:
                receipt["runtime"] = record
            atomic_json(receipt_path, receipt)
        except BaseException:
            if not receipt_path.exists():
                shutil.rmtree(instance)
            raise
        return harness
