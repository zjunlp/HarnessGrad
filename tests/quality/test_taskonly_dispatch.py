"""Offline packet acceptance at the Jupyter HTTP boundary, with the native trial scorer."""
import base64
import io
import json
from pathlib import Path
from types import SimpleNamespace
import urllib.error
import urllib.request

import pytest

from loop_runtime_fixtures import prepared_loop_runtime

from eval.ckpt import git_state
from eval.run import runner
from harnessgrad.orchestration.selected_dataset import DatasetPartition, SelectionOptions, select_run_tasks
from harnessgrad.provenance import verification_context
from methods.taskonly import task_daemon, task_dispatch_v2 as dispatch, wire

IDS = ["assigned", "unused", "validation", "test"]
SPLIT = {"train": IDS[:2], "eval": IDS[2:]}
GOLD = {tid: f"synthetic-gold-{tid}" for tid in IDS}
TASKS = [{"task_id": tid, "goal": f"public-{tid}"} for tid in IDS]
VERIFIERS = {tid: {"kind": "answer", "expected": GOLD[tid]} for tid in IDS}


def selection(side="train", tid="assigned"):
    partition = DatasetPartition(TASKS, GOLD.copy(), SPLIT.copy(), None, None, None, None)
    options = SelectionOptions("fixture", None, side, tid, "all", None, None, True, False)
    chosen = select_run_tasks(options, partition, None)
    setups = {tid: {"runtime_prompt": "prompt-" + tid} for tid in IDS}
    envs = {tid: {"kind": "files", "network": "none"} for tid in IDS}
    return SimpleNamespace(scoring_identity=None, measurement_components=None, partition=partition, selection=chosen, setups=setups, verifiers=VERIFIERS,
        envs=envs, verification_context=verification_context.capture(
            chosen.tasks, GOLD, setups, VERIFIERS, envs, sandbox=True))


@pytest.fixture
def candidate(tmp_path):
    repo = tmp_path / "work" / "run" / "workspace"
    repo.mkdir(parents=True)
    (repo / "harness.json").write_text(json.dumps({"name": "fixture", "version": "1",
        "entrypoint": "agent.py", "env_kinds": ["files"], "backend": "cli"}))
    (repo / "agent.py").write_text(
        "import argparse, json\nfrom pathlib import Path\np=argparse.ArgumentParser()\n"
        "p.add_argument('--task'); p.add_argument('--workdir'); a=p.parse_args()\n"
        "t=json.loads(Path(a.task).read_text())\n"
        "(Path(a.workdir)/'answer.txt').write_text('synthetic-gold-'+t['task_id'])\n")
    git_state.init_repo(repo)
    return repo


class OfflineHTTP:
    def __init__(self, root):
        self.queue = root / "worker"
        (self.queue / "outbox").mkdir(parents=True)
        self.packets = []
        self.edit_reply = None

    def open(self, req, timeout):
        if req.full_url.endswith("?content=0"):
            assert req.get_header("Authorization") is None
            raise urllib.error.HTTPError(req.full_url, 403, "authentication required", {}, None)
        assert req.get_header("Authorization") == "token fixture-token"
        name = req.full_url.split("?")[0].rsplit("/", 1)[1]
        response = io.BytesIO()
        response.headers = {"Set-Cookie": "_xsrf=fixture;"}
        response.status = 200
        if req.get_method() == "PUT":
            raw = base64.b64decode(json.loads(req.data)["content"], validate=True)
            job = name.split(".")[0]
            packet = wire.decode(raw, wire.key(), "trial", job)
            self.packets.append(packet)
            claimed = self.queue / (job + ".running")
            claimed.write_bytes(raw)
            task_daemon.process(claimed, self.queue, wire.key())
        elif name != "kernels":
            job = name.split(".")[0]
            raw = (self.queue / "outbox" / name).read_bytes()
            if self.edit_reply:
                receipt = wire.decode(raw, wire.key(), "result", job)
                self.edit_reply(receipt)
                raw = wire.encode(receipt, wire.key(), "result", job)
            response.write(json.dumps({"content": base64.b64encode(raw).decode()}).encode())
            response.seek(0)
        return response


@pytest.fixture
def http(tmp_path, monkeypatch):
    key = tmp_path / "secret"
    key.write_bytes(b"t" * 32)
    monkeypatch.setenv("HG_TASK_WORKER_TOKEN_FILE", str(key))
    token = tmp_path / "jupyter-token"
    token.write_text("fixture-token")
    monkeypatch.setenv("HG_TASK_JUPYTER_TOKEN_FILE", str(token))
    monkeypatch.setenv("HG_TASK_WORKERS", "https://worker.invalid")
    monkeypatch.setenv("HG_AGENT_BACKEND", "mock")
    monkeypatch.delenv("HARNESSGRAD_WORK_ROOT", raising=False)
    dispatch._check_private_queue.cache_clear()
    transport = OfflineHTTP(tmp_path)
    monkeypatch.setattr(urllib.request, "urlopen", transport.open)
    return transport


def measure(repo, plan, run, *, side="train", cache=None):
    evaluate = dispatch.bind_train(side, plan, repo, runner.evaluate, dataset="demo") or runner.evaluate
    return evaluate(repo, plan.selection.tasks, GOLD, cache, harness_sha=git_state.content_sha(repo),
        setups=plan.setups, verifiers=plan.verifiers, envs=plan.envs, verification_context=plan.verification_context,
        progress_dir=run, recordings_root=run / "recordings", run_id="synthetic")


def test_assigned_training_packet_and_real_score(candidate, http, tmp_path):
    plan = selection()
    for tid in IDS[1:]:
        plan.envs[tid]["extra"] = GOLD[tid]
    (candidate.parent / "beside.py").write_text("sidecar-marker")
    cache = {"unrelated": "private-cache-marker"}
    run = tmp_path / "progress-owner"
    result = measure(candidate, plan, run, cache=cache)
    assert result["per_task"] == {"assigned": 1.0}, result.get("invalid")
    assert result["actor_execution"]["trials"]["dispatched"] == 1
    packet, = http.packets
    decoded = json.dumps(packet) + "".join(base64.b64decode(item[1]).decode()
                                             for item in packet["candidate"].values())
    assert GOLD["assigned"] in decoded and "public-assigned" in decoded
    assert set(packet["candidate"]) == {".gitignore", "agent.py", "harness.json"}
    assert all(value not in decoded for value in ["sidecar-marker", "private-cache-marker",
               str(run), *[GOLD[tid] for tid in IDS[1:]], *["public-" + tid for tid in IDS[1:]]])
    assert (run / "progress" / "round-0" / "assigned.json").exists()
    assert cache["unrelated"] == "private-cache-marker"
    cached = measure(candidate, plan, run, cache=cache)
    assert cached["cached_tasks"] == ["assigned"] and len(http.packets) == 1


def test_expected_external_runtime_keeps_trial_local(candidate, http, tmp_path, monkeypatch):
    identity = {"codex": {"kind": "codex", "schema": 1, "installation_sha256": "a" * 64,
                          "complete": True, "cacheable": True}}
    monkeypatch.setattr(runner.external_runtime, "identities", lambda *args, **kwargs: identity)
    result = measure(candidate, selection(), tmp_path / "run")
    assert result["per_task"] == {"assigned": 1.0}
    assert http.packets == []


@pytest.mark.parametrize("tid", IDS[2:])
def test_explicit_holdout_uses_native_score(candidate, http, tmp_path, tid):
    plan = selection("eval", tid)
    assert measure(candidate, plan, tmp_path / "run", side="eval")["per_task"] == {tid: 1.0}
    assert http.packets == []


@pytest.mark.parametrize("edit", [
    lambda answer: answer.update(artifacts={"run_meta.json": "replace"}),
    lambda answer: answer["result"].update(task_id="test"),
    lambda answer: answer["result"].update(cache={"test": "replace"}),
])
def test_unauthorized_reply_cannot_write(candidate, http, tmp_path, edit):
    run = tmp_path / "run"
    run.mkdir()
    protected = [run / "run_meta.json", run / "curve.jsonl", run / "progress/round-0/test.json"]
    for path in protected:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(b"original")
    http.edit_reply = edit
    with pytest.raises(ValueError, match="unexpected worker"):
        measure(candidate, selection(), run)
    assert len(http.packets) == 1
    assert all(path.read_bytes() == b"original" for path in protected)
    assert not (run / "progress/round-0/assigned.json").exists()


def test_unknown_or_ambiguous_scope_stays_local(candidate, http):
    plan = selection()
    for split in ({}, {"train": IDS, "eval": IDS}):
        plan.partition.split.clear()
        plan.partition.split.update(split)
        assert dispatch.bind_train("train", plan, candidate, runner.evaluate, dataset="demo") is None
    assert not http.packets


def test_unapproved_tracked_file_does_not_travel(candidate, http, tmp_path):
    (candidate / "beside.py").write_text("private source")
    git_state.commit_state(candidate, "candidate with unapproved sidecar")
    assert measure(candidate, selection(), tmp_path / "run")["per_task"] == {"assigned": 1.0}
    assert not http.packets


def test_launcher_enters_dispatch_only_for_training_h0(candidate, http, tmp_path, monkeypatch):
    import sys
    from methods.taskonly import taskonly_go

    from data import demo
    monkeypatch.setattr(demo, "DEFAULT_ENV", {"kind": "files", "network": "none"}, raising=False)
    for side, tid in (("train", "t01"), ("eval", "t05")):
        monkeypatch.setattr(sys, "argv", ["taskonly_go", "--", "--harness-path", str(candidate),
            "--side", side, "--dataset", "demo", "--tasks", tid, "--sampling", "all",
            "--rounds", "0", "--runs-root", str(tmp_path / "runs"),
            "--run-id", "launcher-" + side, "--work-root", str(tmp_path / "driver-work")])
        assert taskonly_go.main() == 0
        assert [request["task"]["task_id"] for request in http.packets] == ["t01"]


@pytest.mark.parametrize("change", ["unknown_entry", "dirty", "inherited_network", "extra_context"])
def test_unbound_material_never_enters_transport(candidate, http, tmp_path, change):
    plan = selection()
    if change == "unknown_entry":
        (candidate / "extra-private.txt").write_text(GOLD["test"])
    elif change == "dirty":
        with (candidate / "agent.py").open("a") as out:
            out.write("\n# working copy only")
    elif change == "inherited_network":
        plan.envs["assigned"].pop("network")
        plan.verification_context = verification_context.capture(plan.selection.tasks, GOLD,
            plan.setups, plan.verifiers, plan.envs, sandbox=True)
    else:
        evaluate = dispatch.bind_train("train", plan, candidate, runner.evaluate, dataset="demo")
        with pytest.raises(TypeError, match="extra_context"):
            evaluate(candidate, plan.selection.tasks, GOLD, extra_context=GOLD["test"])
        assert not http.packets
        return
    assert measure(candidate, plan, tmp_path / "result")["per_task"] == {"assigned": 1.0}
    assert not http.packets


@pytest.mark.parametrize("field", ["executor", "profiles", "tree", "verification_context"])
def test_worker_checks_bindings_before_launch(candidate, http, tmp_path, monkeypatch, field):
    measure(candidate, selection(), tmp_path / "result")
    packet, = http.packets
    packet[field] = None if field == "verification_context" else "0" * len(packet[field])
    monkeypatch.setattr(task_daemon, "run_one", lambda *a, **kw: pytest.fail("trial ran"))
    with pytest.raises(ValueError, match="mismatch"):
        task_daemon.execute(packet, tmp_path / "mismatch" / "repo", private_paths=())


def test_managed_worker_uses_only_exact_installed_binding(tmp_path, http, prepared_loop_runtime):
    root = Path(__file__).resolve().parents[2]
    repo = tmp_path / "work" / "run" / "workspace"
    git_state.stage_workspace(root / "base_harness" / "loop", repo)
    result = measure(repo, selection(), tmp_path / "result")
    packet, = http.packets
    assert str(prepared_loop_runtime.store) not in json.dumps(packet)
    assert result["actor_execution"]["trials"]["dispatched"] == 1
    assert "assigned" in result["per_task"] and not result["invalid"]
    assert result["runtime_diagnostics"]["assigned"]["task_worker"]["tree"] == git_state.content_sha(repo)


def test_training_round_subselection(candidate, http, tmp_path):
    plan = selection()
    plan.selection.tasks.append(TASKS[1])
    plan.selection.ids.append("unused")
    plan.verification_context = verification_context.capture(plan.selection.tasks, GOLD, plan.setups,
                                                              plan.verifiers, plan.envs)
    evaluate = dispatch.bind_train("train", plan, candidate, runner.evaluate, dataset="demo")
    with (candidate / "agent.py").open("a") as out:
        out.write("\n# evolved candidate")
    sha = git_state.commit_state(candidate, "change training candidate")
    result = evaluate(candidate, [TASKS[1]], GOLD, {}, harness_sha=sha, round_no=1,
        setups=plan.setups, verifiers=plan.verifiers, envs=plan.envs, progress_dir=tmp_path / "run")
    packet, = http.packets
    assert result["per_task"] == {"unused": 1.0}
    assert packet["tree"] == sha and packet["scorable"] == {"unused": GOLD["unused"]}
    assert GOLD["assigned"] not in json.dumps(packet)
    assert (tmp_path / "run/progress/round-1/unused.json").exists()


def test_service_credentials_do_not_enter_subject_environments(monkeypatch, tmp_path):
    from eval.run.actor_environment import harness_env
    from harnessgrad.execution.method_runner import _method_env
    names = ["JUPYTERHUB_API_TOKEN", "JUPYTER_TOKEN", "HG_TASK_WORKER_TOKEN_FILE",
             "HG_TASK_JUPYTER_TOKEN_FILE", "HG_TASK_DAEMON_ROOT", "HG_TASK_WORKERS"]
    for name in names:
        monkeypatch.setenv(name, "private")
    assert set(names).isdisjoint(harness_env(credential_names=lambda: set()))
    assert set(names).isdisjoint(_method_env(tmp_path))


def test_anonymous_queue_refused_before_put(candidate, http, tmp_path, monkeypatch):
    def open_queue(req, timeout):
        assert req.get_method() == "GET" and req.full_url.endswith("?content=0")
        return io.BytesIO(b"{}")
    monkeypatch.setattr(urllib.request, "urlopen", open_queue)
    with pytest.raises(ValueError, match="anonymous"):
        measure(candidate, selection(), tmp_path / "run")
    assert not http.packets


def test_remote_runtime_refused_before_launch_then_scored_locally(candidate, http, tmp_path, monkeypatch):
    from harnessgrad.execution import candidate_runtime
    original = candidate_runtime.admit

    def admit(repo, *args, **kwargs):
        if Path(repo).name == "candidate":
            raise candidate_runtime.RuntimeUnavailable("synthetic worker lacks the exact runtime")
        return original(repo, *args, **kwargs)
    monkeypatch.setattr(candidate_runtime, "admit", admit)
    monkeypatch.setattr(task_daemon, "run_one", lambda *a, **kw: pytest.fail("worker launched"))
    result = measure(candidate, selection(), tmp_path / "run")
    assert len(http.packets) == 1
    assert result["per_task"] == {"assigned": 1.0}


def test_ambiguous_completion_does_not_repeat_trial(candidate, http, tmp_path, monkeypatch):
    monkeypatch.setattr(dispatch, "_get", lambda *a: None)
    monkeypatch.setattr(dispatch, "TOTAL_TIMEOUT", 0)
    monkeypatch.setattr(dispatch, "run_one", lambda *a, **kw: pytest.fail("unexpected local replay"))
    with pytest.raises(TimeoutError, match="completion unknown"):
        measure(candidate, selection(), tmp_path / "run")
    assert len(http.packets) == 1
    assert not (tmp_path / "run/progress/round-0/assigned.json").exists()


def test_single_task_command_scorer(candidate, http, tmp_path):
    plan = selection()
    plan.verifiers = {**plan.verifiers, "assigned": {"kind": "command", "argv": [
        "python3", "-c", "from pathlib import Path; assert Path('answer.txt').read_text() == 'synthetic-gold-assigned'"]}}
    plan.verification_context = verification_context.capture(plan.selection.tasks, GOLD, plan.setups,
                                                              plan.verifiers, plan.envs)
    assert measure(candidate, plan, tmp_path / "run")["per_task"] == {"assigned": 1.0}
    assert len(http.packets) == 1
