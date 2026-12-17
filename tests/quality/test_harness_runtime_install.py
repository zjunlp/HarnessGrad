"""Exercise the public CLI with isolated, pinned, offline npm payloads."""
from __future__ import annotations

import json
from pathlib import Path
import tempfile

import pytest

from harnessgrad.execution import node_toolchain
from tools import install_harness as installer
from tools.harness_setup import installation_store, runtime_receipt


@pytest.fixture
def store(monkeypatch, tmp_path):
    with tempfile.TemporaryDirectory(prefix="hg-runtime-only-", dir="/var/tmp") as directory:
        root = Path(directory)
        monkeypatch.delenv("HG_HARNESS_INSTALL_ROOT", raising=False)
        monkeypatch.setenv("HG_CONSOLE_HARNESS_INSTALL_ROOT", str(root))
        monkeypatch.setenv("HG_HARNESS_BINDINGS_ROOT", str(tmp_path / "bindings"))
        monkeypatch.setattr(installer.platform, "system", lambda: "Linux")
        monkeypatch.setattr(installer.platform, "machine", lambda: "x86_64")
        monkeypatch.setattr(installer, "_toolchain", lambda root: root / node_toolchain.DEFAULT.dist)
        monkeypatch.setattr(installer, "_installed_toolchain", lambda root, toolchain: root / toolchain.dist)
        yield root


def _package(instance, _, release):
    project = instance / "package"
    package = project / "node_modules" / release.package
    launcher = {
        installer.CODEX_PACKAGE: "bin/codex.js",
        "@anthropic-ai/claude-code-linux-x64": "claude",
        "@deepseek-ai/dsh": "lib/bin.js",
        "openclaw": "openclaw.mjs",
    }[release.package]
    entry = package / launcher
    entry.parent.mkdir(parents=True)
    entry.write_bytes(b"offline fixture")
    entry.chmod(0o700)
    packages = {"node_modules/" + release.package: {
        "version": release.version, "integrity": release.integrity,
    }}
    if release.package == installer.CODEX_PACKAGE:
        packages["node_modules/" + installer.npm_release.CODEX_NATIVE_PACKAGE] = {
            "version": release.version + "-linux-x64", "integrity": release.native_integrity,
        }
        binary = (project / "node_modules" / installer.npm_release.CODEX_NATIVE_PACKAGE
                  / "vendor/x86_64-unknown-linux-musl/bin/codex")
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"offline native fixture")
        binary.chmod(0o700)
    lock = project / "package-lock.json"
    lock.write_text(json.dumps({"packages": packages}))
    return lock


@pytest.mark.parametrize("name", ["codex", "openclaw", "deepseek-harness", "claude-code"])
def test_runtime_is_independent_and_rejects_tampering(store, name, monkeypatch, capsys):
    version = max(installer.verified_versions(name), key=installer._version_key)
    monkeypatch.setattr(installer, "_install_package", _package)
    args = ["install", name, "--runtime-only", "--version", version]
    assert installer.main(args) == 0
    root = Path(capsys.readouterr().out.strip())
    assert root.is_dir() and root.name == "package"
    assert not (root.parent / "harness").exists()
    assert not (store / ".launchable").exists()
    assert not (root.parent.parent / "installation.json").exists()
    record, entry = runtime_receipt.read(store, name, version)
    assert record["schema"] == 2 and record["verified"] and entry.is_relative_to(root)
    assert node_toolchain.recorded(record["node_version"], record["npm_version"]) == node_toolchain.DEFAULT
    monkeypatch.setattr(installer, "_install_package", lambda *_: pytest.fail("downloaded twice"))
    monkeypatch.setattr(installer, "_toolchain", lambda *_: pytest.fail("reprovisioned Node"))
    if name in ("codex", "claude-code"):
        monkeypatch.setattr(installer, "_installed_toolchain", lambda *_: pytest.fail("native runtime needs no Node"))
    assert installer.main([*args, "--mode", "fixed"]) == 0
    assert Path(capsys.readouterr().out.strip()) == root
    assert installer.main(["list", "--json"]) == 0
    row, = json.loads(capsys.readouterr().out)["installations"]
    assert row["mode"] == "fixed" and row["runtime_only"]
    assert installer.main(["doctor", name]) == 0
    capsys.readouterr()
    entry.write_bytes(b"modified payload")
    assert installer.main(args) == 1
    assert "differs" in capsys.readouterr().err
    assert installer.main(["doctor", name]) == 1


def test_moved_codex_native_profile_pins_the_helpers_used_by_customization(store, monkeypatch):
    def package(instance, node_root, release):
        lock = _package(instance, node_root, release)
        vendor = (lock.parent / "node_modules" / installer.npm_release.CODEX_NATIVE_PACKAGE
                  / "vendor/x86_64-unknown-linux-musl")
        for name in ("bin/codex-code-mode-host", "codex-path/rg", "codex-resources/bwrap"):
            file = vendor / name
            file.parent.mkdir(exist_ok=True)
            file.write_text(name)
            file.chmod(0o755)
        return lock

    monkeypatch.setattr(installer, "_install_package", package)
    source, moved = store / "original", store / "moved"
    version = "0.178.0"
    installer.install_harness("codex", version, source, runtime_only=True)
    source.rename(moved)
    record, entry = runtime_receipt.read(moved, "codex", version)
    native = record["profiles"]["native"]
    assert native["entrypoint"] == record["entrypoint"]
    files = {f["role"]: f for f in native["files"]}
    assert set(files) == {"executable", "code-mode-host", "rg", "bwrap"}
    assert all(not Path(f["path"]).is_absolute() for f in files.values())
    helper = moved / "codex" / version / files["rg"]["path"]
    helper.unlink()
    assert entry.is_file()
    with pytest.raises(ValueError, match="differs"):
        installer.install_harness("codex", version, moved, runtime_only=True, offline=True)


@pytest.mark.parametrize("schema", [1, 2])
def test_add_adapter_after_legacy_runtime_and_recover_failure(store, monkeypatch, schema):
    monkeypatch.setattr(installer, "_install_package", _package)
    version = "0.178.0"
    legacy = node_toolchain.recorded("24.22.2", "11.19.1")
    with monkeypatch.context() as previous:
        previous.setattr(node_toolchain, "DEFAULT", legacy)
        runtime = installer.install_harness("codex", version, store, runtime_only=True)
    receipt_path = store / "codex" / version / "x86_64/runtime.json"
    if schema == 1:
        recipe = installer.npm_release.recipe_for("codex", version)
        installer.atomic_json(receipt_path, installer.npm_release.runtime_record("codex", recipe, runtime.parent, legacy))
    initial = receipt_path.read_bytes()
    monkeypatch.setattr(installer, "_install_package", lambda *_: pytest.fail("downloaded twice"))
    monkeypatch.setattr(installer, "_toolchain", lambda *_: pytest.fail("provisioned a new Node for an old runtime"))

    def broken(*args, **kwargs):
        raise ValueError("adapter probe failed")

    monkeypatch.setattr(installer.codex, "configure", broken)
    with pytest.raises(ValueError, match="probe failed"):
        installer.install_harness("codex", version, store)
    assert not (runtime.parent / "harness").exists()
    assert receipt_path.read_bytes() == initial

    def bind(harness, launcher, *, node, **kwargs):
        assert node == str(store / legacy.dist / "bin/node")
        path = harness / "harness.json"
        manifest = json.loads(path.read_text())
        paths = [node, str(runtime)]
        record = {"version": "codex-cli " + version, "argv": [node, launcher], "runtime_paths": paths}
        path.write_text(json.dumps({**manifest, "_codex_runtime": record, "runtime_paths": paths}))
        return record

    monkeypatch.setattr(installer.codex, "configure", bind)
    harness = installer.install_harness("codex", version, store, mode="fixed")
    if schema == 1:
        assert harness.parent == runtime.parent
        assert (store / ".launchable/x86_64/codex/fixed" / f"{version}.json").is_file()
        adapter = json.loads((runtime.parent.parent / "installation.json").read_bytes())
        assert node_toolchain.recorded(adapter["node_version"], adapter["npm_version"]) == legacy
    else:
        assert not (store / ".launchable").exists() and not harness.is_relative_to(store)
        assert installation_store.local_binding(store, "codex", version) == harness
        monkeypatch.setattr(installer.codex, "configure", broken)
        with pytest.raises(ValueError, match="probe failed"):
            installer.install_harness("codex", version, store, offline=True)
        assert installation_store.local_binding(store, "codex", version) == harness
    assert receipt_path.read_bytes() == initial
    (harness / "harness.json").unlink()
    assert installer.install_harness("codex", version, store, runtime_only=True) == runtime


def test_custom_root_precedes_xdg_and_can_be_overridden(store, monkeypatch, capsys):
    data = store / "xdg"
    monkeypatch.setenv("XDG_DATA_HOME", str(data))
    assert installer.default_root() == store
    monkeypatch.setenv("HG_HARNESS_INSTALL_ROOT", str(store / "preferred"))
    assert installer.default_root() == store / "preferred"
    monkeypatch.setattr(installer, "_install_package", _package)
    assert installer.main(["install", "codex", "--runtime-only", "--install-root", str(store / "custom")]) == 0
    assert Path(capsys.readouterr().out.strip()).is_relative_to(store / "custom")
    monkeypatch.delenv("HG_HARNESS_INSTALL_ROOT")
    monkeypatch.delenv("HG_CONSOLE_HARNESS_INSTALL_ROOT")
    assert installer.default_root() == data / "harnessgrad/base-harnesses"


@pytest.mark.parametrize("args", [["loop"], ["pi", "--mode", "editable"], ["codex", "--mode", "editable"]])
def test_unsupported_install_has_no_side_effects(store, args):
    assert installer.main(["install", *args, "--runtime-only"]) == 1
    assert not list(store.iterdir())
