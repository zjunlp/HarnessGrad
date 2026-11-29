import subprocess

import pytest

from extras.lightrsi_selectors import harnessgrad_hook as hook
from harnessgrad.core import snapshot
from harnessgrad.orchestration import round_tasks


def test_git_change_uses_frozen_objects_and_reports_binary_files(tmp_path):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(tmp_path), *args], text=True).strip()

    git("init", "-q")
    (tmp_path / "actor.py").write_text("first\n")
    git("add", ".")
    parent = git("write-tree")
    (tmp_path / "actor.py").write_text("first\nsecond\n")
    (tmp_path / "binary").write_bytes(b"\0data")
    git("add", ".")
    child = git("write-tree")
    (tmp_path / "actor.py").write_text("uncommitted and out of scope\n")
    change = hook.git_change_summary(tmp_path, parent, child)
    assert change == {"from": parent, "to": child, "files": [
        {"path": "actor.py", "added": 1, "removed": 0},
        {"path": "binary", "added": None, "removed": None},
    ]}
    with pytest.raises(ValueError):
        hook.git_change_summary(tmp_path, "HEAD", child)
    with pytest.raises(subprocess.CalledProcessError):
        hook.git_change_summary(tmp_path, "1" * 40, child)


def test_source_parent_uses_reported_parent_for_siblings():
    root = {"round": 0}
    method_input = {"round": 1}
    declared = {"status": "reported_round_only", "snapshot": root}
    assert hook._source_snapshot(declared, method_input, 2) is root
    assert hook._source_snapshot({"status": "unavailable"}, root, 1) is root
    assert hook._source_snapshot({"status": "unavailable"}, method_input, 2) is None
    assert hook._source_snapshot({"status": "conflicting_reference"}, root, 1) is None


def test_behavior_lookup_is_bound_to_run_and_actual_observation():
    looked_up = []

    def behavior_at(run, task, round_no):
        looked_up.append((run, task, round_no))
        return {"steps": 3}

    tasks = ("first", "second", "unseen")
    history = {"first": [(0, 0.0), (4, 0.1)], "second": [(0, 0.0)], "unseen": []}
    scores, rounds, behavior = hook._history_fields(tasks, history, behavior_at, "local-run")
    assert scores == {"first": [0.1], "second": [0.0]}
    assert rounds == {"first": 4, "second": 0}
    assert behavior == {"first": {"steps": 3}, "second": {"steps": 3}}
    assert looked_up == [("local-run", "first", 4), ("local-run", "second", 0)]


def test_native_hook_binds_and_replays_a_random_roster(tmp_path):
    tasks = [f"example-{i}" for i in range(75)]
    root = tmp_path / "source"
    root.mkdir()
    (root / "method.py").write_text("a=0\n")
    h0 = snapshot.write(tmp_path, 0, root, run_id="test", harness_sha="a" * 40)
    (root / "method.py").write_text("a=1\n")
    snapshot.write(tmp_path, 1, root, run_id="test", harness_sha="c" * 40,
                   parent_id=snapshot.load(h0)["id"])
    point = {"run_id": "test", "round": 0, "side": "train", "measured_by_platform": True,
             "identity": {"harness_sha": "a" * 40},
             "sampling": {"task_ids": tasks, "selected_within": "train"},
             "split": {"train": tasks, "eval": []}, "per_task": {t: 0 for t in tasks}}
    path = tmp_path / "policy.py"
    path.write_text("from extras.lightrsi_selectors.harnessgrad_hook import make_policy\n"
                    "select = make_policy('A1', seed=23)\n")
    treatment, select = round_tasks.load_policy(path)
    kwargs = dict(run_id="test", round_no=1, candidate_sha="c" * 40, curve=[point],
                  method_base_round=0, treatment_sha256=treatment)
    first = round_tasks.select_round(tmp_path, select=select, **kwargs)
    assert len(set(first["selected"])) == 50
    assert first["candidate_sha"] == "c" * 40
    assert first == round_tasks.select_round(tmp_path, select=None, **kwargs)


@pytest.mark.parametrize("arm", ["A3", "A4", "A5", "A6"])
def test_model_arms_only_receive_their_fields(arm, monkeypatch):
    tasks = [f"unit/{i}" for i in range(80)]
    captured, receipts, reads, diffs = [], [], [], []

    def model(request):
        captured.append(request)
        return {"ids": tasks[:56], "budget": 56, "usage": {"input_tokens": 82}}

    def lookup(run, tid, round_no):
        reads.append((run, tid, round_no))
        return {"steps": 4, "tools": ["inspect"], "raw_trace": "never-expose-this"}

    def git_diff(repo, old, new):
        diffs.append((old, new))
        return {"from": old, "to": new, "files": [{"path": "entry.py", "added": 2, "removed": 1}]}

    monkeypatch.setattr(hook, "git_change_summary", git_diff)
    select = hook.make_policy(arm, statements={t: t for t in tasks}, choose=model, record=receipts.append,
                              behavior_at=lookup, repository="study-checkout")
    base, source, new = "a" * 40, "b" * 40, "c" * 40
    selected = select(round_no=3, pool=tasks, history={t: [(0, 0.2), (2, 0.0)] for t in tasks},
                      history_evidence={}, h0_source={}, method_base={"round": 2, "harness_sha": base},
                      source_parent={"status": "reported_hash_matched", "snapshot": {"round": 0, "harness_sha": source}},
                      candidate={"run_id": "fixture", "harness_sha": new, "files": {"private": "not-for-model"}})
    assert len(selected) == (56 if arm in ("A4", "A6") else 50)
    assert len(captured) == len(receipts) == 1
    request = captured[0]
    assert "arm" not in request and "round" not in request
    assert all(t["last_score"] == 0 and t["last_round"] == 2 for t in request["tasks"])
    rich = arm in ("A5", "A6")
    assert ("change" in request) == rich
    assert ("steps" in request["tasks"][0]) == rich
    assert "never-expose-this" not in str(request) and "not-for-model" not in str(request)
    assert diffs == ([(source, new)] if rich else [])
    assert len(reads) == (len(tasks) if rich else 0)
    assert receipts[0]["candidate_sha"] == new and receipts[0]["usage"] == {"input_tokens": 82}


def test_invalid_model_answer_keeps_usage_without_selecting_tasks():
    records = []
    select = hook.make_policy("A3", statements={"item": "demo"}, record=records.append,
                              choose=lambda _: {"ids": [], "usage": {"output_tokens": 3}})
    with pytest.raises(hook.NoUsableIDs):
        select(round_no=1, pool=["item"], history={"item": []}, history_evidence={}, h0_source={},
               method_base={"round": 0}, source_parent={"status": "unavailable"},
               candidate={"run_id": "test", "harness_sha": "c" * 40})
    assert len(records) == 1 and records[0]["status"] == "invalid_selection"
    assert records[0]["usage"] == {"output_tokens": 3} and "selected" not in records[0]
