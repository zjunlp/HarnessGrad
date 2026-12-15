"""Offline admissions and synthetic verifier controls for the RRSI transfer study."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from data.datasets import (
    apex_agents,
    engdesign,
    frontier_eng,
    harvey_lab,
    swe_bench_verified,
)
from data.scaffolds import custom_split, rrsi
from data.scaffolds.rrsi import check
from data.scaffolds.runtime_extensions import validate_judge
from eval.containers.immutable_runtime import projections
from eval.service import judge
from harnessgrad.experiment.config import load, to_argv

ROOT = Path(__file__).resolve().parents[2]


def test_fixed_rosters_and_declared_harvey_split():
    split = harvey_lab.SPLIT
    assert [len(split[k]) for k in ("train", "eval")] == [120, 40]
    assert set(split["train"]).isdisjoint(split["eval"])
    assert set(split["train"] + split["eval"]) == set(harvey_lab.ROSTER["criteria"])
    assert len({r["task_id"] for r in engdesign.ROSTER}) == 61
    assert len({r["task_id"] for r in frontier_eng.ROSTER}) == 47
    with pytest.raises(ValueError, match="evaluation-only"):
        custom_split.resolve("apex_agents", [], None, "default", side="train")


def test_prepared_commands(monkeypatch):
    monkeypatch.setenv("ACL_CODEX_HARNESS", "/tmp/test-codex")
    monkeypatch.setenv("HG_IMPROVER_MODEL", "mock")
    configs = list((ROOT / "experiments").glob("acl2027-*-codex.json"))
    assert len(configs) == 3
    donors = set()
    for path in configs:
        config = load(path)
        assert config["side"] == "train" and config["improver"] == "codex"
        assert "--harness-path" in to_argv(config)
        donors.add(config["run_id"])
    evaluations = list((ROOT / "experiments").glob("acl2027-eval-*.json"))
    assert len(evaluations) == 6
    for path in evaluations:
        config = load(path)
        assert config["side"] == "eval" and config["from_run"] in donors
        assert config["rounds"] == 0 and "--from-run" in to_argv(config)


def test_private_boundary_and_immutable_dirs(tmp_path):
    (tmp_path / "file").write_text("private")
    (tmp_path / "link").symlink_to(tmp_path / "file")
    for path in ("link", "../file", "/file"):
        with pytest.raises(ValueError):
            rrsi.inside(tmp_path, path)
    rows = [{"task_id": "a", "goal": "public", "criteria": ["secret"]}]
    tasks, _ = rrsi.public_tasks(rows, "example")
    assert tasks == [{"task_id": "a", "goal": "public"}]
    spec = rrsi.command(rows[0], [rrsi.private_input("native", tmp_path)])
    assert projections(spec["inputs"]) == ((tmp_path, "native"),)
    assert spec["result_contract"]["require_exit_zero"]


def test_harbor_environment_does_not_stage_tests_for_actor(tmp_path):
    row = {
        "task_id": "issue",
        "src": tmp_path,
        "meta": {
            "environment": {"cpus": 1},
            "agent": {"timeout_sec": 10},
            "verifier": {"timeout_sec": 20},
        },
    }
    env = swe_bench_verified.environment(row)
    assert env["network"] == "none" and env["workdir"] == "/testbed"
    assert swe_bench_verified.verify(row)["inputs"] == [
        {"dst": "/tests", "from": str(tmp_path / "tests")}
    ]


def test_apex_complete_grading_only():
    spec = importlib.util.spec_from_file_location("test_bridge", apex_agents.ASSETS / "relay.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    task = {"task_id": "one", "rubric": [{"verifier_id": "a"}, {"verifier_id": "b"}]}
    grades = {
        "grading_run_status": "completed",
        "verifier_results": [{"verifier_id": n, "status": "ok", "score": 1} for n in ("a", "b")],
    }
    assert module.result(task, grades)["score"] == 1
    grades["verifier_results"][1]["score"] = 0
    assert module.result(task, grades)["score"] == 0
    grades["verifier_results"].pop()
    with pytest.raises(ValueError):
        module.result(task, grades)


def test_engineering_credit_and_invalid_metrics():
    case = {"kind": "frontier_eng", "medals": [5, 3, 1]}
    assert [check.engineering_score(case, {"valid": 1, "combined_score": v}) for v in (5, 4, 1, 0)] == [
        1,
        0.67,
        0.33,
        0,
    ]
    with pytest.raises(ValueError):
        check.engineering_score(case, {"valid": 1, "combined_score": float("nan")})
    with pytest.raises(ValueError):
        check.engineering(dict(case, medals=None))
    with pytest.raises(RuntimeError):
        check.engineering_score(case, {"error": "crash"})
    for passed in (True, False):
        assert check.engineering_score({"kind": "engdesign"}, {"passed": passed}) == int(passed)


def test_missing_office_work_and_two_order_votes(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    assert check.harvey({"criteria": [{}, {}]}) == (0, {"passed": 0, "total": 2})
    assert check.gdpval({})[0] == 0
    assert check.panel_vote(["A", "B"] * 3)[0] == 1
    assert check.panel_vote(["A", "A"] * 3)[0] == 0
    assert check.panel_vote(["B", "A"] * 3)[0] == 0
    with pytest.raises(ValueError):
        check.panel_vote(["A"])


def test_fixed_judge_schedule(monkeypatch):
    models = ["first", "second"]
    spec = {"model": "first", "max_calls": 2, "model_schedule": models}
    with pytest.raises(ValueError):
        validate_judge(dict(spec, max_calls=3))
    with pytest.raises(ValueError):
        validate_judge(spec, allow_trial_seed=True)
    monkeypatch.setattr(
        judge,
        "current",
        lambda: SimpleNamespace(
            judge=SimpleNamespace(model=None, api_key=None, base_url="http://127.0.0.1:9/v1")
        ),
    )
    channel = judge.Judge(spec)
    seen = []

    def fake(data, record):
        seen.append(json.loads(data)["model"])
        return json.dumps(
            {
                "model": seen[-1],
                "choices": [{"message": {"content": "pass"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }
        ).encode(), {}

    monkeypatch.setattr(channel, "_request", fake)
    for _ in models:
        channel._call("complete", {"messages": [{"role": "user", "content": "fixture"}]})
    assert seen == models and not channel.served_model_mismatches


def test_harvey_reads_serialized_criteria(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    Path("output").mkdir()
    Path("output/test.txt").write_text("synthetic")
    Path("_harvey_prompt.txt").write_text("{agent_output}")

    def score(criteria, directory, broker, title, parallel):
        return SimpleNamespace(criteria_results=[{"verdict": "pass"}, {"verdict": "fail"}])

    monkeypatch.setattr(check, "office", lambda: SimpleNamespace(score_rubric=score))
    assert check.harvey({"criteria": [{}, {}], "title": "example"}) == (0.5, {"passed": 1, "total": 2})


def test_pooled_harvey_requires_complete_cohort():
    spec = importlib.util.spec_from_file_location(
        "test_pool", ROOT / "experiments/splits/acl2027-rrsi/harvey_score.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    roster = {"criteria": {"x": 3, "y": 7}, "split": {"train": ["x", "y"]}}
    point = {"sampling": {"dataset": "harvey_lab"}, "per_task": {"x": 1, "y": 0}, "n_scored": 2}
    assert module.pooled(point, "train", roster) == 0.3
    with pytest.raises(ValueError):
        module.pooled(dict(point, n_scored=1), "train", roster)
