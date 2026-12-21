"""No benchmark or paid backend. Test the exact file the driver executes."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

from extras.lightrsi_selectors import adaptive_rollout_allocation as sr
from harnessgrad.orchestration.round_tasks import _history, load_policy

POLICY = Path(sr.__file__)


def test_default_schedule_and_history():
    _, select = load_policy(POLICY)
    tasks = [f"task-{t:03}" for t in range(100)]
    history = {t: [(0, i / 100)] for i, t in enumerate(tasks)}
    trace = []
    for r in range(1, 16):
        raw = select(round_no=r, pool=list(reversed(tasks)), history=history)
        picks = raw["selected"]
        if r == 1:
            assert picks == tasks[:25] + tasks[-25:][::-1]
        assert len(picks) == len(set(picks)) == 50
        assert set(raw["strata"]) == set(tasks)
        assert [raw["strata"][t] for t in picks] == ["rotation"] * 25 + ["gittins"] * 25
        trace.append(set(picks))
        if r >= 3:
            assert len(set.union(*trace[-3:])) == 100
        for tid in picks:
            history[tid].append((r, int(tid[-3:]) / 100))


@pytest.mark.parametrize(
    "size,expected", [(1, (1, 1)), (3, (2, 1)), (100, (50, 25)), (200, (100, 50)), (9, (5, 3))]
)
def test_scale(size, expected):
    assert sr.budget(size) == expected


@pytest.mark.parametrize(
    "obs", [[], [(1, 0)], [(0, 1.1)], [(0, True)], [(0, float("nan"))], [(0, 0), (2, 0)], [(0, 0), (0, 1)]]
)
def test_reject_bad_history(obs):
    with pytest.raises(ValueError):
        sr.select(pool=["a"], round_no=2, history={"a": obs})


def test_only_fresh_usable_training_history():
    pool = ["a", "b", "c", "d"]

    def point(r, **extra):
        return dict(
            side="train",
            run_id="x",
            round=r,
            measured_by_platform=True,
            per_task={"a": 1, "b": 0, "c": 0, "d": 0.6},
            **extra,
        )

    rows = [
        point(0),
        point(1, cached_tasks=["a"], harness_failed={"b": "crash"}),
        point(2, reused_from=1),
    ]
    hist, _ = _history(rows, "x", 3, pool)
    got = sr.select(pool=pool, round_no=3, history=hist)
    assert hist["a"] == [(0, 1)] and hist["b"] == [(0, 0)]
    assert got["selected"] == ["a", "d"]


def test_frozen_overrides(tmp_path):
    path = tmp_path / "fixed.py"
    cmd = [sys.executable, str(POLICY), "--output", str(path), "--tasks", "3", "--rotation"]
    subprocess.run(cmd + ["2"], check=True)
    assert subprocess.run(cmd + ["1"], capture_output=True, check=False).returncode != 0
    sha, select = load_policy(path)
    assert sha != load_policy(POLICY)[0]
    pool = list("abcd")
    result = select(round_no=1, pool=pool, history={key: [(0, 0)] for key in pool})
    assert result["selected"] == list("abc")
    assert result["strata"]["b"] == "rotation"
    with pytest.raises(ValueError):
        select(round_no=1, pool=pool[:2], history={})


def test_driver_rounds_and_resume(tmp_path):
    from test_candidate_round_tasks import run_driver

    # The upstream fixture uses mock, demo and a throwaway no-op method.
    noop = Path(__file__).resolve().parents[2] / "methods/noop/run.py"
    (tmp_path / "method.py").write_text(
        f"import runpy\nrunpy.run_path({str(noop)!r},run_name='__main__')\n"
    )
    flag = ("--round-task-selector", str(POLICY))
    run = tmp_path / "runs/fixture"
    for n in (1, 2):
        result = run_driver(tmp_path, n, *flag, *(["--resume"] if n == 2 else []))
        assert result.returncode == 0, result.stderr + result.stdout
    curve = [json.loads(line) for line in (run / "curve.jsonl").read_text().splitlines()]
    assert [len(p["sampling"]["task_ids"]) for p in curve] == [4, 2, 2]
    for n in (1, 2):
        row = json.loads((run / f"round_tasks/round-{n}.json").read_bytes())
        assert row["treatment_sha256"] == load_policy(POLICY)[0]
        assert row["selected"] == curve[n]["sampling"]["task_ids"]
    altered = tmp_path / "changed.py"
    altered.write_text(POLICY.read_text() + "\n# changed\n")
    result = run_driver(tmp_path, 3, "--round-task-selector", str(altered), "--resume")
    assert result.returncode != 0 and "selector changed" in result.stderr


def test_pure_index_rolling(monkeypatch):
    # Equal posterior means, different sample sizes. A fixed-horizon stage
    # counter would reduce both to the mean and fall back to alphabetical ID.
    monkeypatch.setattr(sr, "TASKS", 1)
    monkeypatch.setattr(sr, "ROTATION", 0)
    history = {"a": [(i, .5) for i in range(8)], "z": [(i, .5) for i in range(3)]}
    assert sr.select(round_no=8, pool=list(history), history=history)["selected"] == ["z"]
    history = {"a": [(0, 0)], "z": [(0, 1)]}
    assert sr.select(round_no=1, pool=list(history), history=history)["selected"] == ["z"]
    with pytest.raises(ValueError):
        sr.select(round_no=1, pool=list(history), history=history, h0_source={"comparable": False})


def test_extremes_and_rounding(tmp_path):
    tasks = [str(i).zfill(2) for i in range(100)]
    history = {t: [(0, int(t) / 100)] for t in tasks}
    for k, q in [(50, 0), (50, 15), (50, 50), (25, 8), (75, 23)]:
        path = tmp_path / f"policy-{k}-{q}.py"
        subprocess.run([sys.executable, str(POLICY), "--tasks", str(k), "--rotation", str(q),
                        "--output", str(path)], check=True)
        _, pick = load_policy(path)
        chosen = pick(round_no=1, pool=tasks, history=history)["selected"]
        assert chosen == tasks[:q] + tasks[::-1][:k-q]
