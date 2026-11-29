"""Offline contract tests for the candidate-bound training selector."""
import base64
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
import shutil
import subprocess

import pytest

from eval.ckpt.git_state import commit_state, init_repo
from eval.run import runner
from harnessgrad.core import snapshot
from harnessgrad.orchestration.round_tasks import select_round as resolve


def select_round(**kwargs):
    return tuple(resolve(method_base_round=0, **kwargs)["selected"])


POOL = ["alpha", "beta", "gamma"]
TREATMENT = "a" * 64


def point(r, **fields):
    return {"run_id": "fixture", "round": r, "side": "train", "measured_by_platform": True, "identity": {"harness_sha": "a"*40},
            "sampling": {"task_ids": list(POOL), "selected_within": "train"},
            "split": {"train": list(POOL), "eval": ["held-out"]},
            "per_task": {"alpha": 0.0, "beta": 0.75},
            **fields}


@pytest.fixture
def inputs(tmp_path):
    work = tmp_path / "source"
    work.mkdir()
    (work / "instruction").write_text("alpha")
    snapshot.write(tmp_path, 0, work, run_id="fixture", harness_sha="a"*40)
    snap = snapshot.write(tmp_path, 1, work, run_id="fixture", harness_sha="c" * 40)
    return {"run_dir": tmp_path, "run_id": "fixture", "round_no": 1,
            "candidate_sha": snapshot.load(snap)["harness_sha"],
            "curve": [point(0)], "treatment_sha256": TREATMENT}


def test_sibling_candidates_selected_then_measured(tmp_path, monkeypatch):
    parent = tmp_path / "parent"
    parent.mkdir()
    (parent / "instruction").write_text("base")
    init_repo(parent)
    parent_sha = commit_state(parent, "base")
    candidates = []
    events = []

    def policy(*, round_no, candidate, method_base, source_parent, h0_source, pool, history, history_evidence):
        assert source_parent == {"status": "unavailable"}
        assert method_base["harness_sha"] == parent_sha
        assert round_no == 1 and pool == tuple(POOL)
        assert history == {"alpha": [(0, 0.0)], "beta": [(0, 0.75)], "gamma": []}
        events.append("select")
        return [base64.b64decode(candidate["files"]["instruction"]["content_b64"]).decode()]

    def run_task(_repo, task, *_args, **_kwargs):
        events.append(("measure", task["task_id"]))
        return {"verdict": {"kind": "command", "passed": True, "score": 1.0,
                            "scorer_isolation_class": "actor-workdir", "detail": "fixture"},
                "trace": "synthetic trace", "exit_code": 0, "stderr": ""}

    monkeypatch.setattr(runner, "run_one", run_task)
    for tid in ("alpha", "beta"):
        run = tmp_path / tid
        work = run / "source"
        shutil.copytree(parent, work)
        base = snapshot.write(run, 0, parent, run_id="fixture", harness_sha=parent_sha)
        (work / "instruction").write_text(tid)
        sha = commit_state(work, "child")
        assert subprocess.check_output(["git", "-C", str(work), "rev-parse",
                                        "HEAD^1^{tree}"], text=True).strip() == parent_sha
        snapshot.write(run, 1, work, run_id="fixture", harness_sha=sha,
                       parent_id=snapshot.load(base)["id"])
        events.append("freeze")
        kwargs = dict(run_dir=run, round_no=1, run_id="fixture", candidate_sha=sha,
                      treatment_sha256=TREATMENT, curve=[point(0, identity={"harness_sha": parent_sha})])
        chosen = select_round(**kwargs, select=policy)
        assert chosen == (tid,)
        receipt = json.loads((run / "round_tasks/round-1.json").read_text())
        assert receipt["candidate_sha"] == sha and receipt["selected"] == [tid]
        assert select_round(**kwargs) == chosen
        result = runner.evaluate(work, [{"task_id": selected} for selected in chosen], {},
                                 harness_sha=sha, sandbox=False, round_no=1)
        assert result["per_task"] == {tid: 1.0} and set(result["traces"]) == {tid}
        candidates.append(sha)
    assert len(set(candidates)) == 2
    assert events == ["freeze", "select", ("measure", "alpha"),
                      "freeze", "select", ("measure", "beta")]


def test_later_round_retains_pool_and_uses_fresh_per_task(inputs):
    run = inputs["run_dir"]
    snapshot.write(run, 5, run / "source", run_id="fixture", harness_sha="c" * 40)
    curve = [
        point(0, per_task={"beta": 0.25, "held-out": 1.0}, scores=[99]),
        point(1, sampling={"task_ids": ["alpha"]}, per_task={"alpha": 0.0}),
        point(2, per_task={"alpha": 1.0, "gamma": 0.5}, cached_tasks=["alpha"]),
        point(3, reused_from=1), point(4, measured_by_platform=False),
    ]

    def inspect(*, pool, history, **_kwargs):
        assert pool == tuple(POOL)
        assert history == {"alpha": [(1, 0.0)], "beta": [(0, 0.25)], "gamma": [(2, 0.5)]}
        return ["gamma", "alpha"]

    assert select_round(**{**inputs, "round_no": 5, "curve": curve},
                        select=inspect) == ("gamma", "alpha")


@pytest.mark.parametrize("selected", [[], ["beta", "beta"], ["held-out"], [1], "alpha"])
def test_invalid_selection_leaves_no_receipt(inputs, selected):
    with pytest.raises(ValueError):
        select_round(**inputs, select=lambda **_: selected)
    assert not (inputs["run_dir"] / "round_tasks/round-1.json").exists()


def test_receipt_replay_and_drift(inputs):
    def choose(**_kwargs):
        return ["beta"]

    with pytest.raises(ValueError, match="missing selection receipt"):
        select_round(**inputs)
    select_round(**inputs, select=choose)
    path = inputs["run_dir"] / "round_tasks/round-1.json"
    before = path.read_bytes()
    changed_curve = deepcopy(inputs["curve"])
    changed_curve[0]["per_task"]["alpha"] = 1.0
    changed_pool = deepcopy(inputs["curve"])
    changed_pool[0]["sampling"]["task_ids"].reverse()
    for patch in ({"candidate_sha": "other"}, {"treatment_sha256": "b" * 64},
                  {"curve": changed_curve}, {"curve": changed_pool}):
        with pytest.raises(ValueError):
            select_round(**{**inputs, **patch}, select=lambda **_: pytest.fail("reselected"))
        assert path.read_bytes() == before
    edited = json.loads(before)
    edited["selected"] = ["gamma"]
    path.write_text(json.dumps(edited))
    with pytest.raises(ValueError):
        select_round(**inputs)


def test_refuses_missing_snapshot_and_wrong_scope(inputs):
    for changes in ({"round_no": 0}, {"curve": [point(0, side="eval")]},
                    {"curve": [point(0, split={"train": POOL, "eval": ["alpha"]})]},
                    {"curve": [point(0), point(1)]}, {"curve": [point(0, run_id="other")]}):
        with pytest.raises(ValueError):
            select_round(**{**inputs, **changes}, select=lambda **_: pytest.fail("before admission"))
    with pytest.raises(snapshot.SnapshotInvalid):
        select_round(**{**inputs, "round_no": 2}, select=lambda **_: pytest.fail("before freeze"))


def test_concurrent_selectors_share_one_decision(inputs):
    calls = []

    def select(**_kwargs):
        calls.append(True)
        return ["gamma"]

    def execute(_):
        return select_round(**inputs, select=select)

    with ThreadPoolExecutor(max_workers=4) as workers:
        assert list(workers.map(execute, range(8))) == [("gamma",)] * 8
    assert len(calls) == 1


def test_shared_h0_is_an_anchor(inputs):
    inputs["curve"] = [point(0, shared_from={"comparability": "strict"}, cached_tasks=["alpha"])]

    def select(*, history, h0_source, **_kwargs):
        assert history["alpha"] == [(0, 0.0)] and h0_source["comparable"]
        return ["alpha"]

    assert select_round(**inputs, select=select) == ("alpha",)


def test_curated_reference_is_visible_but_never_a_paired_baseline(inputs):
    from harnessgrad.orchestration.round_tasks import h0_source, measurement_summary
    from harnessgrad.provenance import published_h0
    h0 = published_h0.point()
    h0["shared_from"] = {"run_id": h0["run_id"], "comparability": "published",
                         "revision": published_h0.REVISION, "curve_sha256": published_h0.CURVE_SHA256,
                         "trace_archive_sha256": published_h0.TRACES_SHA256, "path": published_h0.SOURCE}
    h0["run_id"] = "fixture"
    # The generic fixture's method-input tree is independent of the curated H0 tree.
    # Recreate that specific input snapshot under its attested identity.
    run = inputs["run_dir"] / "published"
    for r, sha in enumerate((h0["identity"]["harness_sha"], inputs["candidate_sha"])):
        snapshot.write(run, r, inputs["run_dir"] / "source", run_id="fixture", harness_sha=sha)
    inputs.update(curve=[h0], run_dir=run)
    def select(*, pool, history, h0_source, **_):
        assert h0_source == {"kind": "published_reference", "comparable": False}
        assert all(history[t] == [(0, h0["per_task"][t])] for t in pool)
        return [pool[0]]
    receipt = resolve(**inputs, method_base_round=0, select=select)
    result = {"per_task": {receipt["selected"][0]: 0.75}}
    row = measurement_summary(receipt, result, h0)["strata"]["all"]
    assert row["observed_mean"] == 0.75 and row["h0_matched_mean"] is row["h0_pool_mean"] is None
    h0["sampling"]["task_ids"].pop()
    with pytest.raises(ValueError, match="release and roster"):
        h0_source(h0)


def test_accepts_platform_splitless_training_marker(inputs):
    inputs["curve"] = [point(0, sampling={"task_ids": POOL, "selected_within": "all"},
                             split={"train": [], "eval": POOL})]
    assert select_round(**inputs, select=lambda **_: ["gamma"]) == ("gamma",)


def run_driver(tmp_path, rounds, *extra, stop_before_evaluation=False, damage_first_verdict=False):
    import os
    from pathlib import Path
    import sys

    root = Path(__file__).resolve().parents[2]
    entry = ["driver.py"]
    if stop_before_evaluation:
        entry = ["-c", """
import driver
from harnessgrad.loops import mode_a
def interrupt(*args, **kwargs):
    raise RuntimeError("fixture interrupt after selection")
mode_a.evaluate = interrupt
raise SystemExit(driver.main())
"""]
    if damage_first_verdict:
        entry = ["-c", """
import json
import driver
from harnessgrad.loops import mode_a
publish = mode_a._write_curve
def damage(path, points):
    publish(path, points)
    if points[-1]["round"] == 1:
        verdict = next((path.parent / "verdicts/round-1").glob("*.json"))
        row = json.loads(verdict.read_bytes())
        row["round"] = 99
        verdict.write_text(json.dumps(row))
mode_a._write_curve = damage
raise SystemExit(driver.main())
"""]
    argv = [sys.executable, *entry, "--harness", "loop_plain", "--mode", "A", "--no-sandbox",
            "--dataset", "demo", "--sampling", "all", "--run-id", "fixture",
            "--rounds", str(rounds), "--reuse-identical",
            "--runs-root", str(tmp_path / "runs"), "--work-root", str(tmp_path / "work"),
            "--method-entrypoint", f"{sys.executable} {tmp_path / 'method.py'}", *extra]
    return subprocess.run(argv, cwd=root, env={**os.environ, "HG_AGENT_BACKEND": "mock"},
                          capture_output=True, text=True, timeout=60)


def test_driver_freezes_siblings_and_binds_the_selected_measurement(tmp_path):
    # Independent children from the SAME delivered base in one real method submission.
    (tmp_path / "method.py").write_text("""
import json, shutil, sys
from pathlib import Path
request = json.load(sys.stdin)
steps = []
for marker in ["one", "two"]:
    dest = Path(request["workspace"]) / marker
    shutil.copytree(request["base_harness"], dest)
    (dest / "marker").write_text(marker)
    steps.append({"harness_dir": str(dest), "label": marker, "method_reported": {
        "artifact": {"parent_refs": ["round-0"]}, "selection": {"selected_parent_ref": "round-0"}}})
Path(request["trajectory_out"]).write_text(json.dumps({"steps": steps}))
print(json.dumps({"steps": 2, "changed": True, "generation_tokens": 0}))
""")
    policy = tmp_path / "selector.py"
    policy.write_text("""
import base64
def select(*, round_no, candidate, method_base, source_parent, h0_source, pool, history, history_evidence):
    assert source_parent["status"] == "reported_round_only"
    assert source_parent["snapshot"]["id"] == method_base["id"]
    assert "marker" not in method_base["files"]
    marker = base64.b64decode(candidate["files"]["marker"]["content_b64"])
    return {"selected": [pool[int(marker == b"two")]], "strata": {
        tid: ("first" if i == 0 else "rest") for i, tid in enumerate(pool)}}
""")
    result = run_driver(tmp_path, 2, "--round-task-selector", str(policy))
    assert result.returncode == 0, result.stdout + result.stderr
    run = tmp_path / "runs/fixture"
    h0, first, second = [json.loads(line) for line in (run / "curve.jsonl").read_text().splitlines()]
    pool = h0["sampling"]["task_ids"]
    assert len(pool) == 4 and set(pool) == set(h0["per_task"])
    assert first["identity"]["harness_sha"] != second["identity"]["harness_sha"]
    for r, point_ in enumerate((first, second), 1):
        tid = pool[r - 1]
        receipt = json.loads((run / f"round_tasks/round-{r}.json").read_text())
        assert receipt["source_parent"]["status"] == "reported_round_only"
        assert receipt["source_parent"]["harness_sha"] == h0["identity"]["harness_sha"]
        assert receipt["method_base_round"] == 0
        assert receipt["method_base_sha"] == h0["identity"]["harness_sha"]
        assert receipt["candidate_sha"] == point_["identity"]["harness_sha"]
        assert receipt["selected"] == point_["sampling"]["task_ids"] == [tid]
        stats = point_["round_task_selection"]
        assert stats["fresh_scored_ids"] == [tid] and stats["reused_task_ids"] == []
        assert stats["strata"]["first"]["pool"] == 1 and stats["strata"]["rest"]["pool"] == 3
        assert stats["strata"]["first"]["fresh_scored"] == (r == 1)
        for row in stats["strata"].values():
            assert row["h0_pool_mean"] == 0.0
            assert row["observed_mean"] == (0.0 if row["selected"] else None)
        assert set(point_["per_task"]) == {tid}
        assert {p.stem for p in (run / f"round{r}_traces").glob("*.jsonl")} == {tid}


def test_driver_resume_replays_selection_and_checks_reuse_coverage(tmp_path):
    from pathlib import Path
    root = Path(__file__).resolve().parents[2]
    # Keep the public noop's protocol imports anchored to its actual directory.
    (tmp_path / "method.py").write_text(
        f"import runpy\nrunpy.run_path({str(root / 'methods/noop/run.py')!r}, run_name='__main__')\n")
    policy = tmp_path / "selector.py"
    policy.write_text("def select(*, round_no, pool, **_):\n    return [pool[int(round_no == 3)]]\n")
    flag = ("--round-task-selector", str(policy))
    failed = run_driver(tmp_path, 1, *flag, stop_before_evaluation=True)
    assert failed.returncode != 0 and "fixture interrupt after selection" in failed.stderr
    run = tmp_path / "runs/fixture"
    path = run / "round_tasks/round-1.json"
    decision = path.read_bytes()
    ledger = (run / "method_attempts.json").read_bytes()
    first = run_driver(tmp_path, 1, "--resume", *flag)
    assert first.returncode == 0, first.stdout + first.stderr
    assert path.read_bytes() == decision and (run / "method_attempts.json").read_bytes() == ledger
    for r in (2, 3):
        result = run_driver(tmp_path, r, "--resume", *flag)
        assert result.returncode == 0, result.stdout + result.stderr
    points = [json.loads(line) for line in (run / "curve.jsonl").read_text().splitlines()]
    first_tid, second_tid = points[0]["sampling"]["task_ids"][:2]
    assert points[2]["reused_from"] == 1 and points[2]["cost"]["evaluation_trials"] == 0
    assert points[2]["round_task_selection"]["reused_task_ids"] == [first_tid]
    costs = points[2]["round_task_selection"]["measurement_cost_source"]
    assert costs["round"] == 1 and costs["current_round_task_execution"] == "none"
    assert points[2]["cost"]["harness_tokens"] == 0
    assert costs["donor_task_cost"]["harness_tokens"] == points[1]["cost"]["harness_tokens"]
    assert points[3]["cost"]["evaluation_trials"] == 1 and "reused_from" not in points[3]
    assert points[3]["round_task_selection"]["fresh_scored_ids"] == [second_tid]
    trace = next((run / "round1_traces").glob("*.jsonl"))
    assert trace.read_bytes() == (run / "round2_traces" / trace.name).read_bytes()
    existing = (run / "curve.jsonl").read_bytes()
    h0, current = points[0], points[-1]
    assert set(current["per_task"]) < set(h0["per_task"])
    saved = path.read_bytes()
    path.write_bytes(b"{}")
    corrupt = run_driver(tmp_path, 4, "--resume", *flag)
    assert corrupt.returncode == 2 and "refusing round-task resume" in corrupt.stderr
    assert (run / "curve.jsonl").read_bytes() == existing
    path.write_bytes(saved)
    for changed in (False, True):
        if changed:
            policy.write_text(policy.read_text() + "# different treatment\n")
        refusal = run_driver(tmp_path, 4, "--resume", *(flag if changed else ()))
        assert refusal.returncode == 2 and "round-task selector changed" in refusal.stderr
        assert (run / "curve.jsonl").read_bytes() == existing


def test_partial_recovery_cannot_widen_a_selected_cohort(tmp_path):
    from harnessgrad.orchestration.interrupted_measurement import (
        InterruptedMeasurementRefused, admit, inspect_partial)
    (tmp_path / "run_meta.json").write_text(json.dumps({"round_task_selector_sha256": TREATMENT}))
    with pytest.raises(InterruptedMeasurementRefused, match="frozen selected cohort"):
        inspect_partial(tmp_path, 1)
    with pytest.raises(InterruptedMeasurementRefused, match="frozen selected cohort"):
        admit(tmp_path, tmp_path / "supplement", 1)

@pytest.mark.parametrize("sha,status", [("a" * 40, "reported_hash_matched"),
                                        ("b" * 40, "conflicting_reference")])
def test_step_parent_hash_must_match_platform_snapshot(inputs, sha, status):
    reported = {"improver_run": {"selected_parent_round": 0, "selected_parent_sha": sha,
                                "patch_base_sha": sha}}
    def policy(*, source_parent, **_kwargs):
        assert source_parent["status"] == status
        assert ("snapshot" in source_parent) == (status == "reported_hash_matched")
        return ["gamma"]
    receipt = resolve(**inputs, method_base_round=0, method_reported=reported, select=policy)
    assert receipt["source_parent"]["status"] == status

@pytest.mark.parametrize("damage", ["round", "task_id", "score", "trial_gap", "trace", "duplicate"])
def test_native_evidence_integrity_refuses_mismatched_rows(tmp_path, damage):
    from harnessgrad.orchestration.round_tasks import evidence_digest
    traces = tmp_path / "round1_traces"
    verdicts = tmp_path / "verdicts/round-1"
    traces.mkdir()
    verdicts.mkdir(parents=True)
    (traces / ".sides.json").write_text("{}")
    (traces / "alpha.jsonl").write_text("fresh")
    row = {"task_id": "alpha", "round": 1, "score": 0.25}
    verdict = verdicts / "alpha.json"
    verdict.write_text(json.dumps(row))
    point_ = point(1, sampling={"task_ids": ["alpha"]}, per_task={"alpha": 0.25})
    before = evidence_digest(tmp_path, point_)
    assert before is not None
    if damage in row:
        row[damage] = {"round": 2, "task_id": "beta", "score": 0.0}[damage]
        verdict.write_text(json.dumps(row))
    elif damage == "trial_gap":
        (traces / "alpha.trial3.jsonl").write_text("extra")
    elif damage == "duplicate":
        (verdicts / "second.json").write_text(json.dumps(row))
    else:
        (traces / "alpha.jsonl").write_text("stale")
    assert evidence_digest(tmp_path, point_) != before


def test_driver_reruns_candidate_on_corrupt_donor(tmp_path):
    (tmp_path / "method.py").write_text("""
import json, shutil, sys
from pathlib import Path
request = json.load(sys.stdin)
steps = []
for name in ["a", "b"]:
    dest = Path(request["workspace"]) / name
    shutil.copytree(request["base_harness"], dest)
    steps.append({"harness_dir": str(dest)})
Path(request["trajectory_out"]).write_text(json.dumps({"steps": steps}))
print(json.dumps({"changed": True, "generation_tokens": 0}))
""")
    policy = tmp_path / "policy.py"
    policy.write_text("def select(*, pool, **kwargs):\n    return [pool[0]]\n")
    result = run_driver(tmp_path, 2, "--round-task-selector", str(policy), damage_first_verdict=True)
    assert result.returncode == 0, result.stdout + result.stderr
    run = tmp_path / "runs/fixture"
    _, donor, fresh = [json.loads(line) for line in (run / "curve.jsonl").read_text().splitlines()]
    assert donor["identity"]["harness_sha"] == fresh["identity"]["harness_sha"]
    assert "reused_from" not in fresh and fresh["cost"]["evaluation_trials"] == 1
    assert json.loads(next((run / "verdicts/round-2").glob("*.json")).read_text())["round"] == 2
    refusal = run_driver(tmp_path, 3, "--resume", "--round-task-selector", str(policy))
    assert refusal.returncode == 2 and "published task evidence" in refusal.stderr

def test_actor_failure_zero_is_separate_from_valid_zero_and_partial_credit(inputs):
    from harnessgrad.orchestration.round_tasks import measurement_summary
    run = inputs["run_dir"]
    snapshot.write(run, 2, run / "source", run_id="fixture", harness_sha=inputs["candidate_sha"])
    h0 = point(0, per_task={"alpha": 0.0, "beta": 0.0, "gamma": 0.5}, harness_failed={"alpha": {}})
    last = point(1, per_task={"alpha": 0.0, "beta": 0.0, "gamma": 0.25},
                 harness_failed={"alpha": {"exit_code": 1}, "gamma": {"exit_code": 1}},
                 cost={"harness_tokens": None})
    inputs.update(curve=[h0, last], round_no=2)
    def select(*, history, history_evidence, **kwargs):
        assert history["alpha"] == []
        assert history["beta"] == [(0, 0.0), (1, 0.0)]
        assert history["gamma"] == [(0, 0.5), (1, 0.25)]
        assert history_evidence["alpha"][-1] == {"round": 1, "score": 0.0, "source": "per_task",
                                                  "actor_failure": "harness_failed", "usable": False}
        assert history_evidence["gamma"][-1]["actor_failure"] == "harness_failed"
        return POOL
    receipt = resolve(**inputs, method_base_round=0, select=select)
    summary = measurement_summary(receipt, last, h0)
    row = summary["strata"]["all"]
    assert last["per_task"]["alpha"] == 0.0
    assert summary["fresh_scored_ids"] == ["beta", "gamma"]
    assert row["actor_failure_zero"] == 1 and row["fresh_scored"] == 2
    assert row["h0_usable"] == row["paired_observations"] == 2
    assert row["h0_pool_mean"] == row["h0_matched_mean"] == .25
    assert row["observed_mean"] == row["matched_observed_mean"] == .125
    failure = {"per_task": {"alpha": 0.0}, "startup_failure": {"first_task": "alpha"}}
    failed = measurement_summary(receipt, failure, h0)
    assert failed["score_evidence"]["alpha"]["actor_failure"] == "startup_failure"
    assert failed["strata"]["all"]["observed_mean"] is None


def test_driver_failed_actor_keeps_raw_zero_and_withholds_it_from_next_child(tmp_path):
    (tmp_path / "method.py").write_text("""
import json, shutil, sys
from pathlib import Path
request = json.load(sys.stdin)
steps = []
for name in ["broken", "ordinary"]:
    dest = Path(request["workspace"]) / name
    shutil.copytree(request["base_harness"], dest)
    if name == "broken":
        (dest / "agent.py").write_text("raise SystemExit(17)")
    steps.append({"harness_dir": str(dest)})
Path(request["trajectory_out"]).write_text(json.dumps({"steps": steps}))
print(json.dumps({"changed": True, "generation_tokens": 0}))
""")
    policy = tmp_path / "policy.py"
    policy.write_text("""
def select(*, round_no, pool, history, history_evidence, **kwargs):
    tid = pool[0]
    if round_no == 2:
        assert history[tid] == [(0, 0.0)]
        evidence = history_evidence[tid][-1]
        assert evidence["round"] == 1 and not evidence["usable"] and evidence["score"] == 0.0
    return [tid]
""")
    result = run_driver(tmp_path, 2, "--round-task-selector", str(policy))
    assert result.returncode == 0, result.stdout + result.stderr
    run = tmp_path / "runs/fixture"
    h0, failed, valid = [json.loads(line) for line in (run / "curve.jsonl").read_text().splitlines()]
    tid = h0["sampling"]["task_ids"][0]
    assert failed["per_task"] == valid["per_task"] == {tid: 0.0}
    assert failed["harness_failed"][tid]["exit_code"] == 17 and failed["startup_failure"]
    assert failed["round_task_selection"]["fresh_scored_ids"] == []
    assert failed["round_task_selection"]["strata"]["all"]["observed_mean"] is None
    assert valid["round_task_selection"]["fresh_scored_ids"] == [tid]
    assert valid["round_task_selection"]["strata"]["all"]["observed_mean"] == 0.0
