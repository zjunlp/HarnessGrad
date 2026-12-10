"""Exercise explicit recovery decisions and an evaluation's pinned implementation."""
import pytest

from harnessgrad.customization.workflow import worker
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import fixture_config
from test_domain_recovery import decision


def _initialize(tmp_path, monkeypatch, **options):
    config = fixture_config(tmp_path)
    config['sources'].extend(options.get('sources', []))
    if batch_size := options.get('batch_size'):
        config['data']['batch_size'] = batch_size
    flow = Workflow(tmp_path / 'run', env={'HG_PLUGIN_CATALOG_OFFLINE': '1',
                                          'HG_PLUGIN_LIBRARY': str(tmp_path / 'plugins')})
    flow.initialize(config)
    monkeypatch.setattr(flow.store, 'launch', lambda *args, **kwargs: None)
    return flow


def _complete(flow, state, *, status='completed', **receipt):
    pending = state['pending']
    directory = flow.store.root / 'jobs' / pending['id']
    atomic(directory / 'result.json', {**receipt, 'status': status, 'input_sha256': pending['input_sha256']})


def _run_worker(flow):
    pending = flow.store.read()['pending']
    directory = flow.store.root / 'jobs' / pending['id']
    assert worker.main([str(directory), pending['input_sha256']]) == 0
    return flow.store.result(pending['id'])


def test_reference_retry_and_research_have_separate_exact_scopes(tmp_path, monkeypatch):
    declared = [{'id': f'manual-{i}', 'path': str(tmp_path / f'manual-{i}.txt')} for i in range(2)]
    flow = _initialize(tmp_path, monkeypatch, sources=declared, batch_size=1)
    state = flow.store.read()
    state['source_failures'] = [{'id': row['id'], 'reason': 'unavailable_local'} for row in declared]
    scenarios = [{'id': sid, 'description': name, 'purpose': purpose, 'family': name, 'capability': name}
                 for sid, name, purpose in [('scenario-1', 'tide', 'train'), ('scenario-2', 'wave', 'validation')]]
    state['data_plan'] = {'scenarios': scenarios, 'counts': {'train': 1, 'validation': 1},
                          'batches': [['scenario-1'], ['scenario-2']]}
    flow._consume_planned_build(state, {'reply': {'needs_sources': 'Need observations.'}}, scenarios, 'build')
    assert state['stage'] == 'plan'
    assert 'retry' not in flow._main_context(state)['allowed_actions']
    with pytest.raises(ValueError, match='available recovery IDs'):
        flow._decide(state, decision('retry_references', source_ids=['undeclared']))
    with pytest.raises(ValueError, match='batch_size'):
        flow._decide(state, decision('research_scenarios', scenario_ids=['scenario-1', 'scenario-2']))

    (tmp_path / 'manual-1.txt').write_text('Required observation.', encoding='utf-8')
    flow._decide(state, decision('retry_references', source_ids=['manual-1']), launch_retries=False)
    passed_to_loader = flow.store.checked_request(state['pending'])['payload']
    assert [row['id'] for row in passed_to_loader['sources']] == ['manual-1']
    assert 'explicit_reference_operation' not in passed_to_loader
    flow.store.request_pause()
    assert flow.step() == 'paused'
    flow.resume()
    assert _run_worker(flow)['status'] == 'completed'
    assert flow.step() == 'plan'
    state = flow.store.read()
    assert [row['id'] for row in state['sources']] == ['manual-1']
    assert state['source_failures'] == [{'id': 'manual-0', 'reason': 'unavailable_local'}]
    assert state['failed_operation']['diagnostics']['planned_source_gap']
    assert all(entry['repair']['phase'] == 'sources' for entry in state['planned_work'].values())
    assert flow._main_context(state)['research_recovery']['scenario_ids'] == ['scenario-1', 'scenario-2']

    objective = 'Find a public tide table for the second scenario.'
    flow._decide(state, decision('research_scenarios', scenario_ids=['scenario-2'], objective=objective))
    flow._dispatch(state)
    payload = flow.store.checked_request(state['pending'])['payload']
    assert payload['role'] == 'build'
    assert [row['id'] for row in payload['context']['planned_scenarios']] == ['scenario-2']
    assert payload['context']['objective'] == objective
    assert state['planned_work']['scenario-1']['repair']['phase'] == 'sources'


def test_planner_retry_receives_latest_added_reference(tmp_path, monkeypatch):
    flow = _initialize(tmp_path, monkeypatch)
    state = flow.store.read()
    state['stage'] = 'plan_data'
    flow._dispatch(state)
    _complete(flow, state, status='failed', error='Synthetic planner transport failure.')
    assert flow.step() == 'plan'
    flow.add_reference({'id': 'supplement', 'text': 'An observation supplied after planning.'}, base=tmp_path)
    assert _run_worker(flow)['status'] == 'completed'
    assert flow.step() == 'plan'
    state = flow.store.read()
    flow._decide(state, decision('retry'), launch_retries=False)
    context = flow.store.checked_request(state['pending'])['payload']['context']
    assert [source['id'] for source in context['sources']] == ['supplement']


def test_interrupted_reference_reload_keeps_already_saved_material(tmp_path, monkeypatch):
    declared = [{'id': name, 'text': f'Reference {name}.'} for name in ('saved', 'interrupted')]
    flow = _initialize(tmp_path, monkeypatch, sources=declared)
    state = flow.store.read()
    state['stage'] = state['awaiting'] = 'plan'
    state['source_failures'] = [{'id': row['id'], 'reason': 'reference_job_failed'} for row in declared]
    flow._decide(state, decision('retry_references', source_ids=['saved', 'interrupted']), launch_retries=False)
    archived = {'id': 'saved', 'text': 'Reference saved.'}
    atomic(flow.store.root / 'source-snapshots' / 'saved.json', archived)
    _complete(flow, state, status='interrupted')
    assert flow.step() == 'plan'
    state = flow.store.read()
    assert state['sources'] == [archived]
    assert [row['id'] for row in state['source_failures']] == ['interrupted']


@pytest.mark.parametrize('kind', ['measure', 'check_scorers'])
@pytest.mark.parametrize('phase', ['queued', 'started', 'result_saved'])
def test_pending_evaluation_pins_implementation_before_any_observation(tmp_path, monkeypatch, kind, phase):
    flow = _initialize(tmp_path, monkeypatch)
    state = flow.store.read()
    state['stage'] = state['awaiting'] = 'train' if kind == 'measure' else 'check_scorers'
    flow.store.submit(state, kind, {}, env=flow.env, launch=False)
    pending = state['pending']
    if phase != 'queued':
        atomic(flow.store.root / 'jobs' / pending['id'] / 'started.json', {'process': None})
    if phase == 'result_saved':
        _complete(flow, state, output={})
    original = flow.store.read()['implementation_sha256']
    flow.implementation = '1' * 64
    assert not (flow.store.root / 'observations').exists()
    with pytest.raises(ValueError, match='implementation changed while an evaluation job was pending'):
        flow.resume()
    final = flow.store.read()
    assert final['implementation_sha256'] == original
    assert final['pending'] == pending


def test_old_evaluation_result_cannot_be_consumed_after_incorrect_upgrade(tmp_path, monkeypatch):
    flow = _initialize(tmp_path, monkeypatch)
    state = flow.store.read()
    state['stage'] = state['awaiting'] = 'train'
    flow.store.submit(state, 'measure', {}, env=flow.env, launch=False)
    _complete(flow, state, output={'measurements': {'submitted': []}})
    flow.implementation = state['implementation_sha256'] = '1' * 64
    flow.store.save(state)
    with pytest.raises(ValueError, match='pending evaluation belongs to a different execution implementation'):
        flow.step()
    final = flow.store.read()
    assert final['pending'] == state['pending']
    assert not final['train_measurements']
