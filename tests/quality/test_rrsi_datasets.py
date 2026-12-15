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
    inputs = swe_bench_verified.verify(row)["inputs"]
    assert inputs[0] == {"dst": "/tests", "from": str(tmp_path / "tests")}
    assert {item["dst"] for item in inputs[1:]} == {"/hg-offline.sh", "/hg-parser.tar.gz"}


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


def _launcher():
    spec = importlib.util.spec_from_file_location(
        "study_launcher", ROOT / "experiments/splits/acl2027-rrsi/launch.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_private_configuration_is_literal_and_connections_stay_paired(tmp_path):
    launch = _launcher()
    path = tmp_path / "api.env"
    path.write_text('HG_AGENT_BASE_URL=https://fixture.invalid/v1\nHG_AGENT_API_KEY="a=b $KEY"\n')
    path.chmod(0o644)
    with pytest.raises(ValueError, match="private regular"):
        launch.settings(path, {})
    path.chmod(0o600)
    env = launch.settings(path, {"HG_AGENT_API_KEY": "inherited"})
    assert env["HG_METHOD_API_KEY"] == env["HG_AGENT_API_KEY"] == "a=b $KEY"
    assert env["HG_METHOD_BASE_URL"] == env["HG_AGENT_BASE_URL"]
    with pytest.raises(ValueError, match="both"):
        launch.settings(path, {"HG_METHOD_BASE_URL": "https://other.invalid"})
    for bad in [
        "PATH=/bin",
        "HG_AGENT_BASE_URL=http://u:p@fixture.invalid",
        "HG_AGENT_MODEL=a\nHG_AGENT_MODEL=b",
    ]:
        path.write_text(bad)
        with pytest.raises(ValueError):
            launch.settings(path, {})


def test_study_partial_results_are_opt_in_and_separate(tmp_path, monkeypatch):
    launch = _launcher()
    monkeypatch.setattr(launch, "BASE", tmp_path)
    monkeypatch.setattr(launch, "coverage", lambda name: {"b": "missing", "a": ""})
    env = {}
    with pytest.raises(ValueError, match="1/2"):
        launch.require_coverage("eval-gdpval", env, False)
    assert not env
    launch.require_coverage("eval-gdpval", env, True)
    assert env["ACL_DIAGNOSTIC_TASKS"] == "a"
    log = tmp_path / "logs" / ("eval-gdpval-subset-" + env["ACL_DIAGNOSTIC_ID"] + ".json")
    assert json.loads(log.read_text())["excluded"] == {"b": "missing"}


def test_resume_only_skips_completed_training(tmp_path, monkeypatch):
    launch = _launcher()
    monkeypatch.setattr(launch, "ROOT", tmp_path)
    (tmp_path / "experiments").mkdir()
    config = {"run_id": "fixture", "rounds": 20}
    (tmp_path / "experiments/acl2027-dgm-tb21-codex.json").write_text(json.dumps(config))
    assert launch.training_status("tb21") == "run"
    run = tmp_path / "runs/fixture"
    (run / "state_after_round20").mkdir(parents=True)
    (run / "curve.jsonl").write_text(json.dumps({"round": 20, "n_scored": 89}))
    for status, expected in [("incomplete", "resume"), ("complete", "done")]:
        (run / "run_meta.json").write_text(
            json.dumps({"completion": {"status": status, "completed_rounds": 20}})
        )
        assert launch.training_status("tb21") == expected


def test_codex_platform_interpreter_is_scoped(tmp_path, monkeypatch):
    import sys

    from eval.containers.container_state import _codex_platform_python

    monkeypatch.delenv("HG_CODEX_CONTAINER_PYTHON", raising=False)
    assert _codex_platform_python(tmp_path) is None
    manifest = tmp_path / "harness.json"
    manifest.write_text("{}")
    monkeypatch.setenv("HG_CODEX_CONTAINER_PYTHON", "platform")
    assert _codex_platform_python(tmp_path) is None
    spec = {"external_adapter": "codex", "_codex_runtime": {"version": "fixture"}}
    manifest.write_text(json.dumps(spec))
    assert _codex_platform_python(tmp_path) == str(Path(sys.executable).resolve())
    manifest.write_text(json.dumps(dict(spec, install=["extra"])))
    with pytest.raises(ValueError, match="stdlib"):
        _codex_platform_python(tmp_path)


def test_verifier_inline_previews_reject_remote_files():
    spec = {"model": "stub", "max_calls": 1, "inline_images": True}
    validate_judge(spec)
    with pytest.raises(ValueError):
        validate_judge(spec, allow_trial_seed=True)
    with pytest.raises(ValueError):
        validate_judge(dict(spec, inline_images=1))

    def document(url):
        return [{"type": "image_url", "image_url": {"url": url}}]

    assert judge._inline_document(document("data:image/jpeg;base64,/9j/2Q=="))
    for value in (
        "https://fixture.invalid/image.jpg",
        "file:///tmp/x",
        "data:image/jpeg;base64,abc",
        "data:image/jpeg;base64,YWJj",
    ):
        assert not judge._inline_document(document(value))


def test_tb_uv_tools_only_stage_for_selected_post_actor_checks(tmp_path, monkeypatch):
    from data.datasets import terminal_bench

    (tmp_path / "tests").mkdir()
    (tmp_path / "instruction.md").write_text("test fixture")
    (tmp_path / "task.toml").write_text('[environment]\ndocker_image="fixture"')
    script = tmp_path / "tests/test.sh"
    script.write_text("uvx -p 3.13 -w pytest pytest --version")
    monkeypatch.delenv("HG_TB_VERIFIER_TOOLS", raising=False)
    assert terminal_bench._load_one(tmp_path)[2]["argv"] == ["bash", "/tests/test.sh"]
    monkeypatch.setenv("HG_TB_VERIFIER_TOOLS", str(tmp_path))
    with pytest.raises(ValueError, match="missing TB"):
        terminal_bench._load_one(tmp_path)
    (tmp_path / "uv-3.13.tar.gz").touch()
    _, setup, verify, _ = terminal_bench._load_one(tmp_path)
    assert setup == {"files": []}
    assert verify["inputs"][1]["dst"] == "/hg-tb-tools.tar.gz"
    assert verify["argv"] == ["bash", "/hg-tb-uv.sh"]
    script.write_text("pytest --version")
    assert terminal_bench._load_one(tmp_path)[2]["argv"] == ["bash", "/tests/test.sh"]


def test_codex_task_proxy_exchanges_only_a_short_lived_credential():
    from urllib.request import ProxyHandler, Request, build_opener

    from eval.service import mock_model
    from eval.service.inherited_chat_route import InheritedChatRoute

    with mock_model.serve("fixture", (), profile="responses") as base:
        env = {"HG_AGENT_BASE_URL": base, "HG_AGENT_API_KEY": mock_model.TEST_KEY}
        route = InheritedChatRoute.bind_actor(env)
        try:
            assert env["HG_AGENT_API_KEY"] != mock_model.TEST_KEY
            req = Request(
                env["HG_AGENT_BASE_URL"] + "/responses",
                data=b'{"model":"fixture","input":"ok"}',
                headers={
                    "Authorization": "Bearer " + env["HG_AGENT_API_KEY"],
                    "Content-Type": "application/json",
                },
            )
            with build_opener(ProxyHandler({})).open(req, timeout=5) as reply:
                assert b"response.completed" in reply.read()
        finally:
            route.stop()
