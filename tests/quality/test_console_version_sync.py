"""Offline experiment-to-library projection and pinned snapshot reads."""
import json
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest

from console.experiments.version_sync import publish
from console.harness import version_library, version_view
from eval.ckpt import git_state
from harnessgrad.core import snapshot


pytestmark = pytest.mark.skipif(sys.platform != "linux", reason="Linux descriptor-relative round capture")


@pytest.fixture
def study(tmp_path):
    state = tmp_path / "state"

    def record(name, values, *, node=None, overrides=None, budget=None, receipt=None):
        run = tmp_path / ("console-" + name)
        run.mkdir()
        source = {}
        if node:
            source.update(submission_sha256=node["source_sha"], filesystem={"sha256": node["filesystem_sha"]})
        meta = {"run_id": run.name, "dataset": "demo", "completion": {"status": "complete"}, "harness_source": source}
        if budget is not None:
            meta["completion"] = {"status": "early_stop", "requested_rounds": budget,
                                  "completed_rounds": len(values) - 1, "coverage_complete": True,
                                  "failed_rounds": [], **(receipt or {})}
        (run / "run_meta.json").write_text(json.dumps(meta))
        tree = run / "work"
        tree.mkdir()
        (tree / "harness.json").write_text(json.dumps({"name": "loop", "version": "1", "path": ".",
            "entrypoint": "agent.py", "backend": "cli", "install": None}))
        (tree / "config").mkdir()
        (tree / "config/settings.json").write_text('{"temperature": 0}')
        points = []
        parent = None
        for n, value in enumerate(values):
            (tree / "agent.py").write_text(f"print({value})\n")
            if not n:
                git_state.init_repo(tree)
            elif value != values[n - 1]:
                git_state.commit_state(tree, "new state")
            sha = git_state.content_sha(tree)
            saved = snapshot.write(run, n, tree, run_id=run.name, harness_sha=sha, parent_id=parent)
            parent = snapshot.load(saved)["id"]
            point = {"run_id": run.name, "round": n, "identity": {"harness_sha": sha, "agent_model": "mock"},
                     "measured_by_platform": True, "score": 0, "n_scored": 1,
                     "sampling": {"task_ids": ["t1"]}, "per_task": {"t1": 0}}
            point.update((overrides or {}).get(n, {}))
            points.append(json.dumps(point))
        (run / "curve.jsonl").write_text("\n".join(points) + "\n")
        selection = {"harness": node["ref"] if node else "loop", "dataset": "demo",
                     "rounds": len(values) - 1 if budget is None else budget,
                     "method": "noop" if len(set(values)) == 1 else "test"}
        return run, selection

    return state, record


def test_method_stop_archives_only_measured_rounds_and_changed_trees(study):
    state, record = study
    stop = record("noop", [1, 1], budget=10)
    assert publish(state, *stop, 1) == publish(state, *stop, 1)
    [root] = version_library.catalogue(state)[0]["versions"]
    assert [(m["round"], m["score"]) for m in root["measurements"]] == [(1, 0), (0, 0)]
    run, selection = record("cap", [1, 2, 2], budget=3, node=root,
                            overrides={0: {"shared_from": {"run_id": "console-noop"}}})
    selection["method"] = "raise_step_cap"
    saved = publish(state, run, selection, 3)
    parent, child = version_library.catalogue(state)[0]["versions"]
    assert child["id"] == saved["version"] and child["parent"] == parent["id"]
    assert len(parent["measurements"]) == 2
    assert [m["round"] for m in child["measurements"]] == [2, 1]


@pytest.mark.parametrize("receipt,last", [
    ({"status": "incomplete"}, {}), ({"status": "complete"}, {}),
    ({"coverage_complete": False}, {}), ({"coverage_complete": None}, {}),
    ({"failed_rounds": [2]}, {}), ({"failed_rounds": None}, {}),
    ({"completed_rounds": 2}, {}), ({"completed_rounds": True}, {}),
    ({"requested_rounds": 1}, {}), ({"requested_rounds": None}, {}),
    ({}, {"round": 2}), ({}, {"n_invalid": 1}), ({}, {"per_task": {}}),
    ({}, {"unmeasured": True}), ({}, {"harness_failed": True}),
])
def test_short_curve_requires_verified_stop_before_any_registration(study, receipt, last):
    state, record = study
    run, selection = record("short", [1, 2], budget=3, receipt=receipt, overrides={1: last})
    with pytest.raises(ValueError):
        publish(state, run, selection, 1)
    assert not version_library.catalogue(state)


def test_measured_zero_no_op_replay_and_incomplete_score(study):
    state, record = study
    run, selection = record("baseline", [1])
    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = list(pool.map(lambda _: publish(state, run, selection, 1), range(2)))
    assert a == b
    assert publish(state, *record("repeat", [1, 1]), 2) == a
    assert publish(state, *record("partial", [1], overrides={0: {"n_invalid": 1}}), 3) == a
    [library] = version_library.catalogue(state)
    [root] = library["versions"]
    assert [m["score"] for m in root["measurements"]] == [None, 0, 0, 0]
    assert root["measurements"][1]["method"] == "No-op"
    assert "measurements" not in version_library.catalogue(state, include_scores=False)[0]["versions"][0]
    assert publish(state, *record("borrowed", [1, 1], overrides={0: {"shared_from": "console-baseline"}}), 4) == a
    assert len(version_library.catalogue(state)[0]["versions"][0]["measurements"]) == 5


def test_historical_fork_reversion_and_same_library_comparison(study):
    state, record = study
    publish(state, *record("series", [1, 2, 2, 3, 1]), 1)
    [lib] = version_library.catalogue(state)
    root, child, leaf = lib["versions"]
    assert child["parent"] == root["id"] and leaf["parent"] == child["id"]
    assert [m["round"] for m in root["measurements"]] == [4, 0]
    assert [m["round"] for m in child["measurements"]] == [2, 1]
    assert root["generated"] == "initial" and child["generated"] == "method"
    assert child["method_id"] == "test"
    assert child["measurements"][0]["method_id"] == "test"
    option = next(v for v in version_library.launch_choices(state) if v["ref"] == child["ref"])
    assert option["method_id"] == child["method_id"] and option["generated"] == "method"
    assert root["display_name"] == "loop" and root["label"] == "r0 · loop"
    assert child["display_name"] == "test" and child["origin"]["round"] == 1
    assert [node["number"] for node in (root, child, leaf)] == ["v1.0", "v1.1", "v1.2"]
    fork = publish(state, *record("fork", [2, 4], node=child), 2)
    nodes = version_library.catalogue(state)[0]["versions"]
    assert len(nodes) == 4 and nodes[-1]["parent"] == child["id"]
    assert nodes[-1]["number"] == "v1.2-b" and nodes[-1]["origin"]["round"] == 1
    ids = (state, lib["id"], fork["version"])
    contents = version_view.read(*ids)
    assert contents["manifest"]["entrypoint"] == "agent.py"
    assert {f["path"] for f in contents["files"]} >= {"config/settings.json", "harness.json", "agent.py"}
    assert version_view.read(*ids, file="config/settings.json")["text"] == '{"temperature": 0}'
    diff = version_view.read(*ids, compare=leaf["id"])
    assert diff["stat"] == {"files": ["agent.py"], "added": 1, "removed": 1}
    assert "-print(3)\n+print(4)" in diff["patch"]
    with pytest.raises(ValueError):
        version_view.read(*ids, file="../version.json")
    with pytest.raises(ValueError):
        version_view.read(*ids, compare="../other")
    path, _ = version_library.resolve(state, nodes[-1]["ref"])
    (path / "agent.py").write_text("tampered")
    assert version_view.read(*ids, file="agent.py")["text"] == "print(4)\n"
    (path.parent / "snapshot.json").write_text("{}")
    with pytest.raises(ValueError):
        version_view.read(*ids)


def test_selection_keeps_actual_parent_and_rejects_wrong_source(study):
    state, record = study
    publish(state, *record("kept", [1, 2, 3], overrides={1: {"kept_round": 0}}), 1)
    root, a, b = version_library.catalogue(state)[0]["versions"]
    assert a["parent"] == b["parent"] == root["id"]
    run, selection = record("mismatch", [1], node={**root, "source_sha": "a" * 64})
    with pytest.raises(ValueError, match="Selected source"):
        publish(state, run, selection, 2)


@pytest.mark.parametrize("change", [{"checkpoint_rejected": True}, {"unmeasured": True},
                                    {"integrity_status": "unknown_interrupted_process"},
                                    {"round": 3}, {"identity": {"harness_sha": "a" * 40}}])
def test_invalid_receipts_never_publish_scores(study, change):
    state, record = study
    with pytest.raises(ValueError):
        publish(state, *record("refused", [1], overrides={0: change}), 1)
    assert not version_library.catalogue(state)


def test_record_only_public_numeric_controls(study):
    state, record = study
    identity = {"config": {"max_steps": 16, "output_limit": 2000, "some_token": "private", "context_chars": "bad"}}
    run, selection = record("controls", [1])
    curve = run / "curve.jsonl"
    point = json.loads(curve.read_text())
    point["identity"]["harness_identity"] = identity
    curve.write_text(json.dumps(point) + "\n")
    publish(state, run, selection, 1)
    [entry] = version_library.catalogue(state)[0]["versions"][0]["measurements"]
    assert entry["settings"] == {"max_steps": 16, "output_limit": 2000}
    assert "private" not in json.dumps(entry)


def test_snapshot_previews_exclude_private_files_and_binary_content(tmp_path, monkeypatch):
    tree = tmp_path / "tree"
    tree.mkdir()
    monkeypatch.setenv("TEST_FIXTURE_TOKEN", "synthetic-credential")
    (tree / ".env").write_text("private data")
    (tree / "image.bin").write_bytes(b"\0binary")
    (tree / "config.txt").write_text("test synthetic-credential\n")
    files = snapshot.collect(tree)
    diff = version_view._compare({}, files)
    assert diff["omitted"] == [".env"]
    assert "synthetic-credential" not in diff["patch"] and "private data" not in diff["patch"]
    assert "Binary files" in diff["patch"] and diff["stat"]["added"] == 1
    assert version_view._compare(files, {})["stat"]["removed"] == 1
