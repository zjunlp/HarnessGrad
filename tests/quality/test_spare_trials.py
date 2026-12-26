"""Synthetic task calls only. Exercise scheduling through the measurement boundary."""
from __future__ import annotations

import json
from threading import Barrier, Event, Lock
from types import SimpleNamespace

import pytest

from eval.observe import trial_dispatch
from eval.run import runner, spare_trials


def _run(tmp_path, monkeypatch, action, *, tasks=('t',), jobs=4, trials=4, **kwargs):
    monkeypatch.setattr(runner, 'snapshot', lambda *_: {})
    task_list = [{'task_id': t, 'goal': 'authored'} for t in tasks]
    def call(repo, task, **kw):
        n = int(kw['trial_id'].split('trial-')[-1])
        assert kw['run_seed'] == '42'
        trial_dispatch.mark('dispatched')
        extra = action(task['task_id'], n) or {}
        return {'task_id': task['task_id'], 'exit_code': 0, 'stderr': '', 'answer': str(n),
                'trace': json.dumps({'usage': {'input_tokens': n, 'output_tokens': n, 'calls': 1}}),
                'verdict': {'kind': 'command', 'passed': n == 4, 'score': n / 4,
                            'scorer_isolation_class': 'actor-workdir'}, **extra}
    monkeypatch.setattr(runner, 'run_one', call)
    return runner._evaluate(tmp_path, task_list, {}, jobs=jobs, trials=trials, run_seed='42',
                            envs={t: {'kind': 'files', 'network': 'none'} for t in tasks},
                            verifiers={t: {'kind': 'command', 'argv': ['synthetic'],
                                           'result_contract': {'version': 1, 'require_exit_zero': True,
                                                               'score_range': [0, 1]}} for t in tasks},
                            persist_trial_report=False, **kwargs)


def test_reorders_results_and_costs_before_publication(tmp_path, monkeypatch):
    monkeypatch.delenv('HG_TRIAL_PARALLELISM', raising=False)
    baseline = _run(tmp_path, monkeypatch, lambda *_: None)
    assert 'trial_parallelism' not in baseline['actor_execution']
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '4')
    together = Barrier(4)
    gates = [Event() for _ in range(5)]
    gates[-1].set()
    order = []

    def reverse(tid, n):
        together.wait(timeout=5)
        assert gates[n].wait(5)
        order.append(n)
        gates[n-1].set()

    result = _run(tmp_path, monkeypatch, reverse, progress_dir=tmp_path / 'output')
    assert order == [4, 3, 2, 1]
    assert result['per_task_trials']['t'] == [.25, .50, .75, 1]
    assert result['actor_execution'].pop('trial_parallelism') == dict(limit=4, max_wave=4, after_stop=0)
    for key in ('per_task', 'traces', 'per_task_trials', 'tokens', 'actor_execution', 'invalid', 'verdicts'):
        assert result[key] == baseline[key]
    saved = json.loads((tmp_path / 'output/progress/round-0/t.json').read_bytes())
    assert [u['input_tokens'] for u in saved['trial_usage']] == [1, 2, 3, 4]


def test_invalid_wave_does_not_start_next_or_hide_cost(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')
    calls = []
    def bad(tid, n):
        calls.append(n)
        if n == 1:
            return {'invalid': {'stage': 'authored failure'}}
    result = _run(tmp_path, monkeypatch, bad)
    assert sorted(calls) == [1, 2]
    assert not result['per_task'] and result['invalid']['t']['stage'] == 'authored failure'
    assert result['actor_execution']['trials'] == dict(dispatched=2, not_dispatched=2, unknown=0)
    assert result['actor_execution']['trial_parallelism']['after_stop'] == 1
    assert result['tokens']['input_reported'] == 3


def test_only_idle_slots_can_be_borrowed(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '4')
    lock = Lock()
    live = peak = 0
    started = []
    group = Barrier(3)
    last = Barrier(3)
    freed = Event()
    track = spare_trials.Capacity.track
    def observe(self, fn):
        inner = track(self, fn)
        def tracked(i, task):
            result = inner(i, task)
            if self._free == 2:
                freed.set()
            return result
        return tracked
    monkeypatch.setattr(spare_trials.Capacity, 'track', observe)

    def task(k, n):
        nonlocal live, peak
        with lock:
            live += 1
            peak = max(peak, live)
            started.append((k, n))
        if n == 1:
            group.wait(timeout=5)
        if k == 'slow':
            if n == 1:
                assert freed.wait(5)
            else:
                last.wait(timeout=5)
        with lock:
            live -= 1
    report = _run(tmp_path, monkeypatch, task, tasks=('a', 'b', 'slow'), jobs=3)
    assert peak == 3 and len(set(started)) == len(started) == 12
    assert report['actor_execution']['trial_parallelism']['max_wave'] == 3


def test_trial_exception_joins_other_workers(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')
    gate = Barrier(2)
    closed = Event()
    def raises(tid, n):
        gate.wait(timeout=5)
        if n == 1:
            raise RuntimeError('synthetic stop')
        closed.set()
    with pytest.raises(RuntimeError, match='synthetic stop'):
        _run(tmp_path, monkeypatch, raises)
    assert closed.is_set()


def test_unsupported_protocols_and_global_slot_budget_stay_serial(monkeypatch):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')
    options = dict(trials=4, task_count=5, sandbox=True, private_paths=(), visual_evidence=False,
                   authorization=None)
    args = dict(task_budget=None, executor=None, repeated=False)
    for change in ({'task_budget': object()}, {'executor': object()}, {'repeated': True}):
        assert spare_trials.configure(SimpleNamespace(**options), 9, **(args | change)) is None
    for change in ({'sandbox': False}, {'private_paths': ('dir',)}, {'visual_evidence': True},
                   {'authorization': object()}):
        assert spare_trials.configure(SimpleNamespace(**(options | change)), 9, **args) is None
    monkeypatch.setattr(spare_trials.slots, 'current', lambda: object())
    assert spare_trials.configure(SimpleNamespace(**options), 9, **args) is None
    env = {'kind': 'files', 'network': 'none'}
    spec = {'kind': 'command'}
    assert spare_trials.independent({'files': []}, env, spec)
    assert not spare_trials.independent({'workers': []}, env, spec)
    assert not spare_trials.independent({}, dict(env, services=[]), spec)
    assert not spare_trials.independent({}, env, dict(spec, judge={}))


@pytest.mark.parametrize('raw', ['0', '-1', '65', 'all', ''])
def test_invalid_limit_fails_before_launch(tmp_path, monkeypatch, raw):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', raw)
    with pytest.raises(ValueError, match='HG_TRIAL_PARALLELISM'):
        _run(tmp_path, monkeypatch, lambda *_: pytest.fail('unexpected launch'))


@pytest.mark.parametrize('failed,earlier_invalid', [(1, False), (2, True), (2, False)])
def test_raised_wave_keeps_known_usage_without_publishing_scores(
        tmp_path, monkeypatch, failed, earlier_invalid):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')
    calls = []
    failure = OSError('synthetic error')
    def action(_, n):
        calls.append(n)
        if n == failed:
            raise failure
        if earlier_invalid:
            return {'invalid': {'stage': 'first rejection'}}

    with pytest.raises(OSError) as exc:
        _run(tmp_path, monkeypatch, action, progress_dir=tmp_path / 'out')
    assert exc.value is failure and sorted(calls) == [1, 2]
    saved = json.loads((tmp_path / 'out/progress/round-0/t.json').read_bytes())
    assert saved['invalid']['stage'] == ('first rejection' if earlier_invalid else 'trial execution')
    assert 'score' not in saved and not saved.get('complete')
    assert [u and u['input_tokens'] for u in saved['trial_usage']] == [
        None if i == failed else i for i in (1, 2)]


def test_wrapper_on_serial_entrypoint_is_never_bypassed(tmp_path, monkeypatch):
    from eval.run.trial_worker import TaskTrialWorker
    called = []
    original = TaskTrialWorker.run_one_trial
    def hook(self, plan, inputs, journal, state, trial):
        called.append(trial)
        return original(self, plan, inputs, journal, state, trial)

    monkeypatch.setattr(TaskTrialWorker, 'run_one_trial', hook)
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '4')
    report = _run(tmp_path, monkeypatch, lambda *_: None)
    assert called == [0, 1, 2, 3]
    assert report['actor_execution']['trial_parallelism']['max_wave'] == 1


def test_startup_stop_keeps_inflight_usage_and_prevents_another_wave(tmp_path, monkeypatch):
    monkeypatch.setenv("HG_TRIAL_PARALLELISM", "2")
    started, stopped = Event(), Event()
    stop = spare_trials.Capacity.stop

    def signal_stop(capacity):
        stop(capacity)
        stopped.set()

    monkeypatch.setattr(spare_trials.Capacity, "stop", signal_stop)

    def actor(tid, trial):
        # A frees a worker for C. B completes the two startup failures only
        # after C has dispatched, and C returns only after the global stop.
        if tid == "c":
            assert trial == 1
            started.set()
            assert stopped.wait(5)
            return {}  # The fixture reports one input token and one model call.
        if tid == "b":
            assert started.wait(5)
        return {"exit_code": 1, "stderr": "synthetic startup failure", "trace": "",
                "verdict": {"passed": False, "score": 0, "scorer_isolation_class": "actor-workdir"}}

    result = _run(tmp_path, monkeypatch, actor, tasks=("a", "b", "c"), jobs=2, trials=4)
    assert result["startup_failure"]
    assert "c" not in result["per_task"] and "c" not in result["per_task_trials"]
    assert result["tokens"]["input_reported"] == 1
    execution = result["actor_execution"]
    assert execution["trials"] == {"dispatched": 9, "not_dispatched": 3, "unknown": 0}
    assert execution["usage"]["input_reported"] == execution["usage"]["calls_reported"] == 1


def test_error_in_later_wave_preserves_prior_usage_once(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')
    failure = RuntimeError('synthetic provider failure')
    failure.trial_evidence_result = {'trace': json.dumps({'usage': {
        'input_tokens': 30, 'output_tokens': 3, 'calls': 1}})}

    def action(_, n):
        if n == 3:
            raise failure

    with pytest.raises(RuntimeError) as caught:
        _run(tmp_path, monkeypatch, action, progress_dir=tmp_path / 'out')
    assert caught.value is failure
    saved = json.loads((tmp_path / 'out/progress/round-0/t.json').read_bytes())
    assert [u['input_tokens'] for u in saved['trial_usage']] == [1, 2, 30, 4]
    assert 'score' not in saved


def test_discarded_trial_missing_usage_is_unknown(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')

    def action(_, n):
        if n == 1:
            return {'invalid': {'stage': 'check'}}
        return {'trace': ''}

    result = _run(tmp_path, monkeypatch, action, progress_dir=tmp_path / 'out')
    assert result['actor_execution']['usage']['input'] is None
    assert result['actor_execution']['usage']['input_reported'] == 1
    assert result['tokens']['scope'] == 'partial' and not result['per_task']
    p = json.loads((tmp_path / 'out/progress/round-0/t.json').read_bytes())
    assert p['trial_usage'][1] is None and len(p['trial_usage']) == 2
