"""Declared runtime/lifecycle controls. No model or network access."""
import errno
import json
import os
from pathlib import Path
from subprocess import CompletedProcess

import pytest

from eval.ckpt.source_tree import copy_harness
from eval.containers import bun_runtime as runtime


def harness(tmp_path, *, name="renamed-agent"):
    repo = tmp_path / "candidate"
    repo.mkdir()
    spec = {"kind": "bun", "source": "engine", "entrypoint": "app/main.ts", "package": "@sample/app"}
    (repo / "harness.json").write_text(json.dumps({
        "name": name, "version": "1", "entrypoint": "agent.py", "runtime": spec}))
    (repo / "agent.py").write_text("print('unused')")
    source = repo / "engine"
    (source / "app").mkdir(parents=True)
    (source / "app/main.ts").write_text("export const n = 1")
    (source / "bun.lock").write_text("fixture lock")
    (source / "package.json").write_text('{"name":"fixture"}')
    return repo


def fake_runtime(tmp_path, monkeypatch):
    bun = tmp_path / "bin/bun"
    bun.parent.mkdir()
    bun.write_bytes(b"fixture runtime")
    cache = tmp_path / "cache/bun"
    cache.mkdir(parents=True)
    calls = []
    monkeypatch.setattr(runtime, "runtime_settings", lambda: (bun, cache))
    def run(argv, *, cwd, **kwargs):
        calls.append(argv)
        if "--version" in argv:
            return "1.4.4"
        if "install" in argv:
            modules = Path(cwd) / "node_modules"
            package = modules / ".bun/sample/node_modules/sample"
            package.mkdir(parents=True)
            (package / "index.js").write_text("third party")
            (modules / "sample").symlink_to(".bun/sample/node_modules/sample")
            return ""
        return '{"ok":true}'
    monkeypatch.setattr(runtime, "_run", run)
    return bun, cache, calls


def test_declared_runtime_copy_does_not_depend_on_harness_name(tmp_path):
    repo = harness(tmp_path)
    (repo / "engine/node_modules").mkdir()
    (repo / "engine/node_modules/old").write_text("old")
    copy_harness(repo, tmp_path / "copy")
    assert (tmp_path / "copy/engine/app/main.ts").is_file()
    assert not (tmp_path / "copy/engine/node_modules").exists()


def test_formal_cache_miss_never_installs(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    with pytest.raises(runtime.RuntimeUnavailable, match="configure_bun_harness"):
        runtime.prepare(repo)
    assert not any("install" in call for call in calls)


def test_explicit_setup_then_source_rewrite_reuses_store(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    first = runtime.configure(repo)
    assert first["installed"]
    assert any("@sample/app..." in c for c in calls)
    install = next(call for call in calls if "install" in call)
    assert install[install.index("--backend") + 1] == "copyfile"
    (repo / "engine/app/main.ts").write_text("export const n = 2")
    calls.clear()
    second = runtime.prepare(repo)
    assert second["cache_hit"] and not second["installed"]
    assert first["identity"] == second["identity"]
    assert not any("install" in call for call in calls)
    assert (repo / "engine/node_modules/sample/index.js").read_text() == "third party"


def test_bun_smoke_attaches_prepared_dependencies_to_its_own_copy(tmp_path, monkeypatch):
    from eval.containers import sandbox
    from harnessgrad.execution import harness_validation

    repo = harness(tmp_path)
    work = tmp_path / "smoke"
    (repo / "alias.ts").symlink_to(repo / "engine/app/main.ts")
    bun, _, calls = fake_runtime(tmp_path, monkeypatch)
    prepared = runtime.configure(repo)
    calls.clear()
    monkeypatch.setenv("HG_AGENT_BACKEND", "openai")
    monkeypatch.setenv("HG_AGENT_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_AGENT_API_KEY", "synthetic-host-key")
    monkeypatch.setenv("HG_AGENT_OPENCODE_WIRE", "responses")
    monkeypatch.setenv("HG_RESPONSES_OVERLAY", str(tmp_path / "missing-overlay"))
    launches = []

    def run(argv, *, repo, task_dir, env, network, runtime_paths=(), **kwargs):
        if argv != ["/bin/true"]:
            assert repo.is_relative_to(work)
            assert Path(env["HG_HARNESS_ENTRYPOINT"]) == repo / "engine/app/main.ts"
            assert (repo / "alias.ts").resolve(strict=True) == Path(env["HG_HARNESS_ENTRYPOINT"])
            assert Path(env["HG_HARNESS_BUN"]) == bun
            assert (repo / "engine/node_modules/sample/index.js").read_text() == "third party"
            assert Path(prepared["dependency_store"]) in runtime_paths
            assert env["HG_AGENT_BACKEND"] == "mock"
            assert not ({"HG_AGENT_BASE_URL", "HG_AGENT_API_KEY", "HG_AGENT_OPENCODE_WIRE",
                         "HG_RESPONSES_OVERLAY"} & env.keys())
            assert network == "none"
            (task_dir / "answer.txt").write_text("ok")
            launches.append(repo)
        return CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(sandbox, "run", run)
    assert harness_validation.validate(repo, smoke=True, work_root=work) == []
    assert len(launches) == 1 and not launches[0].exists()
    assert not any("install" in argv for argv in calls)
    assert harness_validation.smoke(repo, platform=harness_validation.ROOT, work_root=work)[0]["code"] == "service-not-ready"
    assert len(launches) == 1  # The upload entry point never attaches a host Bun runtime.


def test_offline_configuration_reports_old_bun_before_installing(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    fake_runtime(tmp_path, monkeypatch)
    monkeypatch.setattr(runtime, "_run", lambda argv, **kw: (
        "1.4.3" if "--version" in argv else pytest.fail("only the version may be probed")))
    with pytest.raises(runtime.RuntimeUnavailable, match="requires Bun 1.4.4 or newer"):
        runtime.configure(repo)


def test_preparation_reuses_digests_and_parser_and_invalidates_source_edits(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    runtime.prepare(repo)  # Verify the store at its published path.
    calls.clear()
    monkeypatch.setattr(runtime, "file_digest", lambda _: pytest.fail("unexpected content read"))
    assert runtime.identity(repo) == configured["identity"]
    assert runtime.prepare(repo)["identity"] == configured["identity"]
    assert not any("-e" in call for call in calls)

    entry = repo / "engine/app/main.ts"
    before = entry.stat()
    entry.write_text("export const n = 2")
    os.utime(entry, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert runtime.prepare(repo)["identity"] == configured["identity"]
    assert sum("-e" in call for call in calls) == 1


@pytest.mark.parametrize("field,value", [("source", "../other"), ("entrypoint", "/tmp/entry.ts"),
                                         ("kind", "unknown"), ("source", "engine\\other")])
def test_invalid_declaration_is_rejected(tmp_path, field, value):
    from eval.ckpt.source_tree import runtime_spec
    repo = harness(tmp_path)
    manifest = json.loads((repo / "harness.json").read_text())
    manifest["runtime"][field] = value
    (repo / "harness.json").write_text(json.dumps(manifest))
    with pytest.raises(ValueError):
        runtime_spec(repo)


@pytest.mark.parametrize("variable", ["HG_HARNESS_SOURCE", "HG_HARNESS_ENTRYPOINT"])
def test_conflicting_bun_path_is_rejected_before_formal_preparation(tmp_path, monkeypatch, variable):
    from eval.run.runner import run_one
    repo = harness(tmp_path)
    monkeypatch.setenv(variable, str(tmp_path / "external"))
    monkeypatch.setattr(runtime, "prepare", lambda repo: pytest.fail("must reject before preparing"))
    result = run_one(repo, {"task_id": "ownership", "prompt": "unused"})
    assert result["invalid"]["stage"] == "harness runtime preparation"
    assert f"{variable} differs from the declared Bun runtime" in result["invalid"]["detail"]


def test_changed_binary_cannot_reuse_runtime_identity(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    bun, _, _ = fake_runtime(tmp_path, monkeypatch)
    first = runtime.configure(repo)
    bun.write_bytes(b"changed bytes, same version")
    with pytest.raises(runtime.RuntimeUnavailable, match="configure_bun_harness"):
        runtime.prepare(repo)
    second = runtime.configure(repo)
    assert first["identity"] != second["identity"]


def test_changed_lock_requires_explicit_preparation(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    runtime.configure(repo)
    (repo / "engine/bun.lock").write_text("changed lock")
    calls.clear()
    with pytest.raises(runtime.RuntimeUnavailable, match="configure_bun_harness"):
        runtime.prepare(repo)
    assert not any("install" in call for call in calls)


def test_source_symlink_escape_is_rejected(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    fake_runtime(tmp_path, monkeypatch)
    outside = tmp_path / "foreign.ts"
    outside.write_text("export const n = 9")
    (repo / "engine/app/main.ts").unlink()
    (repo / "engine/app/main.ts").symlink_to(outside)
    with pytest.raises(runtime.RuntimeUnavailable, match="declared source"):
        runtime.prepare(repo)


def test_source_root_symlink_cannot_be_treated_as_owned_source(tmp_path):
    repo = harness(tmp_path)
    external = tmp_path / "external-engine"
    (repo / "engine").rename(external)
    (repo / "engine").symlink_to(external, target_is_directory=True)
    with pytest.raises(runtime.RuntimeUnavailable, match="belong to this candidate"):
        runtime.owned_source(repo)


def test_runtime_identity_survives_result_cache_and_binary_change(tmp_path, monkeypatch):
    from eval.run import runner
    repo = harness(tmp_path)
    bun, _, _ = fake_runtime(tmp_path, monkeypatch)
    expected = runtime.configure(repo)["identity"]
    calls = []
    def run(repo, task, *args, runtime_receipt, **kwargs):
        calls.append(task["task_id"])
        runtime_receipt["bun"] = runtime.prepare(repo)
        return {"task_id": task["task_id"], "answer": "ok", "trace": "", "exit_code": 0,
                "stderr": "", "verdict": {"kind": "command", "passed": True},
                "harness_runtime": {"source": "platform", "python": None}}
    monkeypatch.setattr(runner, "_run_one", run)
    monkeypatch.setattr(runner, "snapshot", lambda root: {})
    tasks = [{"task_id": "t", "prompt": "offline control"}]
    cache = {}
    first = runner._evaluate(repo, tasks, {}, cache=cache, harness_sha="same-source")
    assert first["harness_runtime"][0]["bun"] == expected
    second = runner._evaluate(repo, tasks, {}, cache=cache, harness_sha="same-source")
    assert calls == ["t"]
    assert second["cached_tasks"] == ["t"]
    assert first["harness_runtime"] == second["harness_runtime"]
    # A cache entry lacking the verified runtime record is not usable.
    next(iter(cache.values()))["harness_runtime"].pop("bun")
    runner._evaluate(repo, tasks, {}, cache=cache, harness_sha="same-source")
    assert calls == ["t", "t"]
    bun.write_bytes(b"a different runtime build")
    changed = runtime.configure(repo)["identity"]
    third = runner._evaluate(repo, tasks, {}, cache=cache, harness_sha="same-source")
    assert calls == ["t", "t", "t"]
    assert not third["cached_tasks"]
    assert third["harness_runtime"][0]["bun"] == changed != expected


def test_missing_store_cannot_reuse_previous_measurement(tmp_path, monkeypatch):
    from eval.run import runner
    repo = harness(tmp_path)
    fake_runtime(tmp_path, monkeypatch)
    monkeypatch.setattr(runner, "run_one", lambda *a, **k: pytest.fail("missing runtime must not launch"))
    monkeypatch.setattr(runner, "snapshot", lambda root: {})
    result = runner._evaluate(repo, [{"task_id": "t", "prompt": "unused"}], {},
                              harness_sha="h", cache={"h:t:1": {"score": 1, "trace": ""}})
    assert not result["cached_tasks"]
    assert result["invalid"]


def test_legacy_external_runtime_executes_without_reading_or_writing_measurement_cache(tmp_path, monkeypatch):
    from eval.run import runner
    repo = harness(tmp_path)
    external = tmp_path / "installed/engine"
    external.parent.mkdir()
    (repo / "engine").rename(external)
    manifest = json.loads((repo / "harness.json").read_text())
    manifest["runtime_paths"] = [str(external)]
    (repo / "harness.json").write_text(json.dumps(manifest))
    bun, _, _ = fake_runtime(tmp_path, monkeypatch)
    monkeypatch.setenv("HG_BUN_BINARY", str(bun))
    expected = runtime.identity(repo)
    assert expected["cacheable"] is False
    body = external / "app/main.ts"
    original = body.read_text()
    calls = []
    def run(repo, task, *args, runtime_receipt, **kwargs):
        value = body.read_text()
        calls.append(value)
        runtime_receipt["bun"] = runtime.prepare(repo)
        return {"task_id": task["task_id"], "answer": value, "trace": "", "exit_code": 0,
                "stderr": "", "verdict": {"kind": "command", "passed": value == original},
                "harness_runtime": {"source": "platform", "python": None}}
    class UnusableCache(dict):
        def get(self, *args, **kwargs):
            pytest.fail("legacy external runtime read the measurement cache")
        def __setitem__(self, *args, **kwargs):
            pytest.fail("legacy external runtime populated the measurement cache")
    monkeypatch.setattr(runner, "_run_one", run)
    monkeypatch.setattr(runner, "snapshot", lambda root: {})
    cache = UnusableCache({"stale measurement": {"score": 1.0}})
    tasks = [{"task_id": "t", "prompt": "synthetic legacy dependency control"}]
    first = runner._evaluate(repo, tasks, {}, cache=cache, harness_sha="same-source")
    assert first["per_task"] == {"t": 1.0} and not first["cached_tasks"]
    body.write_text("changed external dependency")
    assert runtime.identity(repo) == expected
    second = runner._evaluate(repo, tasks, {}, cache=cache, harness_sha="same-source")
    assert second["per_task"] == {"t": 0.0} and not second["cached_tasks"]
    assert len(calls) == 2


def test_validator_cli_works_without_repository_on_pythonpath(tmp_path):
    import os
    import subprocess
    import sys
    repo = harness(tmp_path)
    tool = Path(__file__).resolve().parents[2] / "tools/validate_harness.py"
    result = subprocess.run([sys.executable, str(tool), str(repo)], cwd=tmp_path,
                            env={"PATH": os.defpath}, capture_output=True, text=True)
    assert result.returncode == 0, result.stderr


def test_mutated_store_is_rejected_before_attachment(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    runtime.prepare(repo)  # Populate the process-local verification cache.
    package = Path(configured["dependency_store"]) / "packages/sample/node_modules/sample/index.js"
    before = package.stat()
    package.write_text("other party")
    os.utime(package, ns=(before.st_atime_ns, before.st_mtime_ns))
    monkeypatch.setattr(runtime, "attach_layout", lambda *a: pytest.fail("must reject before attaching"))
    with pytest.raises(runtime.RuntimeUnavailable, match="identity mismatch"):
        runtime.prepare(repo)


def test_prepare_adds_missing_lock_to_a_writable_store(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    lock = Path(configured["dependency_store"]).with_suffix(".lock")
    lock.unlink()
    calls.clear()
    assert runtime.prepare(repo)["identity"] == configured["identity"]
    assert lock.read_bytes() == b""
    assert not any("install" in argv for argv in calls)


@pytest.mark.parametrize("write_error", [errno.EACCES, errno.EROFS])
def test_read_only_store_requires_its_published_lock(tmp_path, monkeypatch, write_error):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    store = Path(configured["dependency_store"])
    lock = store.with_suffix(".lock")
    lock.unlink()
    calls.clear()
    open_path = Path.open
    writes = []

    def read_only(path, mode="r", *args, **kwargs):
        if path == lock and mode != "rb":
            writes.append(path)
            raise OSError(write_error, os.strerror(write_error), path)
        return open_path(path, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "open", read_only)
    with pytest.raises(runtime.RuntimeUnavailable, match="Missing Bun dependency store lock") as failure:
        runtime.identity(repo)
    assert str(lock) in str(failure.value) and f"alongside {store.name}/" in str(failure.value)
    assert writes == [lock] and not lock.exists()

    lock.touch()
    lock.chmod(0o444)
    writes.clear()
    assert runtime.identity(repo) == configured["identity"]
    assert runtime.prepare(repo)["identity"] == configured["identity"]
    assert not writes and not any("install" in argv for argv in calls)


def test_explicit_configuration_rebuilds_bad_store_after_failed_attempt(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    store = Path(configured["dependency_store"])
    package = store / "packages/sample/node_modules/sample/index.js"
    package.write_text("broken")
    run = runtime._run

    def fail_install(argv, **kwargs):
        if "install" in argv:
            raise runtime.RuntimeUnavailable("offline fixture dependency unavailable")
        return run(argv, **kwargs)

    with monkeypatch.context() as failed:
        failed.setattr(runtime, "_run", fail_install)
        with pytest.raises(runtime.RuntimeUnavailable, match="dependency unavailable"):
            runtime.configure(repo)
    assert package.read_text() == "broken"

    calls.clear()
    rebuilt = runtime.configure(repo)
    assert rebuilt["installed"]
    assert rebuilt["identity"] == configured["identity"]
    assert package.read_text() == "third party"
    assert sum("install" in call for call in calls) == 1


def test_bun_task_holds_store_until_post_run_verification(tmp_path, monkeypatch):
    from eval.run import runner

    repo = harness(tmp_path)
    _, _, calls = fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    store = Path(configured["dependency_store"])
    marker = store / "provenance.json"
    check_current = runner.external_runtime.require_current

    def assert_busy():
        with pytest.raises(runtime.RuntimeUnavailable, match="store is in use"):
            runtime.configure(repo)
        assert not any("install" in call for call in calls)

    def execute(repo, task, *args, bun_lifetime, runtime_receipt, **kwargs):
        runtime_receipt["bun"] = runtime.prepare(repo, lifetime=bun_lifetime)
        assert runtime.configure(repo)["cache_hit"]  # A healthy store can be reused concurrently.
        calls.clear()
        marker.write_text("invalid receipt")
        assert_busy()
        return {"task_id": task["task_id"], "exit_code": 0, "verdict": {"passed": True}}

    def verify(repo, expected):
        assert_busy()
        return check_current(repo, expected)

    monkeypatch.setattr(runner, "_run_one", execute)
    monkeypatch.setattr(runner.external_runtime, "require_current", verify)
    result = runner.run_one(repo, {"task_id": "active", "goal": "offline"})
    assert result["invalid"]["stage"] == "harness runtime identity"
    assert runtime.configure(repo)["identity"] == configured["identity"]


def test_method_releases_bun_store_after_subprocess_timeout(tmp_path, monkeypatch):
    import subprocess
    from harnessgrad.execution import method_runner

    repo = harness(tmp_path)
    fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    store = Path(configured["dependency_store"])

    def run(argv, **kwargs):
        request = json.loads(kwargs["input"])
        assert request["harness_runtime"]["dependency_store"] == str(store)
        (store / "provenance.json").write_text("invalid receipt")
        with pytest.raises(runtime.RuntimeUnavailable, match="store is in use"):
            runtime.configure(repo)
        raise subprocess.TimeoutExpired(argv, 1)

    monkeypatch.setattr(method_runner.subprocess, "run", run)
    outcome = method_runner._call_entrypoint(repo, ["method"], {"base_harness": str(repo)},
                                             timeout_s=1, sandboxed=False)
    assert outcome == {"_error": "entrypoint timed out after 1s"}
    assert runtime.configure(repo)["identity"] == configured["identity"]


@pytest.mark.parametrize("kind", ["file", "directory"])
def test_store_permissions_are_part_of_verified_identity(tmp_path, monkeypatch, kind):
    repo = harness(tmp_path)
    fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    package = Path(configured["dependency_store"]) / "packages/sample/node_modules/sample/index.js"
    target = package if kind == "file" else package.parent
    target.chmod(target.stat().st_mode ^ (0o100 if kind == "file" else 0o020))
    with pytest.raises(runtime.RuntimeUnavailable, match="identity mismatch"):
        runtime.identity(repo)


def test_bun_paths_do_not_select_bun_without_a_runtime_declaration(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    manifest = json.loads((repo / "harness.json").read_text())
    manifest.pop("runtime")
    (repo / "harness.json").write_text(json.dumps(manifest))
    monkeypatch.setattr(runtime, "runtime_settings", lambda: pytest.fail("Bun was selected"))
    assert runtime.admit(repo, {"HG_HARNESS_SOURCE": str(repo / "engine")}) == {}
    assert runtime.prepare(repo) is None and runtime.identity(repo) is None


def test_container_state_receives_verified_bun_runtime(tmp_path, monkeypatch):
    from eval.run import runner
    repo = harness(tmp_path)
    bun, _, _ = fake_runtime(tmp_path, monkeypatch)
    configured = runtime.configure(repo)
    monkeypatch.setenv("HG_HARNESS_BUN", "/ambient/other-bun")
    observed = {}
    def dispatch(repo, task, **kwargs):
        observed.update(kwargs)
        return {"task_id": task["task_id"], "answer": "", "trace": "", "exit_code": 0, "stderr": "", "identity": None}
    monkeypatch.setattr(runner, "_run_one_container_state", dispatch)
    receipt = {}
    runner._run_one(repo, {"task_id": "container-control", "prompt": "unused"},
                    env={"kind": "exec", "image": "fixture", "state": "container"}, runtime_receipt=receipt)
    assert receipt["bun"]["identity"] == configured["identity"]
    assert observed["runtime_env"]["HG_HARNESS_BUN"] == str(bun)
    assert observed["runtime_env"]["HG_HARNESS_SOURCE"] == str(repo / "engine")
