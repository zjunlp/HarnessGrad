"""Hermes candidates support editable and fixed source."""
from importlib import import_module
import json
from pathlib import Path
import subprocess
import tempfile

import pytest

from eval.ckpt.git_state import CHECKPOINT_FILES, commit_state, content_sha, materialize, stage_workspace
from eval.run import candidate
from harnessgrad.core import snapshot
from harnessgrad.execution import candidate_runtime
from harnessgrad.execution.python_runtime import python_harness_runtime
from harnessgrad.execution.python_runtime.python_artifacts import atomic_json, remove_instance
from harnessgrad.experiment.channel import _stage_for_method
from methods.apply import apply
from tools.harness_setup import install_hermes_harness as hermes


def test_hermes_keeps_interim_text_once_before_parallel_tool_results(tmp_path, monkeypatch):
    adapter = import_module("base_harness.hermes-agent.agent")
    monkeypatch.setenv("HG_AGENT_BACKEND", "mock")
    monkeypatch.setenv("HG_AGENT_MODEL", "fixture-model")
    monkeypatch.setenv("HG_AGENT_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_AGENT_API_KEY", "fixture-secret")
    monkeypatch.setattr(adapter.hermes_runtime, "launch", lambda *_: (["fixture"], "0.23.4"))
    events = [
        {"type": "system", "subtype": "init", "model": "fixture-model"},
        {"type": "text", "text": "I'll inspect "},
        {"type": "text", "text": "both files."},
        {"type": "tool_use", "name": "read_file", "tool_call_id": "first", "input": {"path": "one.txt"}},
        {"type": "tool_use", "name": "read_file", "tool_call_id": "second", "input": {"path": "two.txt"}},
        {"type": "tool_result", "name": "read_file", "tool_call_id": "first", "output": "one"},
        {"type": "tool_result", "name": "read_file", "tool_call_id": "second", "output": "two"},
        {"type": "text", "text": "All "},
        {"type": "text", "text": "done."},
        {"type": "result", "exit_code": 0, "text": "All done."},
    ]

    def run(argv, **_):
        ledger = Path(argv[argv.index("--usage-file") + 1])
        ledger.write_text(json.dumps({"api_calls": 2}))
        return subprocess.CompletedProcess(argv, 0, stdout="\n".join(map(json.dumps, events)), stderr="")

    monkeypatch.setattr(adapter.subprocess, "run", run)
    assert adapter.run({"task_id": "t", "goal": "fixture"}, tmp_path) == 0
    assert (tmp_path / "answer.txt").read_text() == "All done."
    trace = (tmp_path / "trace.jsonl").read_text()
    rows = list(map(json.loads, trace.splitlines()))
    assert [row for row in rows if "reply" in row] == [
        {"reply": "I'll inspect both files.", "hermes_interim": True},
        {"reply": "All done.", "stop_reason": "stop"},
    ]
    assert rows[1]["hermes_interim"]
    assert [row["tool_call_id"] for row in rows[2:4]] == ["first", "second"]
    assert rows[-2]["submitted"] is True and rows[-1]["usage"]["calls"] == 2


@pytest.mark.parametrize(("status", "timed_out"), [(503, False), (429, False), (401, True)])
def test_hermes_terminal_provider_error_reports_only_status(tmp_path, monkeypatch, capsys, status, timed_out):
    adapter = import_module("base_harness.hermes-agent.agent")
    monkeypatch.setenv("HG_AGENT_BACKEND", "openai")
    monkeypatch.setenv("HG_AGENT_MODEL", "fixture-model")
    monkeypatch.setenv("HG_AGENT_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_AGENT_API_KEY", "fixture-secret")
    monkeypatch.setattr(adapter.hermes_runtime, "launch", lambda *_: (["fixture"], "0.23.4"))
    events = [
        {"type": "system", "subtype": "init", "model": "fixture-model"},
        {"type": "result", "exit_code": 1, "error": f"HTTP {status}: upstream private body",
         "text": "upstream private body"},
    ]
    output = "\n".join(map(json.dumps, events)) + "\n"

    def run(argv, **_):
        if timed_out:
            raise subprocess.TimeoutExpired(argv, 1, output=(output + "{truncated").encode())
        return subprocess.CompletedProcess(argv, 1, stdout=output, stderr="")

    monkeypatch.setattr(adapter.subprocess, "run", run)

    assert adapter.run({"task_id": "t", "goal": "fixture"}, tmp_path) == 1

    assert capsys.readouterr().err == f"Model provider failure: HTTP {status}\n"
    trace = (tmp_path / "trace.jsonl").read_text()
    assert "upstream private body" not in trace
    assert not (tmp_path / "answer.txt").exists()
    rows = list(map(json.loads, trace.splitlines()))
    assert rows[0]["harness_identity"]["agent_backend"] == "openai"
    assert rows[-2]["http_status"] == status and rows[-1]["usage"]["calls"] is None


@pytest.fixture
def release(tmp_path, monkeypatch):
    monkeypatch.setenv("HG_HARNESS_BINDINGS_ROOT", str(tmp_path / "bindings"))
    monkeypatch.setenv("HG_HARNESS_RUNTIME_ROOT", str(tmp_path / "managed"))
    upstream = tmp_path / "upstream"
    upstream.mkdir()
    git = hermes._git
    git(upstream, "init", "--quiet")
    for name in ("hermes_cli/main.py", "agent/runner.py", "tests/fixtures/test_only.py"):
        file = upstream / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text("VALUE = 'pinned'\n")
    (upstream / "LICENSE").write_text("fixture license\n")
    (upstream / ".gitignore").write_text("install-stamp.json\nexport*\nweb/public/fonts/\n")
    ignored_source = ("agent/export[fixture].py", "web/public/fonts/fixture.woff2")
    for name in ignored_source:
        path = upstream / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("VALUE = 'released'\n")
    (upstream / "uv.lock").write_text(
        '[[package]]\nname = "pillow"\nversion = "14.0.0"\n'
        'source = { registry = "https://pypi.org/simple" }\n'
    )
    git(upstream, "add", ".")
    git(upstream, "--literal-pathspecs", "add", "-f", "--", *ignored_source)
    git(upstream, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "commit", "--quiet", "--no-gpg-sign", "-m", "Pinned release")
    git(upstream, "tag", "v0.23.4")
    git(upstream, "tag", "v0.23.5")
    git(upstream, "tag", "v0.23.6")
    git(upstream, "tag", "v1.0.0")
    git(upstream, "tag", "v1.0.1")
    git(upstream, "tag", "v1.0.2")
    git(upstream, "tag", "v1.0.4")
    git(upstream, "tag", "v1.0.6")
    pin = git(upstream, "rev-parse", "HEAD").decode().strip()

    monkeypatch.setattr(hermes, "UPSTREAM", str(upstream))
    monkeypatch.setitem(hermes.RELEASES, "0.23.4", pin)
    monkeypatch.setitem(hermes.RELEASES, "0.23.6", pin)
    monkeypatch.setitem(hermes.RELEASES, "1.0.0", pin)
    monkeypatch.setitem(hermes.RELEASES, "1.0.1", pin)
    monkeypatch.setitem(hermes.RELEASES, "1.0.2", pin)
    monkeypatch.setitem(hermes.RELEASES, "1.0.4", pin)
    monkeypatch.setitem(hermes.RELEASES, "1.0.6", pin)
    managed = tmp_path / "artifact.json"
    atomic_json(managed, {"base_python": {"version": hermes.hermes_runtime.PYTHON}})
    artifact = {"python": "/usr/bin/python3", "runtime_paths": ["/usr/bin/python3"], "manifest_path": str(managed)}
    monkeypatch.setattr(hermes, "_prepare_python", lambda _: artifact)
    monkeypatch.setattr(python_harness_runtime, "prepare", lambda harness, *, build:
                        {"identity": {"artifact": artifact}} if not build else pytest.fail("unexpected build"))
    monkeypatch.setattr(python_harness_runtime, "admit_external_artifact", lambda *args: artifact)
    monkeypatch.setattr(hermes, "_probe", lambda candidate, artifact:
                        hermes.hermes_runtime.launch(candidate, artifact["python"]))
    with tempfile.TemporaryDirectory(prefix="hg-hermes-install-", dir="/var/tmp") as work:
        root = Path(work) / "install"
        yield root, artifact
        for fixed in root.glob("hermes-agent/*/x86_64/fixed"):
            remove_instance(fixed)


def test_fixed_install_rejects_hidden_tmp_before_creating_root(monkeypatch):
    def unexpected(*args):
        pytest.fail("unusable installation root reached source acquisition")

    monkeypatch.setattr(hermes, "_repository", unexpected)
    with tempfile.TemporaryDirectory(prefix="hg-hidden-hermes-", dir="/tmp") as work:
        root = Path(work) / "install"
        with pytest.raises(ValueError, match="outside /tmp"):
            hermes.install("v0.23.4", root, mode="fixed")
        assert not root.exists()


def test_fixed_binding_rejects_preexisting_source_under_hidden_tmp(tmp_path):
    with tempfile.TemporaryDirectory(prefix="hg-hidden-hermes-", dir="/tmp") as work:
        source = Path(work) / "hermes-agent/0.23.4/x86_64/fixed/fixture/source"
        source.mkdir(parents=True)
        artifact = {"python": "/usr/bin/python3", "runtime_paths": ["/usr/bin/python3"]}
        paths = [str(source), *artifact["runtime_paths"]]
        (tmp_path / "harness.json").write_text(json.dumps({
            "runtime_paths": paths, "_hermes_runtime": {"schema": 2, "version": "0.23.4",
                                                        "runtime_paths": paths, "artifact": artifact},
        }))
        with pytest.raises(ValueError, match="outside /tmp"):
            hermes.hermes_runtime.resolve(tmp_path, {})


def test_pinned_export_is_candidate_source_and_reuses_the_bare_cache(tmp_path, release):
    root, _ = release
    seed = hermes.install("v0.23.4", root, mode="editable")
    assert hermes.install("0.23.4", root, mode="editable") == seed
    repository = root / "hermes-agent/0.23.4/source.git"
    assert hermes._git(repository, "worktree", "list", "--porcelain").decode().splitlines() == [
        f"worktree {repository}", "bare", ""]
    assert not (repository.parent / "worktree").exists()
    assert not (seed / "hermes/tests").exists()
    assert (seed / "hermes/LICENSE").read_text() == "fixture license\n"
    manifest = json.loads((seed / "harness.json").read_text())
    assert manifest["runtime"]["kind"] == "python" and manifest["runtime_paths"] == []
    assert "_hermes_runtime" not in manifest
    checkpoint_files = manifest[CHECKPOINT_FILES]
    assert {"hermes/agent/export[fixture].py", "hermes/web/public/fonts/fixture.woff2",
            "hermes/install-stamp.json"} <= set(checkpoint_files)
    assert "hermes/tests/fixtures/test_only.py" not in checkpoint_files

    h0, restored, h1 = tmp_path / "h0", tmp_path / "restored", tmp_path / "h1"
    stage_workspace(seed, h0)
    sha = commit_state(h0, "round 0")
    materialize(h0, sha, restored)
    assert python_harness_runtime.source_fingerprint(h0) == python_harness_runtime.source_fingerprint(restored)
    assert hermes.hermes_runtime.launch(restored, "/usr/bin/python3")[1] == "0.23.4"
    # An ignored file created by a task or operator is outside the import list.
    (h0 / "hermes/export-local.log").write_text("scratch\n")
    assert commit_state(h0, "unchanged") == sha
    materialize(h0, sha, restored)
    assert not (restored / "hermes/export-local.log").exists()
    name = "hermes/agent/export[fixture].py"
    changed, problems = apply(restored, h1, [{"path": name, "find": "'released'", "replace": "'candidate'"}])
    assert changed == [name] and not problems
    assert (restored / name).read_text() == "VALUE = 'released'\n"
    assert (h1 / name).read_text() == "VALUE = 'candidate'\n"
    before = python_harness_runtime.descriptor(restored)
    after = python_harness_runtime.descriptor(h1)
    assert before["declaration_sha256"] == after["declaration_sha256"]
    assert python_harness_runtime.source_fingerprint(restored) != python_harness_runtime.source_fingerprint(h1)
    workspace = tmp_path / "h1-workspace"
    stage_workspace(h1, workspace)
    materialize(workspace, content_sha(workspace), tmp_path / "h1-restored")
    assert (tmp_path / "h1-restored" / name).read_text() == "VALUE = 'candidate'\n"


def test_legacy_hermes_history_recovers_only_from_its_complete_snapshot(tmp_path, release):
    root, _ = release
    seed = hermes.install("0.23.4", root, mode="editable")
    legacy, workspace = tmp_path / "legacy", tmp_path / "workspace"
    stage_workspace(seed, legacy)
    manifest = json.loads((legacy / "harness.json").read_text())
    manifest.pop(CHECKPOINT_FILES)
    manifest.pop("external_adapter")
    atomic_json(legacy / "harness.json", manifest)
    stage_workspace(legacy, workspace)
    sha = content_sha(workspace)
    with pytest.raises(ValueError, match="missing its installed version stamp"):
        materialize(workspace, sha, tmp_path / "incomplete")

    point = {"round": 0, "identity": {"harness_sha": sha}}
    run = tmp_path / "run"
    _stage_for_method(workspace, point, {}, history=[point], run_dir=run)
    paths = workspace / "_harnessgrad/states"
    assert "round-0" in json.loads((paths / "index.json").read_text())["missing"]
    assert not (paths / "round-0").exists()

    snapshot.write(run, 0, legacy, run_id=run.name, harness_sha=sha)
    _stage_for_method(workspace, point, {}, history=[point], run_dir=run)
    assert json.loads((paths / "index.json").read_text())["kept"] == ["round-0"]
    assert hermes.hermes_runtime.launch(paths / "round-0", "/usr/bin/python3")[1] == "0.23.4"
    assert (paths / "round-0/hermes/agent/export[fixture].py").is_file()
    assert content_sha(workspace) == sha


def test_fixed_export_keeps_source_and_binding_outside_candidate_edits(tmp_path, release):
    root, artifact = release
    seed = hermes.install("v0.23.4", root, mode="fixed")
    assert hermes.install("0.23.4", root, mode="fixed") == seed
    editable = hermes.install("0.23.4", root, mode="editable")
    manifest = json.loads((seed / "harness.json").read_text())
    record = hermes.hermes_runtime.resolve(seed, {})
    source = Path(record["runtime_paths"][0])
    name = "agent/runner.py"
    assert record["artifact"] == artifact
    assert record["argv"][-1] == str(source)
    assert (source / name).read_bytes() == (editable / "hermes" / name).read_bytes()
    assert not (source / name).stat().st_mode & 0o222
    assert not (seed / "hermes").exists()
    assert CHECKPOINT_FILES not in manifest
    assert not (root / "hermes-agent/0.23.4/worktree").exists()
    with pytest.raises(ValueError, match="Fixed Hermes requires sandboxed"):
        candidate_runtime.prepare(seed, sandbox=False)
    with pytest.raises(ValueError, match="Fixed Hermes requires sandboxed"):
        candidate_runtime.admit(seed, sandbox=False)

    improved = tmp_path / "improved"
    edits = [{"path": "agent.py", "find": "Hermes produced no final answer",
              "replace": "Candidate produced no final answer"}]
    changed, problems = apply(seed, improved, edits)
    assert changed == ["agent.py"] and not problems
    assert not candidate.validate(improved, base_manifest=manifest)
    assert hermes.hermes_runtime.resolve(improved, {}) == record
    assert not (improved / "hermes").exists()

    replacement = {**manifest, "_hermes_runtime": {**record, "version": "0.0.0"}}
    atomic_json(improved / "harness.json", replacement)
    assert "The candidate changes the fixed Hermes runtime binding" in candidate.validate(
        improved, base_manifest=manifest)
    with pytest.raises(ValueError):
        hermes.hermes_runtime.resolve(improved, {})


def test_native_override_names_must_come_from_exact_pins():
    lock = b"pillow==13.0.0\n"
    runtime = {"kind": "python", "python": "3.14", "requirements": "requirements.lock"}
    binding = python_harness_runtime.declaration_identity({"runtime": runtime}, lock)
    overridden = {**runtime, "overrides": ["pillow"]}
    assert python_harness_runtime.declaration_identity({"runtime": overridden}, lock) != binding
    for value in (["absent"], ["pillow", "pillow"], ["pillow==13.0.0"], "pillow"):
        with pytest.raises(ValueError, match="overrides"):
            python_harness_runtime.declaration_identity({"runtime": {**runtime, "overrides": value}}, lock)


def test_verified_hermes_selects_the_release_lock_in_both_modes(release, monkeypatch):
    root, artifact = release
    prepared_locks = []

    def prepare(harness):
        manifest = json.loads((harness / "harness.json").read_text())
        prepared_locks.append(((harness / "requirements.lock").read_bytes(), manifest["runtime"]["overrides"]))
        return artifact

    monkeypatch.setattr(hermes, "_prepare_python", prepare)
    for version, requirements, overrides in (
        ("0.23.4", "requirements.lock", ["pillow"]),
        ("0.23.6", "requirements-0.23.6.lock", ["pillow"]),
        ("1.0.0", "requirements-1.0.0.lock", ["cryptography", "pillow"]),
        ("1.0.1", "requirements-1.0.0.lock", ["cryptography", "pillow"]),
        ("1.0.2", "requirements-1.0.0.lock", ["cryptography", "pillow"]),
        ("1.0.4", "requirements-1.0.0.lock", ["cryptography", "pillow"]),
        ("1.0.6", "requirements-1.0.0.lock", ["cryptography", "pillow"]),
    ):
        expected = (hermes.TEMPLATE / requirements).read_bytes()
        editable = hermes.install(version, root, mode="editable")
        assert prepared_locks[-1] == (expected, overrides)
        assert (editable / "requirements.lock").read_bytes() == expected
        assert not list(editable.glob("requirements-*.lock"))
        fixed = hermes.install(version, root, mode="fixed")
        assert prepared_locks[-1] == (expected, overrides)
        source = Path(hermes.hermes_runtime.resolve(fixed, {})["runtime_paths"][0])
        assert (source / "requirements.lock").read_bytes() == expected
        assert json.loads((source / "harness.json").read_text())["runtime"]["overrides"] == overrides


def test_legacy_0234_can_still_use_the_original_template_lock(release, monkeypatch):
    root, artifact = release
    source = hermes.install("0.23.4", root, runtime_only=True)
    native = source.parents[2]
    source.chmod(0o755)
    (source / "harness.json").unlink()
    (source / "requirements.lock").unlink()
    hermes.freeze(source)
    moved = source.parent.with_name(hermes.hermes_runtime.inventory(source, read_only=True))
    source.parent.rename(moved)
    record = hermes.hermes_runtime.fixed_installation(moved / "source", artifact, "0.23.4")
    receipt = hermes._runtime_receipt(native, record)
    atomic_json(native / "runtime.json", receipt)
    seen = []
    monkeypatch.setattr(python_harness_runtime, "admit_external_artifact", lambda *args: seen.append(args))
    assert hermes.read_runtime(root, "0.23.4") == receipt
    assert seen == [(moved / "source", hermes.TEMPLATE, artifact)]


def test_unverified_hermes_uses_its_own_locked_dependencies(release, monkeypatch, capsys):
    root, artifact = release
    monkeypatch.setattr(hermes, "_provision_python", lambda: Path("/usr/bin/uv"))
    monkeypatch.setattr(hermes, "_export_requirements", lambda source, uv: "pillow==14.0.0 ; sys_platform == 'linux'\n")
    monkeypatch.setattr(python_harness_runtime, "select_locked_requirements",
                        lambda *args, **kwargs: {"pillow": "14.0.0"})
    editable = hermes.install("v0.23.5", root, mode="editable")
    fixed = hermes.install("0.23.5", root, mode="fixed")
    stamp = json.loads((editable / "hermes/install-stamp.json").read_text())
    record = hermes.hermes_runtime.resolve(fixed, {})
    assert stamp["verified"] is record["verified"] is False
    receipt = json.loads((root / "hermes-agent/0.23.5/x86_64/runtime.json").read_bytes())
    assert receipt["schema"] == 1 and receipt["verified"] is False
    assert receipt[hermes.hermes_runtime.RECORD] == record
    assert stamp["commit"] == record["release_commit"]
    assert record["artifact"] == artifact
    expected = python_harness_runtime.descriptor(editable)
    placed = python_harness_runtime.descriptor(Path(record["runtime_paths"][0]))
    assert expected["declaration_sha256"] == placed["declaration_sha256"]
    assert expected["pins"] == {"pillow": "14.0.0"}
    assert capsys.readouterr().err.count("Warning: Hermes Agent 0.23.5 is unverified.") == 2
