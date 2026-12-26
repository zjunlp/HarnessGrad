"""Offline fixed Hermes installation, migration and adapter refresh."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace

import pytest

from tools.harness_setup import install_hermes_harness as hermes
from tools.harness_setup import installation_store, runtime_receipt


VERSION = "1.0.4"
RECORD = hermes.hermes_runtime.RECORD
REAL_PREPARE = hermes.python_harness_runtime.prepare


def _unchanged_metadata(path):
    info = path.stat()
    # A read on the destination filesystem may update atime.
    return info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@pytest.fixture
def store(monkeypatch, tmp_path):
    # The sandbox hides /tmp, so place the fake installation outside it.
    monkeypatch.setenv("HG_HARNESS_BINDINGS_ROOT", str(tmp_path / "bindings"))
    monkeypatch.setenv("HG_HARNESS_RUNTIME_ROOT", str(tmp_path / "managed"))
    template = tmp_path / "template"
    shutil.copytree(hermes.TEMPLATE, template)
    monkeypatch.setattr(hermes, "TEMPLATE", template)
    manifest = tmp_path / "artifact.json"
    hermes.atomic_json(manifest, {"base_python": {"version": hermes.hermes_runtime.PYTHON + " (fixture)"}})
    artifact = {"python": "/example/python", "runtime_paths": ["/example/venv"], "manifest_path": str(manifest)}
    calls = []

    def repository(release, version, pin):
        assert version == VERSION and pin == hermes.RELEASES[version]
        calls.append("git")
        return release, pin

    def export(repository, source, archive, version, commit, *, verified):
        assert verified
        (source / "hermes_cli").mkdir(parents=True)
        (source / "hermes_cli/main.py").write_text("# fixture\n")
        hermes.atomic_json(source / "install-stamp.json", {"baseVersion": version, "commit": commit})
        return []

    def prepare(harness):
        assert hermes.python_harness_runtime.descriptor(harness)["overrides"] == ["cryptography", "pillow"]
        calls.append("build")
        return artifact

    def probe(argv, *, network, platform_interpreter, env, runtime_paths, **kwargs):
        assert network == "none" and not platform_interpreter
        assert argv[0] == artifact["python"] and argv[-1] == "--version"
        assert Path(argv[-2]) == runtime_paths[0]
        assert env["HERMES_HOME"] == str(Path(env["HOME"]) / ".hermes")
        calls.append("probe")
        return SimpleNamespace(returncode=0, stdout=f"Hermes Agent v{VERSION} fixture")

    def admit(source, declaration, selected):
        assert source == declaration and selected == artifact
        calls.append("validate")

    def published(harness, *, build):
        assert not build
        assert hermes.python_harness_runtime.descriptor(harness)["overrides"] == ["cryptography", "pillow"]
        return {"identity": {"artifact": artifact}}

    monkeypatch.setattr(hermes, "_repository", repository)
    monkeypatch.setattr(hermes, "_export", export)
    monkeypatch.setattr(hermes, "_prepare_python", prepare)
    monkeypatch.setattr(hermes.sandbox, "run", probe)
    monkeypatch.setattr(hermes.python_harness_runtime, "prepare", published)
    monkeypatch.setattr(hermes.python_harness_runtime, "admit_external_artifact", admit)
    with tempfile.TemporaryDirectory(prefix="hg-hermes-runtime-", dir="/var/tmp") as directory:
        root = Path(directory) / "store"
        native = root / "hermes-agent" / VERSION / "x86_64"
        yield root, native, calls
        for folder in Path(directory).iterdir():
            hermes.remove_instance(folder)


def test_only_runtime_then_add_and_refresh_adapter(store):
    root, native, calls = store
    assert hermes.read_runtime(root, VERSION) is None
    source = hermes.install(f"v{VERSION}", root, runtime_only=True)
    assert not (native / "seeds").exists()
    path = native / "runtime.json"
    receipt = json.loads(path.read_bytes())
    entrypoint = source / "hermes_cli/main.py"
    assert receipt["schema"] == 2 and receipt["verified"] is True
    assert receipt["platform"] == "linux" and receipt["arch"] == "x86_64"
    assert receipt["name"] == "hermes-agent" and receipt["mode"] == "fixed"
    assert receipt["version"] == VERSION and receipt["release_commit"] == hermes.RELEASES[VERSION]
    assert receipt["entrypoint"] == entrypoint.relative_to(native).as_posix()
    assert receipt["sha256"] == hermes.hermes_runtime.digest(entrypoint)
    assert receipt["source_sha256"] == source.parent.name
    assert receipt["declaration_sha256"] == hermes.python_harness_runtime.descriptor(source)["declaration_sha256"]
    assert RECORD not in receipt and str(root) not in path.read_text() and "/example/" not in path.read_text()
    before = _unchanged_metadata(path)
    first = hermes.install(VERSION, root)
    assert first.is_relative_to(installation_store.binding_root(root, "hermes-agent"))
    assert not list(first.glob("requirements*.lock"))
    record = hermes.hermes_runtime.resolve(first, {})
    assert hermes.install(VERSION, root) == first
    initial = (first / "agent.py").read_bytes()
    (hermes.TEMPLATE / "agent.py").write_text("# new adapter\n")
    second = hermes.install(VERSION, root)
    assert first != second and (first / "agent.py").read_bytes() == initial
    assert (second / "agent.py").read_text() == "# new adapter\n"
    assert hermes.hermes_runtime.resolve(first, {}) == hermes.hermes_runtime.resolve(second, {}) == record
    assert hermes.install(VERSION, root, runtime_only=True) == source
    assert _unchanged_metadata(path) == before
    assert calls == ["git", "build", "probe"] + ["validate"] * 4


def test_shared_store_rebinds_to_a_different_managed_python_without_mutating_source(store, monkeypatch, tmp_path):
    root, native, calls = store
    first = hermes.install(VERSION, root)
    moved = root.with_name("moved")
    shutil.copytree(root, moved)
    migrated = moved / native.relative_to(root)
    (moved / ".prepare.lock").unlink(missing_ok=True)
    before = {path: _unchanged_metadata(path) for path in moved.rglob("*")}
    manifest = tmp_path / "other-artifact.json"
    hermes.atomic_json(manifest, {"base_python": {"version": hermes.hermes_runtime.PYTHON + " (moved)"}})
    local = {"python": "/destination/python", "runtime_paths": ["/destination/venv"], "manifest_path": str(manifest)}
    monkeypatch.setenv("HG_HARNESS_RUNTIME_ROOT", str(tmp_path / "other-store"))

    def lookup(harness, *, build):
        assert not build
        assert hermes.python_harness_runtime.descriptor(harness)["overrides"] == ["cryptography", "pillow"]
        return {"identity": {"artifact": local}}

    def admit(source, declaration, selected):
        assert source == declaration and source.is_relative_to(migrated)
        assert selected == local
        calls.append("admit moved")

    monkeypatch.setattr(hermes.python_harness_runtime, "prepare", lookup)
    monkeypatch.setattr(hermes.python_harness_runtime, "admit_external_artifact", admit)
    monkeypatch.setattr(hermes, "locked", lambda *args, **kw: pytest.fail("locked a shared installation"))
    with monkeypatch.context() as patch:
        patch.setattr(hermes, "TEMPLATE", tmp_path / "absent-template")
        second = hermes.install(VERSION, moved, offline=True)
        receipt, entry = runtime_receipt.read(moved, "hermes-agent", VERSION)
        assert receipt == json.loads((native / "runtime.json").read_bytes())
        assert entry == migrated / receipt["entrypoint"]
    assert second != first and not second.is_relative_to(moved)
    assert hermes.install(VERSION, moved) == second
    source = hermes.install(VERSION, moved, runtime_only=True)
    assert source.is_relative_to(migrated)
    record = hermes.hermes_runtime.resolve(second, {})
    assert record["artifact"] == local and record["argv"][0] == local["python"]
    assert record["runtime_paths"] == [str(source), *local["runtime_paths"]]
    assert hermes.hermes_runtime.resolve(first, {})["argv"][0] == "/example/python"
    assert {path: _unchanged_metadata(path) for path in moved.rglob("*")} == before
    assert calls == ["git", "build", "probe"] + ["admit moved"] * 4


def test_missing_local_dependencies_fail_offline_without_provisioning(store, monkeypatch, tmp_path):
    root, native, calls = store
    hermes.install(VERSION, root)
    before = (native / "runtime.json").read_bytes()
    missing = tmp_path / "unprepared"
    monkeypatch.setenv("HG_HARNESS_RUNTIME_ROOT", str(missing))
    monkeypatch.setattr(hermes.python_harness_runtime, "prepare", REAL_PREPARE)
    monkeypatch.setattr(hermes, "_provision_python", lambda: pytest.fail("unexpected Python provisioning"))
    with pytest.raises(ValueError, match="prepared local managed Python dependencies"):
        hermes.install(VERSION, root, offline=True)
    assert not missing.exists()
    assert (native / "runtime.json").read_bytes() == before
    assert calls == ["git", "build", "probe"]


def test_online_install_can_prepare_missing_dependencies_without_reacquiring_source(store, monkeypatch, tmp_path):
    root, native, calls = store
    source = hermes.install(VERSION, root, runtime_only=True)
    before = (native / "runtime.json").read_bytes()
    monkeypatch.setenv("HG_HARNESS_RUNTIME_ROOT", str(tmp_path / "new-machine"))
    monkeypatch.setattr(hermes.python_harness_runtime, "prepare", REAL_PREPARE)
    assert hermes.install(VERSION, root, runtime_only=True) == source
    assert (native / "runtime.json").read_bytes() == before
    assert calls == ["git", "build", "probe", "build", "validate"]


def test_wrong_managed_python_patch_cannot_replace_pinned_interpreter(store, tmp_path):
    root, _, calls = store
    hermes.install(VERSION, root, runtime_only=True)
    hermes.atomic_json(tmp_path / "artifact.json", {"base_python": {"version": "3.14.1 (mismatched)"}})
    with pytest.raises(ValueError, match="managed CPython"):
        hermes.install(VERSION, root, runtime_only=True, offline=True)
    assert calls == ["git", "build", "probe"]


def test_offline_never_acquires_a_release_or_writes_a_missing_store(store):
    root, _, calls = store
    for version, mode in ((VERSION, "fixed"), (VERSION, "editable"), ("0.23.5", "fixed")):
        with pytest.raises(ValueError, match="Offline"):
            hermes.install(version, root, mode=mode, offline=True)
    assert not root.exists() and not calls


def test_runtime_only_without_archived_template_can_be_checked_but_not_bound_offline(store):
    root, native, _ = store
    source = hermes.install(VERSION, root, runtime_only=True)
    assert hermes.install(VERSION, root, runtime_only=True, offline=True) == source
    with pytest.raises(ValueError, match="archived adapter"):
        hermes.install(VERSION, root, offline=True)
    assert not (native / "adapter.json").exists()


def legacy_seed(root, native):
    """Recreate the machine-bound layout without using the new binding publisher."""
    source = hermes.install(VERSION, root, runtime_only=True)
    (native / "runtime.json").unlink()
    record = hermes.hermes_runtime.fixed_installation(source, hermes._local_artifact(source), VERSION)
    staged = native / "staged"
    hermes._copy_adapter(staged)
    hermes._bind_adapter(staged, record)
    seed = native / "seeds" / hermes.python_harness_runtime.source_fingerprint(staged) / "harness"
    seed.parent.mkdir(parents=True)
    staged.rename(seed)
    return seed, hermes._runtime_receipt(native, record)


@pytest.mark.parametrize("registered", [True, False])
def test_legacy_install_adopted_without_git_or_rebuild(store, registered):
    root, native, calls = store
    seed, receipt = legacy_seed(root, native)
    if registered:
        installation_store.publish(root, "hermes-agent", VERSION, "fixed", seed)
    path = native / "runtime.json"
    assert hermes.read_runtime(root, VERSION) == receipt
    assert not path.exists()
    source = hermes.install(VERSION, root, runtime_only=True)
    assert str(source) == hermes.hermes_runtime.resolve(seed, {})["runtime_paths"][0]
    assert path.read_bytes() == hermes.canonical(receipt)
    assert hermes.install(VERSION, root) == seed
    assert calls == ["git", "build", "probe"] + ["validate"] * 3


def test_schema_one_stays_machine_bound_and_cannot_be_relocated_offline(store):
    root, native, _ = store
    seed, receipt = legacy_seed(root, native)
    path = native / "runtime.json"
    hermes.atomic_json(path, receipt)
    before = _unchanged_metadata(path)
    assert hermes.read_runtime(root, VERSION) == receipt
    assert hermes.install(VERSION, root) == seed
    with pytest.raises(ValueError, match="v2"):
        hermes.install(VERSION, root, offline=True)
    assert _unchanged_metadata(path) == before
    assert installation_store.read(root, "hermes-agent", "fixed", VERSION, approved=True).path == seed


def test_runtime_remains_independent_of_damaged_adapter(store):
    root, _, calls = store
    seed = hermes.install(VERSION, root)
    (seed / "agent.py").write_text("# edited\n")
    assert hermes.install(VERSION, root, runtime_only=True).is_dir()
    with pytest.raises(ValueError, match="changed|differs"):
        hermes.install(VERSION, root)
    assert (seed / "agent.py").read_text() == "# edited\n"
    assert calls == ["git", "build", "probe", "validate", "validate"]


@pytest.mark.parametrize("change", ["source", "argv", "entrypoint", "symlink", "artifact", "legacy",
                                    "declaration_sha256", "source_sha256", "payload_sha256", "release_commit"])
def test_modified_release_is_rejected_without_replacing_it(store, change, monkeypatch):
    root, native, calls = store
    path = native / "runtime.json"
    if change == "legacy":
        seed, receipt = legacy_seed(root, native)
        (seed / "agent.py").write_text("# modified adapter\n")
    else:
        hermes.install(VERSION, root)
        receipt = json.loads(path.read_bytes())
    if change == "source":
        (native / receipt["entrypoint"]).chmod(0o644)
    elif change == "argv":
        receipt[RECORD] = {"argv": ["/wrong/interpreter"]}
        hermes.atomic_json(path, receipt)
    elif change == "entrypoint":
        hermes.atomic_json(path, {**receipt, "entrypoint": "../main.py"})
    elif change == "symlink":
        path.rename(native / "other.json")
        path.symlink_to("other.json")
    elif change == "artifact":
        def reject(*args):
            raise ValueError("changed dependency")

        monkeypatch.setattr(hermes.python_harness_runtime, "admit_external_artifact", reject)
    elif change.endswith("sha256") or change == "release_commit":
        hermes.atomic_json(path, {**receipt, change: "0" * len(receipt[change])})
    before = path.read_bytes() if path.exists() else None
    with pytest.raises(ValueError):
        hermes.install(VERSION, root, runtime_only=True)
    assert (path.read_bytes() if path.exists() else None) == before
    assert calls == ["git", "build", "probe"]


def test_probe_failure_does_not_publish_a_runtime_or_adapter(store, monkeypatch):
    root, native, _ = store
    monkeypatch.setattr(hermes.sandbox, "run", lambda *a, **kw: SimpleNamespace(
        returncode=1, stdout="", stderr="failed"))
    with pytest.raises(ValueError, match="version probe failed"):
        hermes.install(VERSION, root)
    assert not (native / "runtime.json").exists()
    assert not (native / "seeds").exists()


def test_runtime_only_requires_fixed_mode(tmp_path):
    with pytest.raises(ValueError, match="fixed mode"):
        hermes.install(VERSION, tmp_path, mode="editable", runtime_only=True)
