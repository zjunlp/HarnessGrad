"""Worker checkpoints for cooperative pause and explicit continuation."""
import pytest

from harnessgrad.customization.workflow import data, worker
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import Store, atomic
from test_domain_customization import fixture_config
from test_domain_main_repair import ENV


def _state(stage):
    return {'stage': stage, 'awaiting': stage, 'events': [], 'pending': None}


def _work(store, state):
    pending = state['pending']
    directory = store.root / 'jobs' / pending['id']
    assert worker.main([str(directory), pending['input_sha256']]) == 0
    return directory


def test_pause_waits_for_source_snapshot_and_resume_reuses_it(tmp_path, monkeypatch):
    store = Store(tmp_path)
    state = _state('sources')
    monkeypatch.setattr(store, 'launch', lambda *args, **options: None)
    declarations = [{'id': 'first', 'text': 'Synthetic reference A.'},
                    {'id': 'second', 'text': 'Synthetic reference B.'}]
    store.submit(state, 'sources', {'sources': declarations, 'timeout': 5}, env={}, launch=False)
    calls = []
    load = data.load_source

    def load_then_pause(declaration, **options):
        calls.append(declaration['id'])
        if declaration['id'] == 'first':
            assert Store(tmp_path).request_pause()
        return load(declaration, **options)

    monkeypatch.setattr(data, 'load_source', load_then_pause)
    paused_job = _work(store, state)
    request, result = store.poll(state, env={}, allow_relaunch=False)
    assert result['status'] == 'paused'
    assert result['progress'] == {'completed': 1, 'total': 2}
    assert 'error' not in result
    assert calls == ['first']
    assert Store(tmp_path).pause_requested()
    assert not Store(tmp_path).request_pause()
    assert not store.resume_paused(state, request, env={})
    assert (tmp_path / 'source-snapshots' / 'first.json').exists()

    store.clear_pause()
    assert store.resume_paused(state, request, env={})
    resumed_job = _work(store, state)
    assert resumed_job != paused_job
    assert read_json(paused_job / 'result.json') == result
    assert calls == ['first', 'second']
    _, result = store.poll(state, env={})
    assert result['status'] == 'completed'
    assert [source['id'] for source in result['output']['sources']] == ['first', 'second']


def test_paused_build_successor_reuses_research_and_checks_original_digest(tmp_path, monkeypatch):
    store = Store(tmp_path)
    state = _state('build')
    payload = {'role': 'build', 'context': {'planned_scenarios': [{'id': 'first'}, {'id': 'second'}]},
               'tool_policy': {'research_jobs': ['earlier']}, 'timeout': 5}
    monkeypatch.setattr(store, 'launch', lambda *args, **options: None)
    store.submit(state, 'agent', payload, env={}, launch=False)
    jid = state['pending']['id']
    assert store.request_pause()
    directory = _work(store, state)
    request, result = store.poll(state, env={})
    assert result['status'] == 'paused'
    store.clear_pause()

    atomic(directory / 'result.json', {**result, 'input_sha256': 'other-request'})
    with pytest.raises(ValueError, match='job result belongs to different inputs'):
        store.resume_paused(state, request, env={})
    assert state['pending']['id'] == jid
    atomic(directory / 'result.json', result)

    narrowed = {**payload, 'context': {'planned_scenarios': [{'id': 'second'}]}}
    assert store.resume_paused(state, request, payload=narrowed, env={})
    successor = store.checked_request(state['pending'])
    assert successor['payload']['context'] == narrowed['context']
    assert successor['payload']['tool_policy']['research_jobs'] == ['earlier', jid]
    assert state['pending']['id'] != jid


def test_explicit_reference_operation_runs_while_workflow_stays_paused(tmp_path, monkeypatch):
    store = Store(tmp_path)
    state = {**_state('sources'), 'awaiting': 'retry_reference', 'reference_retry': {'id': 'new'}}
    monkeypatch.setattr(store, 'launch', lambda *args, **options: None)
    store.request_pause()
    store.submit(state, 'sources', {'sources': [{'id': 'new', 'text': 'New synthetic reference.'}],
                                    'timeout': 5}, env={}, launch=False)
    assert store.poll(state, env={}) is None
    _work(store, state)
    request, result = store.poll(state, env={})
    assert request['payload']['explicit_reference_operation'] is True
    assert result['status'] == 'completed'
    assert result['output']['sources'][0]['id'] == 'new'
    assert store.pause_requested()


def test_append_reference_preserves_the_paused_main_retry_assignment(tmp_path, monkeypatch):
    flow = Workflow(tmp_path / 'run', env=ENV)
    flow.initialize(fixture_config(tmp_path))
    store = flow.store
    monkeypatch.setattr(store, 'launch', lambda *args, **options: None)
    state = store.read()
    state['stage'] = state['awaiting'] = 'build'
    choice = {'id': 'scenario-2'}
    context = {'planned_scenarios': [choice], 'planned_repairs': {}, 'count': 1,
               'repair': {'objective': 'Correct only the assigned case.'}}
    store.submit(state, 'agent', {'role': 'build', 'context': context, 'tool_policy': {}, 'timeout': 5},
                 env=flow.env, launch=False)
    original_job = state['pending']['id']
    assert store.request_pause()
    _work(store, state)

    flow.add_reference({'id': 'material', 'text': 'Synthetic added reference.'}, base=tmp_path)
    _work(store, store.read())
    assert flow.step() == 'build'
    assert store.pause_requested()

    flow.resume()
    assert flow.step() == 'build'
    resumed = store.checked_request(store.read()['pending'])['payload']
    assert resumed['context']['planned_scenarios'] == [choice]
    assert resumed['context']['repair'] == context['repair']
    assert resumed['tool_policy']['research_jobs'] == [original_job]
    assert 'material' in {source['id'] for source in resumed['context']['sources']}
