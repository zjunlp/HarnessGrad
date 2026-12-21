"""Private data is unnecessary for reproducing the protocol boundaries."""

import json
import shutil
from copy import deepcopy

import pytest
from test_candidate_round_tasks import inputs  # noqa: F401
from test_editor_binding import DEFAULTS

from extras.lightrsi.rank import rank
from extras.lightrsi_selectors import adaptive_rollout_allocation as policy
from harnessgrad.entrypoints.run_parser import parse_run_args
from harnessgrad.execution.parent_editor import verify_submission
from harnessgrad.orchestration.round_tasks import select_round
from methods.lightrsi.ua import batch, probes


def test_engdesign_allocation():
    pool = [f"case-{i}" for i in range(61)]
    history = {t: [(0, 0)] for t in pool}
    selected = policy.select(round_no=1, pool=pool, history=history)
    assert len(set(selected["selected"])) == 31
    strata = list(selected["strata"].values())
    assert strata.count("rotation") == 16
    assert strata.count("gittins") == 15


def test_selector_only_prior(inputs):  # noqa: F811
    before = deepcopy(inputs["curve"])
    kwargs = dict(**inputs, method_base_round=0, select=policy.select)
    with pytest.raises(ValueError, match="invalid judgments"):
        select_round(**kwargs, missing_h0="zero")
    inputs["curve"][0]["invalid"] = {"gamma": {"stage": "check"}}
    with pytest.raises(ValueError, match="measured H0"):
        select_round(**kwargs)
    receipt = select_round(**kwargs, missing_h0="zero")
    assert receipt["h0_source"]["missing_for_selection"] == ["gamma"]
    assert inputs["curve"][0]["per_task"] == before[0]["per_task"]
    with pytest.raises(ValueError, match="conflicts"):
        select_round(**kwargs)


def point(n, parent, scores):
    return {
        "run_id": "training",
        "side": "train",
        "round": n,
        "measured_by_platform": True,
        "score_kind": "training",
        "method_reported": {"dgm_parent": parent},
        "per_task": scores,
    }


def test_readout_follows_actual_branch_and_earliest_tie():
    rows = [
        point(0, None, {"a": 0, "b": 0}),
        point(1, 0, {"a": 1}),
        point(2, 0, {"b": 1, "outside": 1}),
        point(3, 1, {"b": 1}),
        point(4, 2, {"a": 1}),
    ]
    rows[2]["invalid"] = {"a": "ungraded"}
    rows[4]["cached_tasks"] = ["a"]
    got = rank(rows)
    assert got["selected_round"] == 3
    assert [t["estimate"] for t in got["history"]] == [0, 0.5, 0.5, 1, 0.5]
    assert rank(rows[:3])["selected_round"] == 1
    rows[2]["method_reported"]["update_accumulation"] = {"parent": 1}
    with pytest.raises(ValueError, match="parent"):
        rank(rows)
    rows[2]["side"] = "eval"
    with pytest.raises(ValueError, match="training"):
        rank(rows)


@pytest.mark.parametrize(
    "flags",
    [
        ["--lightrsi", "both", "--rounds", "0"],
        ["--lightrsi", "ua", "--no-sandbox"],
        ["--lightrsi", "ara", "--side", "eval"],
        ["--lightrsi", "ara", "--round-task-selector", "other.py"],
        ["--lightrsi-missing-h0", "zero"],
    ],
)
def test_bad_flags(flags):
    with pytest.raises(SystemExit):
        parse_run_args(flags, DEFAULTS)


@pytest.mark.skipif(not shutil.which("bwrap"), reason="requires Linux sandbox")
def test_probes_isolated_and_study_exit_codes(tmp_path, monkeypatch):
    monkeypatch.setenv("HG_AGENT_API_KEY", "synthetic")
    (tmp_path / "marker").write_text("before")
    assert (
        probes.run(
            tmp_path,
            {
                "code": """import os, pathlib
assert 'HG_AGENT_API_KEY' not in os.environ
try: pathlib.Path('marker').write_text('after')
except OSError: pass
else: assert False
"""
            },
        )["status"]
        == "pass"
    )
    assert (tmp_path / "marker").read_text() == "before"
    for code, expected in [
        ("assert False", "fail"),
        ("raise RuntimeError()", "fail"),
        ("raise SystemExit(1)", "fail"),
        ("import absent_lightrsi_fixture", "test_invalid"),
        ("raise FileNotFoundError()", "test_invalid"),
        ("bad syntax !", "test_invalid"),
    ]:
        assert probes.run(tmp_path, {"code": code})["status"] == expected


def test_rejected_edit_does_not_change_working_copy(tmp_path):
    parent = tmp_path / "parent"
    parent.mkdir()
    (parent / "x").write_text("0")

    class Files:
        _NOT_HARNESS = frozenset()
        _is_harness_file = staticmethod(lambda rel: True)
        candidate_edits = staticmethod(
            lambda new, old, changed: [(n, (new / n).read_text()) for n in changed]
        )

    audit = []
    seen = []

    def propose(tree, prompt):
        assert "editor_call" not in prompt
        seen.append((tree / "x").read_text())
        index = len(seen)
        artifact = {
            "behavior_id": str(index),
            "target_check": {"name": str(index), "code": "fixture"},
            "normal_checks": [{"name": "keep", "code": "fixture"}],
            "needs_environment": index == 3,
        }
        return {
            "files": [str(index)],
            "artifacts": {"item.json": json.dumps(artifact)},
            "execution": {"call": index},
        }

    def apply(current, trial, edits):
        shutil.copytree(current, trial)
        (trial / "x").write_text(edits[0])
        return True, ["x"], ""

    def check(tree, c):
        value = int((tree / "x").read_text())
        ok = c["name"] == "keep" or int(c["name"]) <= value
        if value == 2 and c["name"] == "1":
            ok = False
        return {"status": "pass" if ok else "fail"}

    result = batch.accumulate(
        parent=parent,
        ask=propose,
        apply_edits=apply,
        check=check,
        cli=Files,
        workspace=tmp_path,
        audit=audit.append,
    )
    assert seen == ["0", "1", "1"]
    assert result["files"] == [("x", "3")] and (parent / "x").read_text() == "0"
    assert audit[0]["accepted"] == [1, 3]
    assert audit[0]["attempts"][1]["failed"] == [["retained", "1", "fail"]]


def test_receipts_cannot_cross_siblings():
    records = [
        {
            "call": i,
            "selection_method": "dgm",
            "parent_round": 0,
            "editor_round": 0,
            "editor_sha": "frozen",
            "patch_base_sha": "frozen",
            "status": "edited",
            "item_sha256": "check",
            "depth": i,
            "previous_call": None if i == 1 else 1,
        }
        for i in [1, 2]
    ]
    report = {
        "dgm_parent": 0,
        "editor_execution": records[1],
        "update_accumulation": {
            "parent": 0,
            "accepted": [1, 2],
            "submitted": 2,
            "attempts": [
                {"attempt": 1, "outcome": "accepted", "editor_call": 1},
                {"attempt": 2, "outcome": "accepted", "editor_call": 2},
            ],
        },
    }
    step = {"method_reported": report}
    verify_submission([step], changed=True, records=records, method="dgm")
    records[1]["previous_call"] = None
    with pytest.raises(ValueError, match="changed its parent"):
        verify_submission([step], changed=True, records=records, method="dgm")
