"""Offline controls for editable Pi evaluation and installation recovery."""
import json
import os
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace

import pytest

from base_harness.pi import pi_runtime
from eval.containers import npm_runtime
from eval.run import runner
from harnessgrad.execution import node_toolchain
from harnessgrad.execution.python_runtime import python_artifacts
from tools.harness_setup import install_pi_harness as installer


@pytest.fixture
def installed_pi(monkeypatch, request):
    monkeypatch.delenv("HARNESSGRAD_WORK_ROOT", raising=False)
    version = "1.6.0"
    legacy = getattr(request, "param", False)
    toolchain = node_toolchain.recorded("24.22.2", "11.19.1") if legacy else node_toolchain.DEFAULT
    with tempfile.TemporaryDirectory(prefix="hg-pi-runtime-", dir=Path.home()) as directory:
        root = Path(directory).resolve()
        release = root / "pi" / version / "x86_64" / "editable"
        repo = release / "install-fixture" / "harness"
        source = repo / "pi"
        for name in (pi_runtime.SOURCE_CLI, pi_runtime.SOURCE_RESOLVER):
            script = source / name
            script.parent.mkdir(parents=True, exist_ok=True)
            script.write_text("// fixture\n")
        lock = source / "package-lock.json"
        lock.write_text('{"lockfileVersion":3,"packages":{}}')

        node = root / toolchain.dist
        for name in ("bin/node", "lib/node_modules/npm/bin/npm-cli.js"):
            executable = node / name
            executable.parent.mkdir(parents=True, exist_ok=True)
            executable.write_text("fixture")
        pin = npm_runtime.digest(node / "bin/node")
        node_metadata = {"node_sha256": pin, "npm_sha256": pin}
        (node / ".harnessgrad-node.json").write_text(json.dumps({
            "archive_sha256": toolchain.archive_sha256, **node_metadata,
        }))
        commit, archive_sha = pi_runtime.SOURCE_RELEASES[version]
        (repo / "harness.json").write_text(json.dumps({
            "name": "pi", "entrypoint": "agent.py", "runtime": {"kind": "npm", "source": "pi"},
            "runtime_paths": [str(node)],
            pi_runtime.RECORD: {"schema": pi_runtime.EDITABLE_SCHEMA, "version": version,
                "release_commit": commit, "source_archive_sha256": archive_sha,
                "node_version": toolchain.node_version, "npm_version": toolchain.npm_version, **node_metadata},
        }))
        (repo / "agent.py").write_text("raise AssertionError('fixture must not launch a real actor')\n")
        _, _, store, key, _ = npm_runtime._binding(repo)
        artifact = store / key
        dependency = artifact / "workspace/node_modules/fixture.js"
        dependency.parent.mkdir(parents=True)
        dependency.write_text("// original package\n")
        npm_runtime.freeze(artifact / "workspace")
        write_dependency_receipt(artifact)
        (release / "installation.json").write_text(json.dumps({
            "instance": repo.parent.name, "source_sha256": installer.source_fingerprint(repo),
            "template_sha256": "0" * 64 if legacy else installer.source_fingerprint(installer.TEMPLATE),
        }))
        yield repo, root, node, artifact, dependency, lock


def write_dependency_receipt(artifact):
    (artifact / "receipt.json").write_text(json.dumps({
        "directories": ["node_modules"], "tree_sha256": npm_runtime._inventory(artifact / "workspace"),
    }))


def evaluate(repo, cache):
    return runner.evaluate(repo, [{"task_id": "t", "goal": "fixture"}], {}, cache=cache,
                           harness_sha="fixture-source", persist_trial_report=False)


@pytest.fixture
def reusable_inventory(monkeypatch):
    monkeypatch.setattr(npm_runtime, "frozen_inventory_device", lambda path: path.stat().st_dev)
    # Exercise cache hits even when a fixture was just written within the ctime guard window.
    clock = SimpleNamespace(time_ns=lambda: time.time_ns() + 2_000_000_000)
    monkeypatch.setattr(python_artifacts, "time", clock)


def test_pi_dependency_check_reuses_unchanged_file_bytes(installed_pi, reusable_inventory, monkeypatch):
    repo, _, _, artifact, dependency, _ = installed_pi
    receipt = json.loads((artifact / "receipt.json").read_text())
    reads = []
    original = python_artifacts.digest

    def track(path):
        reads.append(path)
        return original(path)

    monkeypatch.setattr(python_artifacts, "digest", track)
    first = npm_runtime.identity(repo)
    assert first["dependency_tree_sha256"] == receipt["tree_sha256"]
    assert npm_runtime.identity(repo) == first
    assert reads == [dependency]


def test_pi_rejects_mismatched_bundled_npm(installed_pi):
    repo, *_ = installed_pi
    manifest_path = repo / "harness.json"
    manifest = json.loads(manifest_path.read_text())
    manifest[pi_runtime.RECORD]["npm_version"] = "11.19.1"
    manifest_path.write_text(json.dumps(manifest))
    with pytest.raises(ValueError, match="Unknown installed Node.js/npm toolchain"):
        npm_runtime.identity(repo)


@pytest.mark.parametrize("condition", ["unsupported-filesystem", "writable", "hard-linked", "recent"])
def test_pi_dependency_inventory_rehashes_files_ineligible_for_reuse(
        tmp_path, reusable_inventory, monkeypatch, condition):
    layout = tmp_path / "layout"
    layout.mkdir()
    dependency = layout / "package.js"
    dependency.write_text("// fixture\n")
    if condition == "unsupported-filesystem":
        monkeypatch.setattr(npm_runtime, "frozen_inventory_device", lambda _: None)
    elif condition == "hard-linked":
        os.link(dependency, tmp_path / "extra-link")
    if condition != "writable":
        dependency.chmod(0o444)
    if condition == "recent":
        monkeypatch.setattr(python_artifacts, "time", SimpleNamespace(time_ns=lambda: dependency.stat().st_ctime_ns))
    expected = npm_runtime._inventory(layout)
    reads = []
    original = python_artifacts.digest

    def track(path):
        reads.append(path)
        return original(path)

    monkeypatch.setattr(python_artifacts, "digest", track)
    for _ in range(2):
        assert npm_runtime._inventory(layout, reuse_frozen=True) == expected
    assert reads == [dependency, dependency]


def test_pi_dependency_inventory_rechecks_tree_shape(tmp_path, reusable_inventory):
    layout = tmp_path / "layout"
    layout.mkdir()
    dependency = layout / "package.js"
    dependency.write_text("// fixture\n")
    dependency.chmod(0o444)
    original = npm_runtime._inventory(layout, reuse_frozen=True)
    dependency.chmod(0o555)
    assert npm_runtime._inventory(layout, reuse_frozen=True) != original
    dependency.chmod(0o444)
    link = layout / "extra.js"
    link.symlink_to(dependency.name)
    assert npm_runtime._inventory(layout, reuse_frozen=True) != original
    link.unlink()
    assert npm_runtime._inventory(layout, reuse_frozen=True) == original
    link.symlink_to("../outside.js")
    with pytest.raises(ValueError, match="dependency link escapes"):
        npm_runtime._inventory(layout, reuse_frozen=True)


def test_pi_rejects_editable_manifest_without_installation(tmp_path, monkeypatch):
    (tmp_path / "harness.json").write_text(json.dumps({
        "name": "pi", "runtime": {"kind": "npm", "source": "pi"},
    }))

    def actor(*args, **kwargs):
        pytest.fail("an unprepared editable Pi must never launch")

    monkeypatch.setattr(runner, "_run_one", actor)
    result = runner.run_one(tmp_path, {"task_id": "t", "goal": "fixture"})
    assert result["invalid"]["stage"] == "harness runtime preparation"
    assert "requires a prepared installation" in result["invalid"]["detail"]


def test_pi_evaluation_merges_checks_and_rechecks_cache_hits(installed_pi, reusable_inventory, monkeypatch):
    repo, _, _, _, dependency, _ = installed_pi
    inventory = npm_runtime._inventory
    scans = []
    launches = []

    def counted(layout, **kwargs):
        scans.append(layout)
        return inventory(layout, **kwargs)

    def actor(*args, npm_mounts, **kwargs):
        assert npm_runtime.mount_points(npm_mounts) == ((dependency.parent, repo / "pi/node_modules"),)
        launches.append(args[1]["task_id"])
        return {"task_id": "t", "exit_code": 0, "trace": "", "verdict": {"score": 1.0, "passed": True}}

    monkeypatch.setattr(npm_runtime, "_inventory", counted)
    monkeypatch.setattr(runner, "_run_one", actor)
    cache = {}
    first = evaluate(repo, cache)
    assert not first["invalid"] and first["per_task"] == {"t": 1.0}
    assert len(scans) == 3 and launches == ["t"]
    scans.clear()
    assert evaluate(repo, cache)["cached_tasks"] == ["t"]
    assert len(scans) == 2 and launches == ["t"]

    lookup = runner.measurement_cache.lookup

    def drift_after_lookup(*args, **kwargs):
        hit = lookup(*args, **kwargs)
        assert hit.hit is not None
        before = dependency.stat()
        dependency.chmod(0o644)
        dependency.write_bytes(b"x" * before.st_size)
        dependency.chmod(0o444)
        os.utime(dependency, ns=(before.st_atime_ns, before.st_mtime_ns))
        return hit

    monkeypatch.setattr(runner.measurement_cache, "lookup", drift_after_lookup)
    refused = evaluate(repo, cache)
    assert refused["cached_tasks"] == [] and launches == ["t"]
    assert refused["invalid"]["t"]["stage"] == "harness runtime identity"


@pytest.mark.parametrize("when", ["before", "during"])
def test_pi_rejects_a_different_valid_runtime(installed_pi, monkeypatch, when):
    repo, _, _, artifact, dependency, _ = installed_pi
    run_one = runner.run_one
    launches = []

    def change_runtime():
        dependency.chmod(0o644)
        dependency.write_text("// different prepared package\n")
        dependency.chmod(0o444)
        write_dependency_receipt(artifact)

    def measure(*args, **kwargs):
        if when == "before":
            change_runtime()
        return run_one(*args, **kwargs)

    def actor(*args, **kwargs):
        launches.append(args[1]["task_id"])
        change_runtime()
        return {"task_id": "t", "exit_code": 0, "trace": "", "verdict": {"score": 1.0, "passed": True}}

    monkeypatch.setattr(runner, "run_one", measure)
    monkeypatch.setattr(runner, "_run_one", actor)
    cache = {}
    result = evaluate(repo, cache)
    assert not cache and not result["per_task"]
    assert result["invalid"]["t"]["stage"] == "harness runtime identity"
    assert launches == (["t"] if when == "during" else [])


@pytest.mark.parametrize("installed_pi", [False, True], indirect=True, ids=["default", "legacy"])
def test_reinstall_rebuilds_only_missing_dependencies_from_existing_lock(installed_pi, monkeypatch):
    repo, root, node, artifact, dependency, lock = installed_pi
    identity = npm_runtime.identity(repo)
    receipt = repo.parents[1] / "installation.json"
    original_receipt = receipt.read_bytes()
    lock_bytes, package = lock.read_bytes(), dependency.read_bytes()
    calls = []

    def npm_ci(argv, *, cwd, **kwargs):
        assert "ci" in argv and "--ignore-scripts" in argv
        assert argv[0] == str(node / "bin/node")
        calls.append((cwd / lock.name).read_bytes())
        prepared = cwd / "node_modules" / dependency.name
        prepared.parent.mkdir()
        prepared.write_bytes(package)
        return SimpleNamespace(returncode=0)

    def unexpected_download(*args):
        pytest.fail("recovery should use the original source snapshot and toolchain")

    monkeypatch.setattr(installer, "_extract", unexpected_download)
    monkeypatch.setattr(npm_runtime.sandbox, "run", npm_ci)
    artifact.rename(root / "held-fixture-artifact")
    assert installer.install("1.6.0", root, mode="editable", provision_node=unexpected_download) == repo
    assert calls == [lock_bytes]
    assert npm_runtime.identity(repo) == identity and receipt.read_bytes() == original_receipt
    assert installer.install("1.6.0", root, mode="editable", provision_node=unexpected_download) == repo
    dependency.chmod(0o644)
    dependency.write_bytes(b"corrupt dependency")
    with pytest.raises(ValueError, match="contents changed"):
        installer.install("1.6.0", root, mode="editable", provision_node=unexpected_download)
    assert calls == [lock_bytes]
