"""Offline controls for native payloads and separately published experiment adapters."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
from pathlib import Path
import shutil
import struct
import tarfile
import tempfile
from types import SimpleNamespace

import pytest

from eval.containers import external_runtime
from harnessgrad.cli import main
from harnessgrad.execution.python_runtime import python_artifacts
from tools import install_harness
from tools.harness_setup import install_omp_harness as omp
from tools.harness_setup import install_opencode_harness as opencode
from tools.harness_setup import install_pi_harness as pi
from tools.harness_setup import native_release, runtime_receipt


def _archive(files):
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as bundle:
        for name, data in files.items():
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o755
            bundle.addfile(entry, io.BytesIO(data))
    return buffer.getvalue()


@pytest.fixture(params=[pi, opencode, omp], ids=["pi", "opencode", "oh-my-pi"])
def native(request, monkeypatch):
    module = request.param
    version = "2.99.1"
    name = module.TEMPLATE.name
    executable = "omp" if module is omp else name
    binary = bytearray(120)
    binary[:7] = b"\x7fELF\x02\x01\x01"
    struct.pack_into("<HHI", binary, 16, 2, 62, 1)
    struct.pack_into("<Q", binary, 32, 64)
    struct.pack_into("<HHH", binary, 52, 64, 56, 1)
    sha = hashlib.sha256(binary).hexdigest()
    if module is pi:
        metadata = {"name": "@earendil-works/pi-coding-agent", "version": version}
        data = _archive({"pi/pi": binary, "pi/package.json": json.dumps(metadata).encode()})
        pin = {"x86_64": ("pi-linux-x64.tar.gz", hashlib.sha256(data).hexdigest())}
    elif module is opencode:
        data = _archive({"opencode": binary})
        pin = (hashlib.sha256(data).hexdigest(), sha)
    else:
        data = binary
        pin = {"x86_64": ("omp-linux-x64", sha)}
    monkeypatch.setitem(module.RELEASES, version, pin)
    monkeypatch.setattr(native_release.platform, "system", lambda: "Linux")
    monkeypatch.setattr(native_release.platform, "machine", lambda: "x86_64")
    downloads, probes = [], []

    def fetch(url, **kwargs):
        downloads.append(url)
        return io.BytesIO(data)

    monkeypatch.setattr(module, "urlopen", fetch)
    monkeypatch.setattr(module, "_fixed_probe" if module is opencode else "_probe", probes.append)
    monkeypatch.setattr(native_release, "_github_json", lambda *_: pytest.fail("unexpected GitHub request"))
    # Production runtime admission excludes /tmp, /var/tmp and the checkout.
    with tempfile.TemporaryDirectory(prefix="hg-native-", dir=Path.home()) as directory:
        root = Path(directory) / "store"
        monkeypatch.setenv("HG_HARNESS_BINDINGS_ROOT", str(root.parent / "bindings"))
        release = root / name / version / "x86_64"
        index = install_harness.installation_store.binding_root(root, name) / version / "binding.json"
        yield SimpleNamespace(module=module, root=root, name=name, version=version, executable=executable, sha=sha,
                              downloads=downloads, probes=probes, release=release, index=index,
                              stamp=release / "runtime.json", receipt=release / "installation.json",
                              install=lambda **kwargs: module.install(version, root, **kwargs))


def test_standalone_then_adapter_without_a_second_download(native):
    directory = native.install(runtime_only=True)
    assert not native.receipt.exists()
    assert not list(native.release.rglob("harness.json"))
    entry = directory / native.executable
    receipt = json.loads(native.stamp.read_text())
    assert receipt["schema"] == 2 and receipt["mode"] == "fixed" and receipt["verified"] is True
    assert (receipt["name"], receipt["version"]) == (native.name, native.version)
    assert (receipt["platform"], receipt["arch"]) == ("linux", "x86_64")
    assert receipt["entrypoint"] == entry.relative_to(native.release).as_posix()
    assert receipt["sha256"] == native.sha
    assert "runtime" not in receipt and str(native.root) not in native.stamp.read_text()
    if native.module is pi:
        assert receipt["inventory_sha256"] == native.probes[0]["inventory_sha256"]
    if native.module is not omp:
        profile = receipt["profiles"]["native"]
        assert profile["entrypoint"] == receipt["entrypoint"]
        assert {file["role"] for file in profile["files"]} == (
            {"executable", "package.json"} if native.module is pi else {"executable"})
    assert not native.index.exists()
    seed = native.install()
    assert seed.is_relative_to(native.index.parent) and not native.receipt.exists()
    assert native.install(mode="fixed") == seed
    manifest = json.loads((seed / "harness.json").read_text())
    assert manifest["runtime_paths"] == native.probes[0]["runtime_paths"]
    assert manifest[external_runtime.INSTALLATION_RECORDS[native.name]] == native.probes[0]
    if native.module is omp:
        assert manifest["components"]["delegation"].count("task_support.py") == 1
        assert (seed / "task_support.py").is_file()
    assert native.install(runtime_only=True) == directory
    assert len(native.downloads) == len(native.probes) == 1


def test_only_regular_install_registers_an_experiment(native):
    store = install_harness.installation_store
    args = native.name, native.version, native.root
    directory = install_harness.install_harness(*args, runtime_only=True)
    assert (directory / native.executable).is_file()
    assert not (native.root / ".launchable").exists()
    assert not store.versions(native.root, native.name, "fixed")
    seed = install_harness.install_harness(*args)
    assert store.versions(native.root, native.name, "fixed") == {native.version}
    index = native.index
    registration = index.stat()
    assert store.read(native.root, native.name, "fixed", native.version, approved=True).path == seed
    assert install_harness.install_harness(*args, runtime_only=True) == directory
    assert index.stat().st_ino == registration.st_ino and index.stat().st_mtime_ns == registration.st_mtime_ns
    assert len(native.downloads) == len(native.probes) == 1


@pytest.mark.parametrize("keep_original", [True, False])
def test_offline_rebind_uses_only_the_moved_release(native, monkeypatch, keep_original):
    store = install_harness.installation_store
    original_seed = native.install()
    original_stamp = native.stamp.read_bytes()
    moved = native.root.parent / "moved store"
    if keep_original:
        shutil.copytree(native.root, moved)
    else:
        native.root.rename(moved)
    (moved / ".prepare.lock").unlink(missing_ok=True)
    stamp = moved / native.stamp.relative_to(native.root)
    before = stamp.stat()
    assert not store.versions(moved, native.name, "fixed")
    receipt, entry = runtime_receipt.read(moved, native.name, native.version)
    assert receipt == json.loads(original_stamp)
    assert entry == moved / Path(native.probes[0]["argv"][0]).relative_to(native.root)
    args = native.name, native.version, moved
    assert install_harness.install_harness(*args, runtime_only=True) == entry.parent

    # The archived adapter must be sufficient without the checkout template.
    with monkeypatch.context() as patch:
        patch.setattr(native.module, "TEMPLATE", moved.parent / "absent/base_harness" / native.name)
        seed = install_harness.install_harness(*args, offline=True)
    assert seed != original_seed and seed == install_harness.install_harness(*args)
    selected = store.read(moved, native.name, "fixed", native.version, approved=True)
    assert selected.path == seed
    manifest = json.loads((seed / "harness.json").read_text())
    record = manifest[external_runtime.INSTALLATION_RECORDS[native.name]]
    assert record["argv"] == [str(entry)]
    assert record["runtime_paths"] == manifest["runtime_paths"] == [
        str(entry if native.module is opencode else entry.parent)]
    assert str(native.root) not in json.dumps(manifest)
    # Adapter admission reloads the trusted provider in its own module.
    provider = external_runtime._provider

    def pinned(relative):
        helper = provider(relative)
        helper.RELEASES[native.version] = native.module.RELEASES[native.version]
        return helper

    monkeypatch.setattr(external_runtime, "_provider", pinned)
    admitted = selected.validate({})[native.name]["installation_sha256"]
    assert runtime_receipt.read(moved, native.name, native.version, admitted_sha256=admitted) == (receipt, entry)
    old = hashlib.sha256(python_artifacts.canonical(native.probes[0])).hexdigest()
    with pytest.raises(ValueError, match="installed adapter"):
        runtime_receipt.read(moved, native.name, native.version, admitted_sha256=old)
    assert stamp.read_bytes() == original_stamp and stamp.stat().st_ino == before.st_ino
    assert not (moved / ".prepare.lock").exists()
    assert len(native.downloads) == len(native.probes) == 1


def test_native_install_refreshes_adapter_without_replacing_the_checked_release(native, monkeypatch):
    template = native.root.parent / "platform/base_harness" / native.name
    shutil.copytree(native.module.TEMPLATE, template)
    if native.module is omp:
        (template.parent / "pi").mkdir()
        shutil.copy2(pi.TEMPLATE / "task_support.py", template.parent / "pi")
    monkeypatch.setattr(native.module, "TEMPLATE", template)
    original = native.install()
    stamp = native.stamp.read_bytes()
    source = (original / "agent.py").read_bytes()
    revised = source + b"\n# revised adapter\n"
    (template / "agent.py").write_bytes(revised)
    assert native.install(offline=True) == original
    refreshed = native.install()
    assert refreshed != original and native.install() == refreshed
    assert (original / "agent.py").read_bytes() == source
    assert (refreshed / "agent.py").read_bytes() == revised
    assert native.stamp.read_bytes() == stamp
    assert len(native.downloads) == len(native.probes) == 1


def test_offline_never_downloads_or_prepares_a_missing_template(native):
    with pytest.raises(ValueError, match="Offline"):
        native.install(offline=True)
    assert not native.root.exists() and not native.downloads
    directory = native.install(runtime_only=True)
    with pytest.raises(ValueError, match="archived adapter"):
        native.install(offline=True)
    assert native.install(runtime_only=True, offline=True) == directory
    assert not native.index.exists() and len(native.downloads) == 1


def _doctor(native, capsys):
    status = main(["harness", "doctor", native.name, "--install-root", str(native.root), "--version",
                   native.version, "--mode", "fixed", "--json"])
    return status, json.loads(capsys.readouterr().out)


def _unpin(native, patch):
    pin = native.module.RELEASES[native.version]
    expected = pin[0] if native.module is opencode else pin["x86_64"][1]
    patch.delitem(native.module.RELEASES, native.version)
    patch.setattr(native_release, "release_asset_sha256", lambda *_: expected)


def test_doctor_checks_standalone_bundle_even_if_entry_bytes_match(native, capsys):
    directory = native.install(runtime_only=True)
    entry = directory / native.executable
    status, report = _doctor(native, capsys)
    assert status == 0 and report["installations"][0]["runtime_only"]
    if native.module is pi:
        with (directory / "package.json").open("ab") as file:
            file.write(b"\n")  # same package metadata, different inventory
    elif native.module is omp:
        (directory / "unexpected").write_bytes(b"extra")
    else:
        entry.chmod(0o711)
    assert hashlib.sha256(entry.read_bytes()).hexdigest() == native.sha
    status, report = _doctor(native, capsys)
    assert status == 1 and report["errors"]
    assert not native.receipt.exists()


def test_doctor_reuses_adapter_admission_and_requires_matching_receipts(native, monkeypatch, capsys):
    # Adapter admission imports its own copy of the real release list.
    _unpin(native, monkeypatch)
    install_harness.install_harness(native.name, native.version, native.root)
    validate = native_release.validate_runtime
    admissions = []

    def inspect(receipt, entry, *, admitted_sha256=None):
        admissions.append(admitted_sha256)
        return validate(receipt, entry, admitted_sha256=admitted_sha256)

    monkeypatch.setattr(native_release, "validate_runtime", inspect)
    status, report = _doctor(native, capsys)
    assert status == 0 and not report["installations"][0]["runtime_only"], report
    stamp = json.loads(native.stamp.read_bytes())
    assert admissions == [hashlib.sha256(python_artifacts.canonical(stamp["runtime"])).hexdigest()]
    stamp["runtime"]["version"] = "1.2.3"
    python_artifacts.atomic_json(native.stamp, stamp)
    status, report = _doctor(native, capsys)
    assert status == 1 and report["errors"]


def _legacy_seed(native):
    native.install(runtime_only=True)
    record = native.probes[0]
    field = "asset_sha256" if native.module is omp else "archive_sha256"
    receipt = {"schema": 1, "name": native.name, "version": native.version, "mode": "fixed",
               "verified": True, "instance": Path(record["runtime_paths"][0]).parent.name,
               "entrypoint": Path(record["argv"][0]).relative_to(native.release).as_posix(),
               field: record[field], "sha256": native.sha, "runtime": record}
    python_artifacts.atomic_json(native.stamp, receipt)
    seed = install_harness.install_harness(native.name, native.version, native.root)
    assert seed.is_relative_to(native.root)
    assert json.loads(native.stamp.read_text()) == receipt
    assert install_harness.installation_store.read(
        native.root, native.name, "fixed", native.version, approved=True).path == seed
    return seed


def test_adopts_legacy_installation_and_separates_adapter_checks(native):
    seed = _legacy_seed(native)
    original = native.receipt.read_bytes()
    stamp = native.stamp.read_bytes()
    native.stamp.unlink()
    seed.chmod(0o500)
    seed.parent.chmod(0o500)
    manifest = seed / "harness.json"
    observed = manifest.stat()
    try:
        directory = native.install(runtime_only=True)
        assert manifest.stat().st_ino == observed.st_ino
        assert manifest.stat().st_mtime_ns == observed.st_mtime_ns
    finally:
        seed.parent.chmod(0o700)
        seed.chmod(0o700)
    assert native.receipt.read_bytes() == original
    assert native.stamp.read_bytes() == stamp
    manifest.chmod(0o600)
    manifest.write_text("{}")
    assert native.install(runtime_only=True) == directory
    with pytest.raises(ValueError, match="manifest changed"):
        native.install()
    native.stamp.unlink()
    with pytest.raises(ValueError, match="manifest changed"):
        native.install(runtime_only=True)
    assert not native.stamp.exists()
    assert len(native.downloads) == len(native.probes) == 1


def test_copied_v1_cannot_follow_original_bindings_or_be_resealed(native):
    _legacy_seed(native)
    moved = native.root.parent / "moved"
    shutil.copytree(native.root, moved)
    for runtime_only in (False, True):
        with pytest.raises(ValueError):
            native.module.install(native.version, moved, runtime_only=runtime_only)
    assert (moved / native.stamp.relative_to(native.root)).read_bytes() == native.stamp.read_bytes()
    assert len(native.downloads) == len(native.probes) == 1


def test_rejects_modified_payload_or_runtime_receipt(native):
    entry = native.install(runtime_only=True) / native.executable
    original = json.loads(native.stamp.read_text())
    for key, changed in [("entrypoint", "../outside"), ("sha256", "0" * 64), ("verified", False),
                         ("payload_sha256", "0" * 64), ("arch", "unrelated"), ("runtime", native.probes[0]),
                         ("profiles", {"native": {"files": []}})]:
        python_artifacts.atomic_json(native.stamp, {**original, key: changed})
        with pytest.raises(ValueError):
            native.install()
    python_artifacts.atomic_json(native.stamp, original)
    with entry.open("ab") as stream:
        stream.write(b"changed")
    with pytest.raises(ValueError):
        native.install(runtime_only=True)
    assert not native.receipt.exists()
    assert len(native.downloads) == 1


def test_probe_failure_cannot_publish_runtime_or_adapter(native, monkeypatch):
    def reject(_):
        raise ValueError("wrong version")

    monkeypatch.setattr(native.module, "_fixed_probe" if native.module is opencode else "_probe", reject)
    with pytest.raises(ValueError, match="wrong version"):
        native.install(runtime_only=True)
    assert not native.stamp.exists() and not native.receipt.exists()
    assert not list(native.release.glob("install-*"))


def test_unverified_native_keeps_its_provenance(native, monkeypatch):
    _unpin(native, monkeypatch)
    directory = native.install(runtime_only=True)
    monkeypatch.setattr(native_release, "release_asset_sha256", lambda *_: pytest.fail("unexpected fetch"))
    runtime = json.loads(native.stamp.read_text())
    assert runtime["verified"] is False and runtime["runtime"]["verified"] is False
    assert native.install(runtime_only=True) == directory
    assert native.install().is_dir()
    receipt = json.loads((native.release / "unverified-installation.json").read_text())
    assert receipt["runtime"] == runtime["runtime"]
    assert not native.receipt.exists()
    assert len(native.downloads) == len(native.probes) == 1


@pytest.mark.parametrize("legacy", [False, True])
def test_pinning_a_matching_release_preserves_the_old_experiment(native, monkeypatch, legacy):
    with monkeypatch.context() as patch:
        _unpin(native, patch)
        historical = native.install()
    if legacy:
        native.stamp.unlink()
    manifest = (historical / "harness.json").read_bytes()
    old_receipt = native.release / "unverified-installation.json"
    original = old_receipt.read_bytes()
    current = native.install()
    assert current != historical and current.is_relative_to(native.index.parent)
    stamp = json.loads(native.stamp.read_text())
    assert stamp["schema"] == 2 and stamp["verified"] is True
    assert stamp["instance"] == historical.parent.name
    assert old_receipt.read_bytes() == original
    assert (historical / "harness.json").read_bytes() == manifest
    assert native.install() == current
    assert len(native.downloads) == len(native.probes) == 1


def test_new_pin_must_match_original_digest_before_promotion(native, monkeypatch):
    with monkeypatch.context() as patch:
        _unpin(native, patch)
        native.install(runtime_only=True)
    prior = native.stamp.read_bytes()
    pin = native.module.RELEASES[native.version]
    changed = ("0" * 64, pin[1]) if native.module is opencode else {"x86_64": (pin["x86_64"][0], "0" * 64)}
    monkeypatch.setitem(native.module.RELEASES, native.version, changed)
    with pytest.raises(ValueError, match="Invalid native installation receipt"):
        native.install()
    assert native.stamp.read_bytes() == prior and not native.index.exists()
    assert len(native.downloads) == len(native.probes) == 1


def test_matching_archive_pin_cannot_reseal_changed_unverified_payload(native, monkeypatch):
    with monkeypatch.context() as patch:
        _unpin(native, patch)
        directory = native.install(runtime_only=True)
    prior = native.stamp.read_bytes()
    target = directory / ("package.json" if native.module is pi else native.executable)
    with target.open("ab") as stream:
        stream.write(b"\n")
    with pytest.raises(ValueError):
        native.install()
    assert native.stamp.read_bytes() == prior and not native.index.exists()
    assert len(native.downloads) == len(native.probes) == 1


def test_partially_published_adapter_can_be_retried_offline(native, monkeypatch):
    publish = python_artifacts.atomic_json

    def interrupt(path, value):
        if path == native.index:
            raise OSError("interrupted")
        publish(path, value)

    with monkeypatch.context() as patch:
        patch.setattr(install_harness.installation_store, "atomic_json", interrupt)
        with pytest.raises(OSError, match="interrupted"):
            native.install()
    assert not native.index.exists()
    assert native.stamp.is_file()
    assert native.install(offline=True).is_dir()
    assert native.index.is_file()
    assert len(native.downloads) == len(native.probes) == 1


def test_concurrent_runtime_and_adapter_share_one_checked_instance(native):
    with ThreadPoolExecutor(max_workers=2) as pool:
        directory = pool.submit(native.install, runtime_only=True)
        seed = pool.submit(native.install)
    manifest = json.loads((seed.result() / "harness.json").read_text())
    record = manifest[external_runtime.INSTALLATION_RECORDS[native.name]]
    assert record["argv"] == [str(directory.result() / native.executable)]
    assert len(native.downloads) == len(native.probes) == 1


@pytest.mark.parametrize("module", [pi, opencode])
def test_source_installation_is_explicit_and_cannot_be_runtime_only(module, tmp_path, monkeypatch):
    monkeypatch.setattr(module, "_editable", lambda *args: tmp_path / "editable")
    options = {"provision_node": object()} if module is pi else {}
    assert module.install("2.5.1", tmp_path, mode="editable", **options) == tmp_path / "editable"
    with pytest.raises(ValueError, match="requires fixed mode"):
        module.install("2.5.1", tmp_path, mode="editable", runtime_only=True)
    with pytest.raises(ValueError, match="requires fixed mode"):
        module.install("2.5.1", tmp_path, mode="editable", offline=True)
