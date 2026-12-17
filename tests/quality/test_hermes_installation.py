"""Offline fixed Hermes installation, migration and adapter refresh."""
import json
from pathlib import Path
import shutil
import tempfile
from types import SimpleNamespace

import pytest

from tools.harness_setup import install_hermes_harness as hermes
from tools.harness_setup import installation_store


VERSION = "1.0.4"
RECORD = hermes.hermes_runtime.RECORD


@pytest.fixture
def store(monkeypatch, tmp_path):
    # The sandbox hides /tmp, so place the fake installation outside it.
    template = tmp_path / "template"
    shutil.copytree(hermes.TEMPLATE, template)
    monkeypatch.setattr(hermes, "TEMPLATE", template)
    artifact = {"python": "/example/python", "runtime_paths": ["/example/venv"]}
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

    monkeypatch.setattr(hermes, "_repository", repository)
    monkeypatch.setattr(hermes, "_export", export)
    monkeypatch.setattr(hermes, "_prepare_python", prepare)
    monkeypatch.setattr(hermes.sandbox, "run", probe)
    monkeypatch.setattr(hermes.python_harness_runtime, "admit_external_artifact", admit)
    with tempfile.TemporaryDirectory(prefix="hg-hermes-runtime-", dir="/var/tmp") as directory:
        root = Path(directory)
        native = root / "hermes-agent" / VERSION / "x86_64"
        yield root, native, calls
        if (native / "fixed").is_dir():
            hermes.remove_instance(native / "fixed")


def test_only_runtime_then_add_and_refresh_adapter(store):
    root, native, calls = store
    assert hermes.read_runtime(root, VERSION) is None
    source = hermes.install(f"v{VERSION}", root, runtime_only=True)
    assert not (native / "seeds").exists()
    path = native / "runtime.json"
    receipt = json.loads(path.read_bytes())
    entrypoint = source / "hermes_cli/main.py"
    record = receipt.pop(RECORD)
    assert receipt == {"schema": 1, "name": "hermes-agent", "version": VERSION, "mode": "fixed",
                       "entrypoint": entrypoint.relative_to(native).as_posix(),
                       "sha256": hermes.hermes_runtime.digest(entrypoint), "verified": True}
    before = path.stat()
    first = hermes.install(VERSION, root)
    assert hermes.install(VERSION, root) == first
    initial = (first / "agent.py").read_bytes()
    (hermes.TEMPLATE / "agent.py").write_text("# new adapter\n")
    second = hermes.install(VERSION, root)
    assert first != second and (first / "agent.py").read_bytes() == initial
    assert (second / "agent.py").read_text() == "# new adapter\n"
    assert hermes.hermes_runtime.resolve(first, {}) == hermes.hermes_runtime.resolve(second, {}) == record
    assert hermes.install(VERSION, root, runtime_only=True) == source
    assert path.stat() == before
    assert calls == ["git", "build", "probe"] + ["validate"] * 4


@pytest.mark.parametrize("registered", [True, False])
def test_legacy_install_adopted_without_git_or_rebuild(store, registered):
    root, native, calls = store
    seed = hermes.install(VERSION, root)
    if registered:
        installation_store.publish(root, "hermes-agent", VERSION, "fixed", seed)
    path = native / "runtime.json"
    before = path.read_bytes()
    path.unlink()
    assert hermes.read_runtime(root, VERSION) == json.loads(before)
    assert not path.exists()
    source = hermes.install(VERSION, root, runtime_only=True)
    assert str(source) == hermes.hermes_runtime.resolve(seed, {})["runtime_paths"][0]
    assert path.read_bytes() == before
    assert hermes.install(VERSION, root) == seed
    assert calls == ["git", "build", "probe"] + ["validate"] * 3


def test_runtime_remains_independent_of_damaged_adapter(store):
    root, _, calls = store
    seed = hermes.install(VERSION, root)
    (seed / "agent.py").write_text("# edited\n")
    assert hermes.install(VERSION, root, runtime_only=True).is_dir()
    with pytest.raises(ValueError, match="seed changed"):
        hermes.install(VERSION, root)
    assert (seed / "agent.py").read_text() == "# edited\n"
    assert calls == ["git", "build", "probe", "validate", "validate"]


@pytest.mark.parametrize("change", ["source", "argv", "entrypoint", "symlink", "artifact", "legacy"])
def test_modified_release_is_rejected_without_replacing_it(store, change, monkeypatch):
    root, native, calls = store
    seed = hermes.install(VERSION, root)
    path = native / "runtime.json"
    receipt = json.loads(path.read_bytes())
    if change == "source":
        (native / receipt["entrypoint"]).chmod(0o644)
    elif change == "argv":
        receipt[RECORD]["argv"][0] = "/wrong/interpreter"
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
    elif change == "legacy":
        path.unlink()
        (seed / "agent.py").write_text("# modified adapter\n")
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
