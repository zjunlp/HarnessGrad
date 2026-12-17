"""Offline inventory and integrity checks against temporary installation stores."""
import json
import platform
from unittest.mock import Mock

import pytest

from harnessgrad.cli import main
from harnessgrad.execution import node_toolchain
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, digest
from tools import loop_releases as loop
from tools.harness_setup import installation_store as store, native_release, npm_release


def _run(root, *args):
    return main(["harness", *args, "--install-root", str(root)])


def _json(root, capsys, *args, code=0):
    assert _run(root, *args, "--json") == code
    captured = capsys.readouterr()
    assert not captured.err
    result = json.loads(captured.out)
    assert bool(result["errors"]) == bool(code)
    return result


def _runtime(root, name="pi", version="1.10.0", *, verified=True):
    release = root / name / version
    native = release / platform.machine()
    native.mkdir(parents=True)
    base = native if name == "pi" else release
    entry = base / "install-fixture" / ("pi/pi" if name == "pi" else "package/node_modules/openclaw/openclaw.mjs")
    entry.parent.mkdir(parents=True)
    entry.write_text("fixture content, never executed")
    receipt = {"schema": 1, "name": name, "version": version, "mode": "fixed", "verified": verified,
               "instance": "install-fixture", "entrypoint": entry.relative_to(base).as_posix(), "sha256": digest(entry)}
    if base == release:
        lock = release / "install-fixture/package/package-lock.json"
        recipe = npm_release.recipe_for(name, version)
        lock.write_text(json.dumps({"packages": {"node_modules/openclaw": {
            "version": version, "integrity": recipe.integrity,
        }}}))
        receipt = npm_release.runtime_record(name, recipe, release / "install-fixture", node_toolchain.DEFAULT)
    path = native / "runtime.json"
    atomic_json(path, receipt)
    return path, entry


def test_empty_store_and_missing_selection_create_nothing(tmp_path, capsys):
    root = tmp_path / "absent"
    assert _run(root, "list") == 0
    assert "No harnesses installed" in capsys.readouterr().out
    assert _json(root, capsys, "list") == {"installations": [], "errors": []}
    for action in ("info", "doctor"):
        result = _json(root, capsys, action, "pi", "--version", "1.10.0", code=1)
        assert "pi 1.10.0" in result["errors"][0]
    assert not root.exists()


def test_inventory_merges_registered_adapters_and_runtime_without_hashing(tmp_path, monkeypatch, capsys):
    path, entry = _runtime(tmp_path)
    _runtime(tmp_path, version="1.9.1", verified=False)
    seeds = {}
    for mode in ("fixed", "editable"):
        seed = path.parent / mode / "harness"
        seed.mkdir(parents=True)
        manifest = {"name": "pi", "version": "0.1.0", "_pi_runtime": {"version": "1.10.0"}}
        if mode == "editable":
            manifest["runtime"] = {"kind": "npm"}
        atomic_json(seed / "harness.json", manifest)
        store.publish(tmp_path, "pi", "1.10.0", mode, seed)
        seeds[mode] = seed
    validate = Mock(return_value={"pi": {"installation_sha256": "a" * 64}})
    native = Mock()
    monkeypatch.setattr(store.InstalledHarness, "validate", validate)
    monkeypatch.setattr(native_release, "validate_runtime", native)
    monkeypatch.setattr(store, "digest", Mock(side_effect=AssertionError("unexpected hash")))
    assert _run(tmp_path, "list") == 0
    lines = capsys.readouterr().out.splitlines()
    assert lines[0].split()[:3] == ["NAME", "VERSION", "MODE"]
    assert len(lines) == 4
    rows = _json(tmp_path, capsys, "list")["installations"]
    assert [(row["version"], row["mode"], row["verified"], row["runtime_only"]) for row in rows] == [
        ("1.10.0", "fixed", True, False), ("1.9.1", "fixed", False, True), ("1.10.0", "editable", True, False)]
    assert rows[0]["path"] == str(seeds["fixed"]) and rows[0]["entrypoint"] == str(entry)
    assert rows[2]["path"] == str(seeds["editable"]) and rows[2]["entrypoint"] is None
    args = ["pi", "--version", "v1.10.0", "--mode", "fixed"]
    assert _run(tmp_path, "info", *args) == 0
    info = capsys.readouterr().out
    assert all(value in info for value in ("verified", "0.1.0", str(seeds["fixed"]), str(entry)))
    assert "editable" not in info
    native.assert_not_called()
    validate.assert_not_called()
    assert _run(tmp_path, "doctor", *args) == 0
    assert "OK pi 1.10.0 fixed" in capsys.readouterr().out
    validate.assert_called_once_with({})
    native.assert_called_once_with(json.loads(path.read_bytes()), entry, admitted_sha256="a" * 64)


@pytest.mark.parametrize("damage", ["entrypoint", "lock"])
def test_doctor_checks_standalone_npm_and_continues_after_failure(tmp_path, capsys, damage):
    receipt, entry = _runtime(tmp_path, "openclaw", "2026.12.12")
    package = receipt.parents[1] / "install-fixture/package"
    row, = _json(tmp_path, capsys, "doctor")["installations"]
    assert row["runtime_only"] and row["path"] == str(package) and row["entrypoint"] == str(entry)
    loop.install("0.3.0", tmp_path)
    changed = entry if damage == "entrypoint" else package / "package-lock.json"
    changed.write_text("modified")
    assert len(_json(tmp_path, capsys, "list")["installations"]) == 2
    report = _json(tmp_path, capsys, "doctor", code=1)
    assert [row["name"] for row in report["installations"]] == ["loop"]
    assert damage in report["errors"][0]
    assert changed.read_text() == "modified"


@pytest.mark.parametrize("change", [
    {"name": "codex"}, {"version": "1.1.1"}, {"mode": "editable"}, {"schema": True},
    {"verified": "yes"}, {"sha256": "bad"}, {"base": "native"}, {"entrypoint": "../other"},
    {"entrypoint": "/absolute"}, {"instance": "install-other"},
])
def test_doctor_refuses_invalid_runtime_receipt(tmp_path, capsys, change):
    path, _ = _runtime(tmp_path, "openclaw", "2026.12.12")
    atomic_json(path, {**json.loads(path.read_bytes()), **change})
    result = _json(tmp_path, capsys, "doctor", code=1)
    assert not result["installations"] and "openclaw 2026.12.12" in result["errors"][0]


@pytest.mark.parametrize("target", ["receipt", "entry", "parent"])
def test_runtime_and_entrypoint_must_be_owned(tmp_path, capsys, target):
    root = tmp_path / "store"
    receipt, entry = _runtime(root, "openclaw", "2026.12.12")
    path = {"receipt": receipt, "entry": entry, "parent": entry.parent}[target]
    outside = path.rename(tmp_path / "outside")
    path.symlink_to(outside)
    result = _json(root, capsys, "doctor", code=1)
    assert "store" in result["errors"][0] and path.is_symlink()


def test_legacy_adapter_receipt_checks_manifest_without_migration(tmp_path, capsys):
    release = tmp_path / "pi/1.10.0" / platform.machine()
    harness = release / "install-old/harness"
    harness.mkdir(parents=True)
    (harness / "agent.py").write_text("raise AssertionError('must not execute adapter')")
    manifest = harness / "harness.json"
    contents = {"name": "pi", "entrypoint": "agent.py", "version": "0.1.0", "_pi_runtime": {"version": "1.10.0"}}
    atomic_json(manifest, contents)
    atomic_json(release / "installation.json", {
        "schema": 1, "instance": "install-old", "manifest_sha256": digest(manifest),
    })
    row, = _json(tmp_path, capsys, "info", "pi")["installations"]
    assert row["path"] == str(harness) and row["adapter_version"] == "0.1.0"
    atomic_json(manifest, {**contents, "version": "0.2.0"})
    result = _json(tmp_path, capsys, "doctor", "pi", code=1)
    assert "manifest differs" in result["errors"][0]
    assert not (tmp_path / ".launchable").exists() and not (release / "runtime.json").exists()


@pytest.mark.parametrize("mode", ["fixed", "editable"])
def test_legacy_hermes_seed_is_listed_only_in_its_own_mode(tmp_path, capsys, mode):
    seed = tmp_path / "hermes-agent/1.0.4" / platform.machine() / "seeds" / ("a" * 64) / "harness"
    seed.mkdir(parents=True)
    manifest = {"name": "hermes-agent", "version": "0.1.0"}
    if mode == "editable":
        (seed / "hermes").mkdir()
        atomic_json(seed / "hermes/install-stamp.json", {"baseVersion": "1.0.4"})
    else:
        manifest["_hermes_runtime"] = {"version": "1.0.4"}
    atomic_json(seed / "harness.json", manifest)
    row, = _json(tmp_path, capsys, "info", "hermes-agent")["installations"]
    assert row["mode"] == mode and row["path"] == str(seed)
    assert not row["runtime_only"] and row["verified"]
    assert not (tmp_path / ".launchable").exists()


def test_loop_study_source_has_distinct_adapter_version_and_byte_check(tmp_path, capsys):
    harness = loop.install(loop.STUDY_RELEASE, tmp_path)
    row, = _json(tmp_path, capsys, "doctor", "loop")["installations"]
    assert (row["version"], row["adapter_version"], row["mode"]) == (loop.STUDY_RELEASE, "0.2.0", "source")
    assert row["path"] == str(harness)
    (harness / "agent.py").write_text("preserve edits")
    assert _run(tmp_path, "doctor", "loop") == 1
    assert "Loop source differs" in capsys.readouterr().err
    assert (harness / "agent.py").read_text() == "preserve edits"
