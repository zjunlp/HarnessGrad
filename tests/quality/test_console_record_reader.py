"""Offline record parsing/projection checks at the canonical reader boundary."""
import json

import pytest

from console.runs import record_reader as reader
from console import server


def test_public_helpers_share_canonical_owner():
    for name in ('read_json', 'read_curve', 'as_int', 'as_num', 'calls_per_task',
                 'model_in_loop', 'dir_count', 'split_id', 'pretty', 'pool_of', 'run_row'):
        assert getattr(server, name) is getattr(reader, name)


def test_curve_states_and_corruption(tmp_path):
    path = tmp_path / 'curve.jsonl'
    assert reader.read_curve(tmp_path) == ([], 'missing', 0)
    path.write_text(' \n')
    assert reader.read_curve(tmp_path) == ([], 'empty', 0)
    path.write_text('broken\n[]\nnull\n')
    assert reader.read_curve(tmp_path) == ([], 'unparseable', 3)
    path.write_bytes(b'{"score": null}\n\xff\n{"score": 0}\n')
    assert reader.read_curve(tmp_path) == ([{'score': None}, {'score': 0}], 'ok', 1)
    path.unlink()
    path.mkdir()
    assert reader.read_curve(tmp_path) == ([], 'unreadable', 0)


@pytest.mark.parametrize('content', ['[]', 'null', 'broken', '\ufffd'])
def test_non_object_json_is_unknown(tmp_path, content):
    path = tmp_path / 'run_meta.json'
    assert reader.read_json(path) == {}
    path.write_text(content)
    assert reader.read_json(path) == {}


def test_record_projection_retains_unknown_and_zero(tmp_path):
    run = tmp_path / 'rsi10-20261027T010203Z-method-valid_unseen'
    run.mkdir()
    (run / 'run_meta.json').write_text(json.dumps({'dataset': 'fixture', 'improver': {'model': 'legacy'}}))
    unknown = reader.run_row(run, {})
    assert unknown['kind'] == 'unknown'
    assert unknown['status'] == 'empty'
    assert unknown['curve_state'] == 'missing'
    assert unknown['last'] is unknown['calls'] is unknown['invalid'] is None
    points = [
        {'round': 0, 'score': None},
        {'round': 1, 'score': float('nan'), 'n_scored': 2, 'n_invalid': 0,
         'cost': {'harness_model_calls': 0}, 'side': 'eval', 'timeout': True},
    ]
    row = reader.run_row(run, {run.name: {'pid': 123}}, points, 'ok', 0)
    assert row['best'] is row['last'] is row['calls'] is row['invalid'] is None
    assert row['calls_per_task'] == 0
    assert row['model_in_loop'] is False
    assert row['pool'] == 'valid_unseen'
    assert row['status'] == 'running'
    assert row['improver'] == 'legacy'
    assert 'timeout' not in row
    points.append({'round': 2, 'score': 0, 'n_scored': 0, 'cost': {'harness_model_calls': None}})
    row = reader.run_row(run, {}, points, 'ok', 0)
    assert row['best'] == row['last'] == 0
    assert row['calls_per_task'] is row['model_in_loop'] is None


def test_train_baseline_and_recorded_progress(tmp_path):
    meta = tmp_path / 'run_meta.json'
    meta.write_text(json.dumps({'config': {'run': {'rounds': 0}}}))
    point = {'round': 0, 'side': 'train', 'score': 0}
    assert reader.run_row(tmp_path, {}, [point], 'ok', 0)['kind'] == 'eval'
    meta.write_text(json.dumps({'config': {'run': {'rounds': 2}}}))
    live_traces = tmp_path / 'progress/round-0/traces'
    live_traces.mkdir(parents=True)
    (live_traces / 'task.jsonl').touch()
    points = [point, {**point, 'round': 1, 'reused_from': 0}]
    row = reader.run_row(tmp_path, {tmp_path.name: {}}, points[:1], 'ok', 0)
    assert row['kind'] == 'study' and row['progress'] == {'round': '0', 'done': 1}
    (tmp_path / 'round1_traces/group').mkdir(parents=True)
    (tmp_path / 'round1_traces/group/task.jsonl').touch()
    assert reader.run_row(tmp_path, {}, points, 'ok', 0)['progress'] == {
        'round': '1', 'recorded': True, 'done': 1, 'reused_from': 0}


def test_live_resume_progress_separates_editing_and_evaluation(tmp_path):
    (tmp_path / "run_meta.json").write_text(json.dumps({"config": {"run": {"rounds": 3}}}))
    points = [{"round": 1, "sampling": {"policy": "all", "task_ids": ["a", "b"]}}]
    previous = tmp_path / "progress/round-1"
    previous.mkdir(parents=True)
    (previous / "a.json").write_text("{}")
    (previous / "b.json").write_text("{}")
    events = tmp_path / "events.jsonl"

    def live():
        return reader.run_row(tmp_path, {tmp_path.name: {}}, points, "ok", 0)["progress"]

    beat = {"kind": "beat", "phase": "agent", "task": "method", "round": 2}
    events.write_text("x" * 70000 + "\n" + json.dumps(beat) + '\n{"kind":')
    assert live() == {"phase": "improving", "round": "2", "rounds_total": 3,
                      "tasks_done": 0, "tasks_total": 2}
    task = {"kind": "task", "status": "start", "round": 2, "task": "private/task", "total": 4, "index": 4}
    events.write_text("\n".join(map(json.dumps, [beat, task, {**beat, "task": task["task"]}])) + "\n")
    assert live() == {"phase": "evaluating", "round": "2", "rounds_total": 3,
                      "tasks_done": 0, "tasks_total": 4}
    folder = tmp_path / "progress/round-2"
    (folder / "traces/private").mkdir(parents=True)
    (folder / "private").mkdir()
    for trial in range(3):
        (folder / f"traces/private/task.trial{trial}.jsonl").touch()
    assert live()["tasks_done"] == 0
    (folder / "private/task.json").write_text("{}")
    assert live()["tasks_done"] == 1
    assert "private" not in json.dumps(live())
    assert reader.run_row(tmp_path, {}, points, "ok", 0)["progress"] == {
        "round": "1", "done": None, "recorded": True}


def test_live_baseline_and_missing_total(tmp_path):
    events = tmp_path / "events.jsonl"
    task = {"kind": "task", "status": "start", "round": 0, "total": 100}
    events.write_text(json.dumps(task) + "\n")
    live = {tmp_path.name: {}}
    assert reader.run_row(tmp_path, live)["progress"] == {
        "round": "0", "phase": "evaluating", "tasks_done": 0, "tasks_total": 100, "rounds_total": None}
    events.write_text(json.dumps({"kind": "phase", "phase": "agent", "status": "start",
                                  "task": "method", "round": 1}) + "\n")
    assert reader.run_row(tmp_path, live)["progress"]["tasks_total"] is None
    events.write_text(events.read_text() + '{"kind":"header"}\n')
    assert reader.run_row(tmp_path, live)["progress"] is None


def test_live_progress_does_not_relabel_previous_round_or_count_trial_traces(tmp_path):
    live = {tmp_path.name: {}}
    previous = tmp_path / "progress/round-0"
    previous.mkdir(parents=True)
    (previous / "a.json").write_text("{}")
    events = tmp_path / "events.jsonl"
    events.write_text('{"kind":"header"}\n')
    points = [{"round": 0}]
    assert reader.run_row(tmp_path, live, points, "ok", 0)["progress"] is None
    events.write_text('{"kind":"beat","round":1,"task":"q","phase":"agent"}\n')
    traces = tmp_path / "progress/round-1/traces"
    traces.mkdir(parents=True)
    (traces / "q.trial1.jsonl").touch()
    assert reader.run_row(tmp_path, live, points, "ok", 0)["progress"] == {
        "round": "1", "phase": "evaluating", "tasks_done": 0, "tasks_total": None, "rounds_total": None}


def test_projection_reads_from_canonical_owner(tmp_path, monkeypatch):
    monkeypatch.setattr(reader, 'read_curve', lambda path: ([{'round': 4, 'score': 0.5}], 'ok', 0))
    monkeypatch.setattr(reader, 'read_json', lambda path: {'dataset': 'injected'})
    row = server.run_row(tmp_path, {})
    assert row['dataset'] == 'injected'
    assert row['best_round'] == 4
    assert row['last'] == 0.5


@pytest.mark.parametrize('rounds,expected', [(0, 'eval'), (2, 'study'), (None, 'unknown')])
def test_before_first_score_only_live_runs_with_a_plan_have_a_kind(tmp_path, rounds, expected):
    (tmp_path / 'run_meta.json').write_text(json.dumps({'config': {'run': {'rounds': rounds}}}))
    row = reader.run_row(tmp_path, {tmp_path.name: {'pid': 1}})
    assert row['kind'] == expected and row['best'] is None
    assert reader.run_row(tmp_path, {})['kind'] == 'unknown'


def test_early_stop_requires_explicit_matching_completion(tmp_path, monkeypatch):
    run = tmp_path / 'small'
    run.mkdir()
    monkeypatch.setattr(server, 'RUNS', tmp_path)
    monkeypatch.setattr(server, 'live_drivers', lambda: {})
    (run / 'curve.jsonl').write_text('{"round": 0}\n{"round": 1}\n')
    assert 'early_stop' not in server.api_run('small')
    completion = {'status': 'early_stop', 'requested_rounds': 3, 'completed_rounds': 1}
    (run / 'run_meta.json').write_text(json.dumps({'completion': completion}))
    assert server.api_run('small')['early_stop'] == {'completed': 1, 'requested': 3}
    completion['completed_rounds'] = 2
    (run / 'run_meta.json').write_text(json.dumps({'completion': completion}))
    assert 'early_stop' not in server.api_run('small')
