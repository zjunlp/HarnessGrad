"""Offline checks for pausing, result delivery, and public activity labels."""

import threading

import pytest

from harnessgrad.customization.workflow import timeline
from harnessgrad.customization.workflow.runs import Workflow


def _job(job_id, status):
    return {'id': job_id, 'kind': 'search', 'parent': 'main', 'status': status, 'inputs': {}}


def _flow(run_root, monkeypatch, *jobs):
    flow = Workflow(run_root, env={})
    flow.store.save({
        'runner': 'pi', 'stage': 'plan', 'main_session': 'main-session', 'events': [],
        'work': {entry['id']: entry for entry in jobs},
    })
    monkeypatch.setattr(flow, '_check_binding', lambda _state: None)
    return flow


def test_only_completed_or_failed_jobs_are_delivered_as_results(tmp_path, monkeypatch):
    flow = _flow(tmp_path, monkeypatch, _job('paused', 'paused'),
                 _job('done', 'completed'), _job('error', 'failed'))
    assert flow.jobs._next_results('main', set()) == ['done', 'error']
    assert flow.jobs._next_results('main', {'done', 'error'}) == []


def test_active_step_requeues_interrupted_jobs_before_calling_the_agent(tmp_path, monkeypatch):
    flow = _flow(tmp_path, monkeypatch, _job('paused', 'paused'), _job('interrupted', 'running'),
                 _job('done', 'completed'), _job('error', 'failed'))
    launched = []

    def launch(job_id):
        assert flow.store.read()['work'][job_id]['status'] == 'queued'
        launched.append(job_id)

    def finish(_entry, role):
        assert role == 'main'
        assert sorted(launched) == ['interrupted', 'paused']
        with flow.change() as state:
            state['stage'] = 'frozen'

    monkeypatch.setattr(flow.jobs, 'launch', launch)
    monkeypatch.setattr(flow.jobs, 'agent', finish)
    assert flow.step() == 'frozen'


@pytest.mark.parametrize('via_store', [False, True], ids=['controller-pause', 'stored-pause'])
@pytest.mark.parametrize('stage', ['frozen', 'main_blocked', 'incomplete', 'build'])
def test_pause_at_end_of_turn_preserves_terminal_outcomes(tmp_path, monkeypatch, stage, via_store):
    flow = _flow(tmp_path, monkeypatch)
    controller_pause = threading.Event()

    def finish(_entry, _role):
        with flow.change() as state:
            state['stage'] = stage
        if via_store:
            flow.store.request_pause()
        else:
            controller_pause.set()

    monkeypatch.setattr(flow.jobs, 'agent', finish)
    should_pause = stage == 'build'
    assert flow.step(pause_requested=controller_pause.is_set) == ('paused' if should_pause else stage)
    saved = flow.store.read()
    assert saved['stage'] == ('plan' if should_pause else stage)
    assert ('workflow_paused' in {event['kind'] for event in saved['events']}) == should_pause
    entries = timeline.page(flow.root)['events']
    assert any(row['event'] == 'workflow' and row['status'] == 'paused' for row in entries) == should_pause


@pytest.mark.parametrize(('key', 'label'), [('job', 'job'), ('pi', 'pi_activity'), ('a', 'web_archive')])
def test_short_keys_do_not_block_internal_event_labels(tmp_path, key, label):
    secret = 'synthetic-long-secret'
    with timeline.bind(tmp_path / 'jobs' / 'session-2',
                       env={'HG_CUSTOMIZATION_API_KEY': key, 'EXTRA_TOKEN': secret}, role='verify'):
        timeline.record(label, 'completed', model=f'model-{key}', filename=f'data-{secret}.nc',
                        url=f'https://fixture.invalid/{secret}', source_ids=['ok', key, secret])

    page = timeline.page(tmp_path)
    assert not page['incomplete']
    entry, = page['events']
    assert (entry['event'], entry['status'], entry['job']) == (label, 'completed', 'session-2')
    assert entry['fields'] == {'role': 'verify', 'source_ids': ['ok']}
    assert secret not in (tmp_path / timeline.FILENAME).read_text()
