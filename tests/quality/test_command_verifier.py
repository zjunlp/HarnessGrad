"""Offline admissions and synthetic verifier controls for file and command verifiers."""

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
    gdpval,
    harvey_lab,
    swe_bench_verified,
)
from data.scaffolds import command_verifier, custom_split
from data.scaffolds.command_verifier import check, engineering
from data.scaffolds.runtime_extensions import validate_judge
from eval.containers.immutable_runtime import projections
from eval.service import judge

ROOT = Path(__file__).resolve().parents[2]


def test_harvey_partition_is_an_explicit_study_choice():
    assert harvey_lab.SPLIT is None and harvey_lab.SPLIT_SOURCE == "none"
    assert harvey_lab.OFFICIAL_EVAL is None and "split" not in harvey_lab.ROSTER
    path = ROOT / "experiments/splits/harvey-lab"
    manifest = json.loads((path / "study.json").read_text())
    assert manifest["official_eval_sha256"] == manifest["task_ids_sha256"]
    split = manifest["split"]
    builder = check.load_module(path / "build.py", "harvey_builder")
    source = {
        "mode": "workspace_train_v1",
        "meta": {"harvey_lab_commit": harvey_lab.REVISION},
        "tasks": {"evolve": split["train"].copy(), "heldout": split["eval"].copy()},
    }
    assert builder.partition(source) == split
    a, b = source["tasks"].values()
    a[0], b[0] = b[0], a[0]
    with pytest.raises(ValueError, match="IDs"):
        builder.partition(source)
    assert [len(split[k]) for k in ("train", "eval")] == [120, 40]
    assert set(split["train"]).isdisjoint(split["eval"])
    assert set(split["train"] + split["eval"]) == set(harvey_lab.ROSTER["criteria"])


def test_engineering_rosters_and_apex_restriction():
    assert len({r["task_id"] for r in engdesign.ROSTER}) == 61
    assert len({r["task_id"] for r in frontier_eng.ROSTER}) == 47
    with pytest.raises(ValueError, match="evaluation-only"):
        custom_split.resolve("apex_agents", [], None, "default", side="train")


def test_private_boundary_and_immutable_dirs(tmp_path):
    (tmp_path / "file").write_text("private")
    (tmp_path / "link").symlink_to(tmp_path / "file")
    for path in ("link", "../file", "/file"):
        with pytest.raises(ValueError):
            command_verifier.inside(tmp_path, path)
    rows = [{"task_id": "a", "goal": "public", "criteria": ["secret"]}]
    tasks, _ = command_verifier.public_tasks(rows, "example")
    assert tasks == [{"task_id": "a", "goal": "public"}]
    spec = command_verifier.command(
        rows[0], [command_verifier.private_input("native", tmp_path)], grader=apex_agents.GRADER
    )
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
    assert [
        engineering.engineering_score(case, {"valid": 1, "combined_score": v}) for v in (5, 4, 1, 0)
    ] == [
        1,
        0.67,
        0.33,
        0,
    ]
    with pytest.raises(ValueError):
        engineering.engineering_score(case, {"valid": 1, "combined_score": float("nan")})
    with pytest.raises(ValueError):
        engineering.check(dict(case, medals=None), check)
    with pytest.raises(RuntimeError):
        engineering.engineering_score(case, {"error": "crash"})
    for passed in (True, False):
        assert engineering.engineering_score({"kind": "engdesign"}, {"passed": passed}) == int(passed)


def test_frontier_evaluator_layout_and_placeholders(tmp_path, monkeypatch):
    from data.scaffolds.command_verifier import check, engineering

    monkeypatch.chdir(tmp_path)
    (tmp_path / "_verifier_native").mkdir()
    (tmp_path / "_verifier_support_0").mkdir()
    (tmp_path / "_verifier_support_0" / "helper.py").write_text("ok")
    (tmp_path / "submission.py").write_text("submitted")
    case = {
        "kind": "frontier_eng", "task_id": "frontier__Domain__Example",
        "task_rel": "Domain/Example", "support": ["benchmarks/_shared"],
        "octave": "/opt/octave", "malloc_wasm": "/opt/wasm",
        "command": "{python} {benchmark_source}/score.py {candidate} {benchmark} {repo_root}",
        "dest": "submission.py", "medals": [5, 3, 1],
    }

    def run(argv, *, cwd, env, **kwargs):
        root = Path(env["FRONTIER_ENGINEERING_ROOT"])
        assert env["FRONTIER_EVAL_UNIFIED_OCTAVE_EXECUTABLE"] == "/opt/octave/bin/octave-cli"
        assert env["FRONTIER_MALLOC_TOOLCHAIN"] == "/opt/wasm"
        assert env["LC_ALL"] == "C.UTF-8"
        assert cwd == root / "benchmarks/Domain/Example"
        assert (root / "frontier_eval").is_dir()
        assert (root / "benchmarks/_shared/helper.py").read_text() == "ok"
        assert Path(argv[1]) == tmp_path / "_verifier_native/score.py"
        assert Path(argv[2]).read_text() == "submitted"
        assert argv[3:] == [str(cwd), str(root)]
        (cwd / "metrics.json").write_text('{"valid": 1, "combined_score": 3}')

    monkeypatch.setattr(engineering.subprocess, "run", run)
    assert engineering.check(case, check)[0] == 0.67


def test_missing_office_work_and_two_order_votes(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    lab = check.load_module(harvey_lab.GRADER, "harvey_grader")
    assert lab.check({"criteria": [{}, {}]}, check) == (0, {"passed": 0, "total": 2})
    gdp = check.load_module(gdpval.GRADER, "gdpval_grader")
    assert gdp.check({}, check)[0] == 0
    assert gdp.panel_vote(["A", "B"] * 3)[0] == 1
    assert gdp.panel_vote(["A", "A"] * 3)[0] == 0
    assert gdp.panel_vote(["B", "A"] * 3)[0] == 0
    with pytest.raises(ValueError):
        gdp.panel_vote(["A"])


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
    lab = check.load_module(harvey_lab.GRADER, "harvey_grader")
    assert lab.check({"criteria": [{}, {}], "title": "example"}, check) == (
        0.5,
        {"passed": 1, "total": 2},
    )


def test_pooled_harvey_requires_complete_cohort():
    spec = importlib.util.spec_from_file_location(
        "test_pool", ROOT / "data/datasets/harvey_lab/score.py"
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    roster = {"criteria": {"x": 3, "y": 7}, "split": {"train": ["x", "y"]}}
    point = {"sampling": {"dataset": "harvey_lab"}, "per_task": {"x": 1, "y": 0}, "n_scored": 2}
    assert module.pooled(point, "train", roster) == 0.3
    with pytest.raises(ValueError):
        module.pooled(dict(point, n_scored=1), "train", roster)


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


@pytest.mark.parametrize("adapter", [gdpval, harvey_lab, engdesign, frontier_eng, apex_agents])
def test_staged_verifier_runs_in_isolated_python(adapter, tmp_path):
    import shutil
    import subprocess
    import sys

    case = {
        "task_id": "fixture",
        "kind": adapter.__name__.split(".")[-1],
        "criteria": [{}],
        "dest": "submission/payload.py",
        "medals": {},
        "sha256": "abc",
    }
    spec = command_verifier.command(case, grader=adapter.GRADER)
    for item in spec["inputs"]:
        if "from" in item:
            shutil.copyfile(item["from"], tmp_path / item["path"])
        else:
            (tmp_path / item["path"]).write_text(item["content"])
    if adapter is apex_agents:
        record = {
            "schema": "harnessgrad.interaction-record.v1",
            "binding": {"input_sha256": "abc", "task_id": "fixture", "run_id": "r", "trial_id": "t"},
            "payload": {"task_id": "fixture", "score": 0, "submitted": False},
        }
        (tmp_path / "trusted_episode").mkdir()
        (tmp_path / "trusted_episode/episode.json").write_text(json.dumps(record))
    argv = [sys.executable, *spec["argv"][1:]]
    subprocess.run(argv, cwd=tmp_path, check=True)
    assert float((tmp_path / "verifier/reward.txt").read_text()) == 0
    assert json.loads((tmp_path / "verifier/evidence.json").read_text())["task_id"] == "fixture"
    (tmp_path / "_verifier_case.json").write_text("{}")
    failed = subprocess.run(argv, cwd=tmp_path, capture_output=True)
    assert failed.returncode and b"private case identity mismatch" in failed.stderr


@pytest.mark.parametrize(
    "adapter", [apex_agents, engdesign, frontier_eng, gdpval, harvey_lab, swe_bench_verified]
)
def test_download_sources_have_content_pins(adapter):
    for entry in adapter.downloads():
        digests = entry["sha256"]
        if isinstance(digests, dict):
            assert sorted(digests) == sorted(entry["files"])
            values = digests.values()
        else:
            values = [digests]
        for value in values:
            assert len(bytes.fromhex(value)) == 32


def test_swe_source_check_detects_changes_without_reading_solutions(tmp_path, monkeypatch):
    import hashlib

    expected = []
    for name in (
        "environment/Dockerfile",
        "instruction.md",
        "task.toml",
        "tests/config.json",
        "tests/test.sh",
    ):
        path = tmp_path / "fixture" / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(b"fixture")
        expected.append(f"{hashlib.sha256(b'fixture').hexdigest()}  fixture/{name}\n")
    data = "".join(expected).encode()
    monkeypatch.setattr(swe_bench_verified, "SOURCE_SHA256", hashlib.sha256(data).hexdigest())
    assert swe_bench_verified.source_manifest(tmp_path) == data
    (tmp_path / "fixture/tests/test.sh").write_bytes(b"changed")
    with pytest.raises(ValueError, match="pinned snapshot"):
        swe_bench_verified.source_manifest(tmp_path)


def test_frontier_modality_data_is_private(tmp_path):
    root = tmp_path / "suite"
    src = root / "benchmarks/SingleCellAnalysis/predict_modality"
    src.mkdir(parents=True)
    (root / "benchmarks/_shared").mkdir()
    (src / "Task.md").write_text("task")
    (src / "resources_truth").mkdir()
    (src / "resources_truth/test_mod2.h5ad").write_text("private")
    row = dict(src=src, task_id="example", description="Task.md", medals=[1, 0.5, 0.1],
               frontier=dict(copy_files=["."], candidate_destination="submission.py",
                             task_rel="SingleCellAnalysis/predict_modality",
                             eval_command="{python} run.py", env_name="example"))
    assert [f["path"] for f in frontier_eng.setup(row)["files"]] == ["Task.md"]
