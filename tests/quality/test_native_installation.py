"""Offline controls for native payloads and separately published experiment adapters."""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import io
import json
from pathlib import Path
import struct
import tarfile
import tempfile
from types import SimpleNamespace

import pytest

from harnessgrad.cli import main
from harnessgrad.execution.python_runtime import python_artifacts
from tools import install_harness
from tools.harness_setup import install_omp_harness as omp
from tools.harness_setup import install_opencode_harness as opencode
from tools.harness_setup import install_pi_harness as pi
from tools.harness_setup import native_release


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
        root = Path(directory)
        release = root / name / version / "x86_64"
        yield SimpleNamespace(module=module, root=root, name=name, version=version, executable=executable, sha=sha,
                              downloads=downloads, probes=probes, release=release,
                              stamp=release / "runtime.json", receipt=release / "installation.json",
                              install=lambda **kwargs: module.install(version, root, **kwargs))


def test_standalone_then_adapter_without_a_second_download(native):
    directory = native.install(runtime_only=True)
    assert not native.receipt.exists()
    assert not list(native.release.rglob("harness.json"))
    entry = directory / native.executable
    receipt = json.loads(native.stamp.read_text())
    assert receipt["schema"] == 1 and receipt["mode"] == "fixed" and receipt["verified"] is True
    assert (receipt["name"], receipt["version"]) == (native.name, native.version)
    assert receipt["entrypoint"] == entry.relative_to(native.release).as_posix()
    assert receipt["sha256"] == native.sha
    assert receipt["runtime"] == native.probes[0]
    assert receipt["runtime"]["argv"] == [str(entry)]
    seed = native.install()
    assert seed == native.release / receipt["instance"] / "harness"
    assert native.install(mode="fixed") == seed
    assert json.loads((seed / "harness.json").read_text())["runtime_paths"] == receipt["runtime"]["runtime_paths"]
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
    index = native.root / ".launchable/x86_64" / native.name / "fixed" / f"{native.version}.json"
    registration = index.stat()
    assert store.read(native.root, native.name, "fixed", native.version, approved=True).path == seed
    assert install_harness.install_harness(*args, runtime_only=True) == directory
    assert index.stat().st_ino == registration.st_ino and index.stat().st_mtime_ns == registration.st_mtime_ns
    assert len(native.downloads) == len(native.probes) == 1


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


def test_adopts_legacy_installation_and_separates_adapter_checks(native):
    seed = native.install()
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


def test_rejects_modified_payload_or_runtime_receipt(native):
    entry = native.install(runtime_only=True) / native.executable
    original = json.loads(native.stamp.read_text())
    for key, changed in [("entrypoint", "../outside"), ("sha256", "0" * 64), ("verified", False)]:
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
    assert current != historical and current.parent == historical.parent
    assert json.loads(native.stamp.read_text())["verified"] is True
    assert old_receipt.read_bytes() == original
    assert (historical / "harness.json").read_bytes() == manifest
    assert native.install() == current
    assert len(native.downloads) == len(native.probes) == 1


def test_partially_published_adapter_can_be_retried_offline(native, monkeypatch):
    publish = python_artifacts.atomic_json

    def interrupt(path, value):
        if path == native.receipt:
            raise OSError("interrupted")
        publish(path, value)

    with monkeypatch.context() as patch:
        patch.setattr(python_artifacts, "atomic_json", interrupt)
        with pytest.raises(OSError, match="interrupted"):
            native.install()
    assert not native.receipt.exists()
    assert native.stamp.is_file()
    assert native.install().is_dir()
    assert native.receipt.is_file()
    assert len(native.downloads) == len(native.probes) == 1


def test_concurrent_runtime_and_adapter_share_one_checked_instance(native):
    with ThreadPoolExecutor(max_workers=2) as pool:
        directory = pool.submit(native.install, runtime_only=True)
        seed = pool.submit(native.install)
    assert (directory.result() / native.executable).is_relative_to(seed.result().parent)
    assert len(native.downloads) == len(native.probes) == 1


@pytest.mark.parametrize("module", [pi, opencode])
def test_source_installation_is_explicit_and_cannot_be_runtime_only(module, tmp_path, monkeypatch):
    monkeypatch.setattr(module, "_editable", lambda *args: tmp_path / "editable")
    options = {"provision_node": object()} if module is pi else {}
    assert module.install("2.5.1", tmp_path, mode="editable", **options) == tmp_path / "editable"
    with pytest.raises(ValueError, match="requires fixed mode"):
        module.install("2.5.1", tmp_path, mode="editable", runtime_only=True)
