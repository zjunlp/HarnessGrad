"""Distinguish planned trial slots from backend dispatch and provider model calls."""
import copy
from types import SimpleNamespace

from eval.run import runner
from eval.run.evaluation_plan import TaskRefusal
from harnessgrad.evidence_reports.run_summary import cost_totals
from harnessgrad.experiment.records import _cost_of
from harnessgrad.loops.mode_a import _trials_of


def harness(tmp_path):
    (tmp_path / 'harness.json').write_text('{"name":"authored","entrypoint":"agent.py"}')
    (tmp_path / 'agent.py').write_text("""
import json, sys
from pathlib import Path
work = Path(sys.argv[sys.argv.index('--workdir')+1])
(work / 'trace.jsonl').write_text(json.dumps({'usage': {'input_tokens':3, 'output_tokens':1, 'calls':1}}))
""")
    return tmp_path


def test_mixed_and_full_cache_count_dispatches_not_planned_slots(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    admit = runner.evaluation_plan.admit_before_cache
    def fixture_admission(repo, task, *args, **kwargs):
        if task['task_id'] == 'refused':
            return TaskRefusal({'stage':'fixture', 'detail':'before dispatch'}), None
        return admit(repo, task, *args, **kwargs)

    monkeypatch.setattr(runner.evaluation_plan, 'admit_before_cache', fixture_admission)
    cache, points = {}, []
    for number, ids in enumerate((['a'], ['a','b','refused'], ['a','b'])):
        tasks = [{'task_id': tid, 'goal':'authored fixture', 'inputs':[]} for tid in ids]
        result = runner.evaluate(repo, tasks, {}, cache=cache, harness_sha='same', round_no=number,
                                 trials=2, jobs=2, sandbox=False, persist_trial_report=False)
        points.append({'round':number, 'cached_tasks':result['cached_tasks'],
                       'cost':_cost_of(result, _trials_of(result,len(ids)), 0)})
    # Keep the historical field, which counts planned task entries in these rounds.
    assert [p['cost']['evaluation_trials'] for p in points] == [1,3,2]
    for point, task_counts, trial_counts, calls in zip(points, ((1,0),(1,2),(0,2)), ((2,0),(2,4),(0,4)), (2,2,0)):
        execution = point['cost']['actor_execution']
        assert execution['tasks'] == dict(dispatched=task_counts[0], not_dispatched=task_counts[1], unknown=0)
        assert execution['trials'] == dict(dispatched=trial_counts[0], not_dispatched=trial_counts[1], unknown=0)
        assert execution['usage']['calls'] == calls
    summary = cost_totals(points, 'train', [])
    assert (summary['tokens'], summary['calls']) == (16,4)
    assert summary['actor_execution']['trials'] == dict(dispatched=4, not_dispatched=8, unknown=0)
    assert summary['actor_execution']['tasks'] == dict(dispatched=2, not_dispatched=4, unknown=0)
    assert summary['actor_execution']['points_without_receipts'] == 0
    assert summary['actor_execution']['total_dispatched_trials'] == 4
    assert summary['actor_execution']['total_dispatched_tasks'] == 2

    legacy = copy.deepcopy(points)
    del legacy[1]['cost']['actor_execution']
    old = cost_totals(legacy, 'train', [])
    assert old['tokens'] is None and old['actor_execution']['points_without_receipts'] == 1
    assert old['actor_execution']['total_dispatched_trials'] is None
    assert old['cost_provenance']['reported_lower_bounds']['tokens'] == 8


def test_budget_refusal_inside_run_one_never_dispatches_actor(tmp_path, monkeypatch):
    repo = harness(tmp_path)
    budget = SimpleNamespace(split='train', binding=SimpleNamespace(ledger_path=tmp_path/'unused', counters=lambda: {}),
                             admission_stop=lambda: {'reason':'authored_stop'})
    monkeypatch.setattr(runner.evaluation_plan, 'admit_before_cache', lambda *a, **kw: (None,None))
    tasks = [{'task_id': tid,'goal':'authored fixture','inputs':[]} for tid in ('a','b')]
    result = runner.evaluate(repo, tasks, {}, cache={}, harness_sha='same', round_no=1, trials=2, jobs=1,
                             sandbox=True, envs={t['task_id']:{'kind':'files','network':'none'} for t in tasks},
                             task_budget_context=budget, persist_trial_report=False)
    assert result['task_budget_stop']['tasks']['a']['reason'] == 'authored_stop'
    assert result['invalid']['b']['stage'] == 'task budget'
    cost = _cost_of(result, _trials_of(result,len(tasks)), 0)
    assert cost['evaluation_trials'] == 2
    execution = cost['actor_execution']
    assert execution['trials'] == dict(dispatched=0,not_dispatched=4,unknown=0)
    assert execution['usage']['calls'] == 0


def test_unobserved_worker_trial_keeps_confirmed_lower_bound_only():
    from eval.observe import trial_dispatch
    rows = {'a':[{'status':'dispatched','usage':{'input_tokens':5,'output_tokens':4,'calls':2}}],
            'b':[{'status':'unknown','usage':{'input_tokens':77,'output_tokens':10,'calls':13}}]}
    receipt = trial_dispatch.receipt({'a':{},'b':{}}, rows, 2)
    assert receipt['trials'] == dict(dispatched=1,not_dispatched=2,unknown=1)
    point = {'round':1,'cost':{'evaluation_trials':2,'actor_execution':receipt,
             'harness_tokens_lower_bound':999, 'harness_model_calls_lower_bound':999}}
    summary = cost_totals([point], 'train', [])
    assert summary['tokens'] is None and summary['calls'] is None
    assert summary['actor_execution']['total_dispatched_trials'] is None
    assert summary['cost_provenance']['reported_lower_bounds'] == {'calls':2, 'tokens':9}


def test_reported_method_bound_is_counted_once_for_siblings():
    cost = {"method_generation_tokens": None, "method_generation_tokens_lower_bound": 9,
            "harness_tokens": 4, "method_spend_source": "method_attempts_ledger",
            "method_usage_submission_steps": 2}
    rows = [{"round": i, "step_index": i, "run_id": "r", "cost": dict(cost)} for i in (1, 2)]
    one = cost_totals(rows[:1], "train", [])
    assert one["tokens"] is None and one["cost_provenance"]["reported_lower_bounds"]["tokens"] == 13
    two = cost_totals(rows, "train", [])
    assert two["tokens"] is None and two["cost_provenance"]["reported_lower_bounds"]["tokens"] == 17
    assert rows[1]["cost"] == cost
