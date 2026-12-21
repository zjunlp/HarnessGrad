"""Small offline integration fixtures for real driver, method and isolated actor processes."""

import json
import shutil
import sys
import textwrap

import pytest
from test_editor_binding import DEFAULTS, _agent, _run

from harnessgrad.entrypoints.run_parser import parse_run_args
from harnessgrad.orchestration import readiness

EDIT = """
    from pathlib import Path
    import json
    def update(candidate, artifact):
        marker = candidate / 'marker.txt'
        text = marker.read_text()
        assert 'initial' in text
        marker.write_text(text + 'x')
        code = "from pathlib import Path; assert Path('marker.txt').read_text().count('x') >= " + str(text.count('x') + 1)
        check = {"name":"protected", "code":"from pathlib import Path; assert Path('harness.json').is_file() and not Path('_harnessgrad').exists()"}
        artifact.write_text(json.dumps({"behavior_id":"marker", "target_check":{"name":"marker", "code":code},
                                        "normal_checks":[check]}))
"""
HOSTS = [
    "ahe",
    "dgm",
    "dream_rsi",
    "harnessx",
    "hyperagents",
    "meta_harness",
    "rrsi",
    "sica_ci",
    "tthe",
]


@pytest.mark.parametrize("method", HOSTS)
def test_native_host_config(tmp_path, method):
    config = tmp_path / "host.json"
    config.write_text(json.dumps({"method": method, "lightrsi": "both"}))
    args = parse_run_args(["--config", str(config)], DEFAULTS)[1]
    assert readiness._method_plan(args)["name"] == method
    assert args.lightrsi == "both"
    assert args.round_task_selector.name == "adaptive_rollout_allocation.py"


@pytest.mark.skipif(not shutil.which("bwrap"), reason="requires Linux sandbox")
@pytest.mark.parametrize("method", ["dgm", "hyperagents", "sica_ci"])
def test_self_three_edits_one_measurement(tmp_path, method):
    actor = _agent(tmp_path / "actor")
    code = actor / "agent.py"
    source = code.read_text()
    first = source.index("    marker =")
    last = source.index("(work / 'answer.txt')")
    code.write_text(
        source[:first]
        + EDIT
        + """
    assert Path(__file__).with_name('marker.txt').read_text() == 'initial'
    update(work / 'candidate', work / 'artifacts/item.json')
"""
        + source[last:]
    )
    result = _run(
        tmp_path,
        method,
        "--editor-binding",
        "self",
        "--rounds",
        "1",
        "--lightrsi",
        "both",
    )
    assert result.returncode == 0, (result.stderr[-1100:], result.stdout[-1200:])
    run = tmp_path / "runs/binding"
    points = [json.loads(x) for x in (run / "curve.jsonl").read_text().splitlines()]
    assert len(points) == 2, result.stdout[-1200:]
    assert (run / "state_after_round1/marker.txt").read_text() == "initialxxx"
    ua = points[1]["method_reported"]["update_accumulation"]
    assert ua["accepted"] == [1, 2, 3] and ua["submitted"] == 3
    assert points[1]["method_reported"]["editor_execution"]["call"] == 3
    calls = [
        json.loads(f.read_text())
        for f in sorted((run / "editor_calls").glob("*/call-*.json"))
    ]
    assert [r["previous_call"] for r in calls] == [None, 1, 2]
    assert len({r["editor_sha"] for r in calls}) == 1
    assert len({r["working_sha"] for r in calls}) == 3
    assert not (run / "state_after_round1/artifacts/item.json").exists()
    assert (run / "method_logs/round-1/lightrsi-ua.log").is_file()
    if method == "dgm":
        refused = _run(
            tmp_path,
            method,
            "--editor-binding",
            "self",
            "--rounds",
            "2",
            "--resume",
            "--lightrsi",
            "ara",
        )
        assert (
            refused.returncode == 2 and "LightRSI treatment changed" in refused.stderr
        )


def fixed_registry(tmp_path):
    tool = tmp_path / "editor"
    fallback = """
if not Path('marker.txt').exists():
    Path('../artifacts/role-result.json').write_text(json.dumps({
        "verdict": "accept", "reasons": [], "risk_notes": []}))
    sys.exit(0)
update(Path('.'),Path('../artifacts/item.json'))
Path('../artifacts/proposal_card.json').write_text(json.dumps({
    "behavior_changes": [{"trace":"t01","observed_issue":"empty","change":"add marker",
        "evidence":"t01 failed","expected_effect":"marker present"}],
    "preserved_behaviors":["files"], "verification":[{"trace":"t01",
        "runtime_status":"not executed","evidence":"t01 failed"}],"risks":["slow"]}))
"""
    tool.write_text(
        "#!"
        + sys.executable
        + "\nimport sys\nif '--version' in sys.argv:\n    print('mock')\n    sys.exit(0)\n"
        + textwrap.dedent(EDIT)
        + fallback
    )
    tool.chmod(0o700)
    cfg = tmp_path / "registry.json"
    cfg.write_text(
        json.dumps(
            {
                "default": "fixture",
                "improvers": {
                    "fixture": {
                        "kind": "cli",
                        "name": "fixture",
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
    return {"HG_IMPROVER_CONFIG": str(cfg)}


@pytest.mark.skipif(not shutil.which("bwrap"), reason="requires Linux sandbox")
@pytest.mark.parametrize("method", HOSTS)
def test_fixed_seqbatch(tmp_path, method):
    actor = _agent(tmp_path / "actor")
    (actor / "AGENTS.md").write_text("Use marker.txt for this test.")
    result = _run(
        tmp_path,
        method,
        "--rounds",
        "1",
        "--improver",
        "fixture",
        "--lightrsi",
        "both",
        extra_env=fixed_registry(tmp_path),
    )
    assert result.returncode == 0, result.stderr[-900:]
    run = tmp_path / "runs/binding"
    points = [json.loads(x) for x in (run / "curve.jsonl").read_text().splitlines()]
    assert len(points) == 2, result.stdout[-1200:]
    assert (run / "state_after_round1/marker.txt").read_text() == "initialxxx"
    assert points[1]["method_reported"]["update_accumulation"]["submitted"] == 3


@pytest.mark.skipif(not shutil.which("bwrap"), reason="requires Linux sandbox")
def test_independent_sibling_edits_and_branch_budget(tmp_path):
    actor = _agent(tmp_path / "actor")
    code = actor / "agent.py"
    source = code.read_text()
    code.write_text(
        source[: source.index("    marker =")]
        + EDIT
        + """
    update(work / 'candidate', work / 'artifacts/item.json')
"""
        + source[source.index("(work / 'answer.txt')") :]
    )
    result = _run(
        tmp_path,
        "dgm",
        "--editor-binding",
        "self",
        "--rounds",
        "3",
        "--tasks",
        "t01,t02,t03,t04",
        "--lightrsi",
        "both",
    )
    assert result.returncode == 0, result.stderr[-900:]
    run = tmp_path / "runs/binding"
    points = [json.loads(x) for x in (run / "curve.jsonl").read_text().splitlines()]
    assert [len(x["sampling"]["task_ids"]) for x in points] == [4, 2, 2, 2]
    assert [x["method_reported"]["editor_execution"]["call"] for x in points[1:]] == [
        3,
        6,
        9,
    ]
    assert all(x["method_reported"]["dgm_parent"] == 0 for x in points[1:])
    assert all(
        (run / f"state_after_round{n}/marker.txt").read_text() == "initialxxx"
        for n in range(1, 4)
    )


@pytest.mark.skipif(not shutil.which("bwrap"), reason="requires Linux sandbox")
@pytest.mark.parametrize("stop_early", [False, True])
def test_self_rejected_or_short_batch(tmp_path, stop_early):
    """Actor receipts stay out of subsequent prompts and rejected trees stay out of edits."""
    actor = _agent(tmp_path / "actor")
    code = actor / "agent.py"
    source = code.read_text()
    code.write_text(
        source[: source.index("    marker =")]
        + EDIT
        + f"""
    assert 'editor_call' not in task['goal']
    artifact = work / 'artifacts/item.json'
    update(work / 'candidate', artifact)
    checks = json.loads(artifact.read_text())
    if {stop_early!r}:
        checks['needs_environment'] = True
    elif task['task_id'].endswith('child-2'):
        checks['target_check']['code'] = 'assert True'
    artifact.write_text(json.dumps(checks))
"""
        + source[source.index("(work / 'answer.txt')") :]
    )
    result = _run(
        tmp_path,
        "dgm",
        "--editor-binding",
        "self",
        "--rounds",
        "1",
        "--lightrsi",
        "both",
    )
    assert result.returncode == 0, result.stderr[-900:]
    run = tmp_path / "runs/binding"
    points = [json.loads(x) for x in (run / "curve.jsonl").read_text().splitlines()]
    assert len(points) == 2
    ua = points[1]["method_reported"]["update_accumulation"]
    expected = [1] if stop_early else [1, 3]
    assert ua["accepted"] == expected
    assert ua["submitted"] == len(expected)
    assert (run / "state_after_round1/marker.txt").read_text() == "initial" + "x" * len(
        expected
    )
    assert len(ua["attempts"]) == expected[-1]
    if not stop_early:
        assert ua["attempts"][1]["outcome"] == "no_visible_failure"
        assert points[1]["method_reported"]["editor_execution"]["previous_call"] == 1
