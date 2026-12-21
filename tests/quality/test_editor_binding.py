"""Offline evidence that the executor, not just the patch target, follows the parent."""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

from harnessgrad.entrypoints.run_parser import parse_run_args
from harnessgrad.execution import parent_editor
from harnessgrad.orchestration import readiness

ROOT = Path(__file__).resolve().parents[2]
DEFAULTS = {
    "dataset": "demo",
    "sampling": "all",
    "rounds": 5,
    "trials": 1,
    "jobs": 1,
    "side": "train",
}
# A child records the marker read from the executing code, not from candidate/.
# Siblings intentionally differ, so using the latest actor for all siblings fails.
ACTOR = """
import json
from pathlib import Path
import sys

task = json.loads(Path(sys.argv[sys.argv.index('--task') + 1]).read_text())
work = Path(sys.argv[sys.argv.index('--workdir') + 1])
if (work / 'candidate').is_dir():
    marker = Path(__file__).with_name('marker.txt')
    assert (work / 'feedback/round.json').is_file()
    assert 'verifier' not in (work / 'feedback/tasks/t01.json').read_text()
    assert not (work / 'candidate/_harnessgrad').exists()
    (work / 'candidate/marker.txt').write_text(marker.read_text() + '/' + task['task_id'])
(work / 'answer.txt').write_text('offline')
usage = dict(input_tokens=30, output_tokens=6, cached_input_tokens=10, calls=2)
(work / 'trace.jsonl').write_text(json.dumps(dict(usage=usage)) + '\\n')
"""


def _agent(path):
    path.mkdir()
    (path / "agent.py").write_text(ACTOR)
    (path / "marker.txt").write_text("initial")
    (path / "harness.json").write_text(
        json.dumps(
            {
                "name": "test-parent",
                "version": "1",
                "entrypoint": "agent.py",
                "backend": "cli",
                "path": ".",
                "install": None,
                "env_kinds": ["files"],
            }
        )
    )
    return path


def _method(method):
    name, *args = method.split()
    return " ".join([sys.executable, str(ROOT / "methods" / name / "run.py"), *args])


def _run(root, method, *args, extra_env=None):
    env = {
        "HOME": str(root),
        "PATH": os.environ["PATH"],
        "LANG": "C.UTF-8",
        "HG_REVIEWED_ENVIRONMENT_ONLY": "1",
        "HG_AGENT_BACKEND": "mock",
        "HG_DGM_CHILDREN": "3",
        "HG_HYPERAGENTS_CHILDREN": "3",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    env.update(extra_env or {})
    return subprocess.run(
        [
            sys.executable,
            "driver.py",
            "--dataset",
            "demo",
            "--tasks",
            "t01",
            "--sampling",
            "all",
            "--harness-path",
            str(root / "actor"),
            "--run-id",
            "binding",
            "--jobs",
            "1",
            "--no-summary",
            "--fail-on-incomplete",
            "--method-entrypoint",
            _method(method),
            "--runs-root",
            str(root / "runs"),
            "--work-root",
            str(root / "work"),
            "--gpu-budget-dir",
            str(root / "slots"),
            *args,
        ],
        cwd=ROOT,
        env=env,
        text=True,
        capture_output=True,
        timeout=120,
        check=False,
    )


def test_config_default_and_explicit_self(tmp_path):
    config = tmp_path / "self.json"
    config.write_text(json.dumps({"method": "dgm", "editor_binding": "self"}))
    assert parse_run_args([], DEFAULTS)[1].editor_binding == "fixed"
    args = parse_run_args(["--config", str(config)], DEFAULTS)[1]
    assert args.editor_binding == "self" and not readiness.needs_cli_editor(args)
    assert (
        parse_run_args(
            ["--config", str(config), "--editor-binding", "fixed"], DEFAULTS
        )[1].editor_binding
        == "fixed"
    )


@pytest.mark.parametrize(
    "method,flags",
    [
        ("harnessx", []),
        ("dgm", ["--no-sandbox"]),
        ("dgm", ["--improver", "codex"]),
        ("dgm", ["--improver-model", "override"]),
        ("dgm", ["--side", "eval"]),
        ("dgm", ["--rounds", "0"]),
        ("lightrsi --base harnessx", []),
    ],
)
def test_incompatible_modes_refuse_before_h0(tmp_path, method, flags):
    _agent(tmp_path / "actor")
    proc = _run(tmp_path, method, "--editor-binding", "self", "--rounds", "5", *flags)
    assert proc.returncode == 2 and "--editor-binding self" in proc.stderr, proc.stderr
    assert not list(tmp_path.glob("runs/*/curve.jsonl"))


@pytest.mark.skipif(not shutil.which("bwrap"), reason="Linux actor sandbox required")
@pytest.mark.parametrize("method", ["dgm", "hyperagents", "lightrsi --base dgm"])
def test_real_parent_actors_in_separate_sandboxes(tmp_path, method):
    actor = _agent(tmp_path / "actor")
    proc = _run(tmp_path, method, "--editor-binding", "self", "--rounds", "5")
    assert proc.returncode == 0, (proc.stdout[-1200:], proc.stderr[-700:])
    run = tmp_path / "runs/binding"
    data = json.loads((run / "run_meta.json").read_bytes())
    assert data["config"]["run"]["editor_binding"] == "self"
    assert data["improver"]["kind"] == "self"
    assert data["improver"]["selection_method"] == method.split()[-1]
    rows = [json.loads(l) for l in (run / "curve.jsonl").read_text().splitlines()]
    assert len(rows) == 6
    assert (actor / "marker.txt").read_text() == "initial"
    markers = ["initial"]
    key = "hyper_parent" if method == "hyperagents" else "dgm_parent"
    for n, row in enumerate(rows[1:], 1):
        report = row["method_reported"]
        parent = report[key]
        call = report["editor_execution"]
        assert row["identity"]["editor_binding"] == call["binding"] == "self"
        assert (
            call["editor_sha"]
            == call["patch_base_sha"]
            == rows[parent]["identity"]["harness_sha"]
        )
        assert call["parent_round"] == parent
        assert call["status"] == "edited"
        receipt = (
            run / "editor_calls" / call["invocation_id"] / f"call-{call['call']}.json"
        )
        assert json.loads(receipt.read_bytes()) == call
        marker = (run / f"state_after_round{n}/marker.txt").read_text()
        assert marker == markers[parent] + f"/edit-r{parent}-child-{call['call']}"
        markers.append(marker)
    assert len(set(markers[1:4])) == 3
    assert any(0 < row["method_reported"][key] < row["round"] - 1 for row in rows[4:])
    attempts = json.loads((run / "method_attempts.json").read_text())["attempts"]
    assert [a["observed_total_tokens"] for a in attempts] == [108, 72]
    if method == "dgm":
        before = (run / "curve.jsonl").read_bytes()
        refused = _run(
            tmp_path, method, "--editor-binding", "fixed", "--resume", "--rounds", "6"
        )
        assert refused.returncode == 2 and "editor binding changed" in refused.stderr
        assert (run / "curve.jsonl").read_bytes() == before
        resumed = _run(
            tmp_path, method, "--editor-binding", "self", "--resume", "--rounds", "6"
        )
        assert resumed.returncode == 0, resumed.stderr
        after = (run / "curve.jsonl").read_bytes()
        assert after.startswith(before) and len(after.splitlines()) == 7


def test_capture_rejects_link_or_protected_manifest(tmp_path):
    source = _agent(tmp_path / "parent")
    candidate = tmp_path / "candidate"
    shutil.copytree(source, candidate)
    assert parent_editor._changes(source, candidate) == []
    (candidate / "outside").symlink_to(source / "agent.py")
    with pytest.raises(ValueError):
        parent_editor._changes(source, candidate)
    (candidate / "outside").unlink()
    (candidate / "harness.json").write_text("{}")
    with pytest.raises(ValueError, match="manifest"):
        parent_editor._changes(source, candidate)


@pytest.mark.skipif(not shutil.which("bwrap"), reason="Linux actor sandbox required")
def test_sica_best_actor_edits_newest_qualifying_base(tmp_path):
    _agent(tmp_path / "actor")
    # Two tasks give a finite CI. With identical means SICA picks the
    # earliest best actor and the newest qualifying copy to edit.
    proc = _run(
        tmp_path,
        "sica_ci",
        "--editor-binding",
        "self",
        "--tasks",
        "t01,t02",
        "--rounds",
        "2",
    )
    assert proc.returncode == 0, (proc.stdout[-1000:], proc.stderr[-500:])
    root = tmp_path / "runs/binding"
    rows = [
        json.loads(line) for line in (root / "curve.jsonl").read_bytes().splitlines()
    ]
    assert len(rows) == 3
    call = rows[2]["method_reported"]["editor_execution"]
    assert call["editor_round"] == 0 and call["parent_round"] == 1
    assert call["editor_sha"] == rows[0]["identity"]["harness_sha"]
    assert call["patch_base_sha"] == rows[1]["identity"]["harness_sha"]
    assert (
        root / "state_after_round2/marker.txt"
    ).read_text() == "initial/edit-r1-child-1"


def test_fixed_uses_one_external_editor_even_when_names_match(tmp_path):
    _agent(tmp_path / "actor")
    tool = tmp_path / "editor"
    tool.write_text("""#!/bin/sh
if [ "$1" = '--version' ]; then echo 'test-parent 1'; exit 0; fi
echo external >> marker.txt
""")
    tool.chmod(0o700)
    config = tmp_path / "registry.json"
    config.write_text(
        json.dumps(
            {
                "default": "test-parent",
                "improvers": {
                    "test-parent": {
                        "kind": "cli",
                        "name": "test-parent",
                        "argv_style": "dsh",
                        "launcher": str(tool),
                        "model": "fixture",
                        "provider": "fixture",
                        "profile": "headless",
                    }
                },
            }
        )
    )
    # No explicit binding exercises compatibility with the old CLI.
    proc = _run(
        tmp_path,
        "dgm",
        "--improver",
        "test-parent",
        "--rounds",
        "2",
        "--no-sandbox",
        extra_env={"HG_IMPROVER_CONFIG": str(config)},
    )
    assert proc.returncode == 0, (proc.stdout[-800:], proc.stderr[-400:])
    root = tmp_path / "runs/binding"
    rows = [
        json.loads(line) for line in (root / "curve.jsonl").read_bytes().splitlines()
    ]
    assert len(rows) == 3
    for row in rows[1:]:
        assert row["identity"]["improver"]["name"] == row["identity"]["harness_name"]
        assert row["identity"]["editor_binding"] == "fixed"
        assert "editor_execution" not in row["method_reported"]
    assert (root / "state_after_round1/marker.txt").read_text() == "initialexternal\n"
    assert not (root / "editor_calls").exists()


def test_parent_hash_mismatch_fails_before_dispatch(tmp_path):
    root = tmp_path / "_harnessgrad/states"
    root.mkdir(parents=True)
    _agent(root / "round-0")
    (root / "index.json").write_text(
        json.dumps({"kept": ["round-0"], "round-0": {"sha": "a" * 40}})
    )
    history = root.parent / "history"
    history.mkdir()
    (history / "round-0.json").write_text(
        json.dumps(
            {
                "round": 0,
                "side": "train",
                "score_kind": "training",
                "identity": {"harness_sha": "a" * 40},
            }
        )
    )
    executor = parent_editor.ParentEditor(
        tmp_path,
        run_one=lambda *a, **kw: pytest.fail("must never dispatch"),
        selection_method="dgm",
        receipts=tmp_path / "records",
        timeout=10,
        limit=2,
        seed=22,
        model="fixture",
    )
    with pytest.raises(ValueError, match="differs"):
        executor.edit(0, "a" * 40, "edit", 0, "a" * 40)
    with pytest.raises(ValueError, match="not in the staged archive"):
        executor.edit(1, "a" * 40, "edit", 1, "a" * 40)
    with pytest.raises(ValueError, match="must execute"):
        executor.edit(0, "a" * 40, "edit", 1, "a" * 40)
    assert not executor.records


@pytest.mark.parametrize("mode", ["nonzero", "exception", "unchanged"])
def test_failed_actor_cannot_publish_partial_edits_or_fallback(tmp_path, mode):
    from eval.ckpt import git_state

    base = tmp_path / "base"
    channel = base / "_harnessgrad"
    states = channel / "states"
    states.mkdir(parents=True)
    (channel / "history").mkdir()
    git_state.stage_workspace(_agent(tmp_path / "original"), tmp_path / "work")
    sha = git_state.content_sha(tmp_path / "work")
    git_state.materialize(tmp_path / "work", sha, states / "round-0")
    (states / "index.json").write_text(
        json.dumps({"kept": ["round-0"], "round-0": {"sha": sha}})
    )
    point = {
        "side": "train",
        "score_kind": "training",
        "round": 0,
        "identity": {"harness_sha": sha},
    }
    for target in (channel / "round.json", channel / "history/round-0.json"):
        target.write_text(json.dumps(point))
    (channel / "tasks").mkdir()
    (channel / "tasks/t01.json").write_text(
        json.dumps(
            {
                "task_id": "t01",
                "goal": "visible",
                "verifier": {"expected": "private"},
                "invalid": {"stage": "tool relay", "detail": "private"},
            }
        )
    )
    observed = []

    def run_one(actor, task, **kw):
        observed.append(git_state.content_sha(actor))
        assert kw["sandbox"] and kw["env"]["network"] == "none"
        public = next(
            f for f in kw["setup"]["files"] if f["path"] == "feedback/tasks/t01.json"
        )
        assert json.loads(public["content"]) == {
            "task_id": "t01",
            "goal": "visible",
            "invalid_stage": "tool relay",
        }
        if mode == "exception":
            raise RuntimeError("private")
        return (
            {"exit_code": 1, "edits": [{"path": "bad"}]}
            if mode == "nonzero"
            else {"exit_code": 0, "edits": []}
        )

    server = parent_editor.ParentEditor(
        base,
        run_one=run_one,
        timeout=30,
        limit=1,
        seed=73,
        model="mock",
        selection_method="dgm",
        receipts=tmp_path / "records",
    )
    reply = server.edit(0, sha, "test", 0, sha)
    assert observed == [sha]
    assert "private" not in json.dumps(reply)
    assert reply["execution"]["usage"] == {}
    if mode == "unchanged":
        assert reply["files"] == [] and reply["execution"]["status"] == "unchanged"
    else:
        assert "error" in reply and "files" not in reply
        assert reply["execution"]["status"] == "failed"
    with pytest.raises(ValueError, match="exhausted"):
        server.edit(0, sha, "test", 0, sha)


def test_self_search_environment_is_allowlisted(monkeypatch, tmp_path):
    from harnessgrad.execution.method_runner import _method_env

    for name in (
        "HG_AGENT_API_KEY",
        "HG_JUDGE_API_KEY",
        "HG_ENV_API_KEY",
        "HG_METHOD_API_KEY",
        "GITHUB_TOKEN",
        "CUSTOM_PROVIDER_TOKEN",
    ):
        monkeypatch.setenv(name, "fixture-secret")
    monkeypatch.setenv("HG_DGM_CHILDREN", "2")
    env = _method_env(tmp_path, {"kind": "self", "model": "test-model"})
    assert "fixture-secret" not in env.values()
    assert env["HG_DGM_CHILDREN"] == "2"
    assert env["HG_IMPROVER_MODEL"] == "test-model"


@pytest.mark.parametrize("where", ["path", "content"])
def test_no_credential_in_returned_file_edits(tmp_path, where):
    from eval.run.artifacts import check_edit_credentials
    from eval.run.task_output import protect_agent_output

    key = "local-fixture-secret"
    env = {"HG_AGENT_API_KEY": key}
    assert protect_agent_output("codex", env, editing=True) == key
    parent = _agent(tmp_path / "parent")
    candidate = tmp_path / "candidate"
    shutil.copytree(parent, candidate)
    (candidate / "safe.txt").write_text("ordinary source")
    check_edit_credentials(parent_editor._changes(parent, candidate), key)
    if where == "path":
        (candidate / key).write_text("ordinary source")
    else:
        (candidate / "data.bin").write_bytes(b"\xff" + key.encode() + b"\x00")
    with pytest.raises(ValueError, match="credential") as exc:
        check_edit_credentials(parent_editor._changes(parent, candidate), key)
    assert key not in str(exc.value)


def test_driver_binds_self_edit_claims_to_distinct_calls():
    record = {
        "call": 1,
        "selection_method": "dgm",
        "status": "edited",
        "parent_round": 1,
        "editor_round": 1,
        "editor_sha": "src",
    }
    step = {"method_reported": {"editor_execution": record.copy(), "dgm_parent": 1}}
    kwargs = {"changed": True, "records": [record], "method": "dgm"}
    parent_editor.verify_submission([step], **kwargs)
    parent_editor.verify_submission([{"decision": "no_change"}], **kwargs)
    for invalid in (
        [step, step],
        [{}],
        [
            {
                "method_reported": {
                    "editor_execution": {**record, "editor_sha": "different"},
                    "dgm_parent": 1,
                }
            }
        ],
        [{"method_reported": {"editor_execution": record, "dgm_parent": 2}}],
    ):
        with pytest.raises(ValueError):
            parent_editor.verify_submission(invalid, **kwargs)
