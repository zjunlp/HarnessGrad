"""The run list and active polling read only the persisted public summary."""

from pathlib import Path

from console.domain import workflow
from harnessgrad.customization.workflow import public_summary
from harnessgrad.customization.workflow.store import Store, atomic


def _run(tmp_path):
    run = tmp_path / ('1' * 32)
    store = Store(run)
    control = workflow._control_path(run)
    control.mkdir(parents=True)
    (control / 'controller.lock').touch()
    atomic(control / 'command.json', {'action': 'run', 'status': 'completed', 'title': 'Fixture run'})
    service = workflow.DomainWorkflow(tmp_path, Path(__file__).resolve().parents[2], {})
    return run, store, service


def test_compact_poll_reads_summary_with_live_job_progress(tmp_path, monkeypatch):
    run, store, service = _run(tmp_path)
    job = '2' * 32
    version = {'sha256': 'f' * 64, 'count': 1}
    store.save({
        'stage': 'validate_candidate', 'phase': 1,
        'awaiting': 'validate_candidate', 'pending': {'id': job, 'kind': 'measure'},
        'dataset': {'validation': [{'private_question': 'fixture'}]},
        'validation_version': version, 'validation_measurements': {'private_answer': []},
        'events': [{'kind': 'baseline_measured', 'phase': 1,
                    'validation': {'score': 0.25, 'count': 1, 'version': version}}],
    })
    real_read = workflow._read

    def read(path, **kwargs):
        assert path.name != 'state.json'
        return real_read(path, **kwargs)

    monkeypatch.setattr(workflow, '_read', read)
    atomic(run / 'jobs' / job / 'progress.json', {'completed': 2, 'total': 4, 'secret': 'fixture'})
    status, first = service.detail(run.name, include_details=False)
    assert status == 200
    assert first['job'] == {'operation': 'validate_candidate', 'completed': 2, 'total': 4}
    assert first['validation'] == {'score': 0.25, 'count': 1}
    assert first['data_counts'] == {'train': 0, 'validation': 1}
    assert first['activity'] == {'latest': None, 'available': False, 'incomplete': False}
    assert not {'references', 'comparisons', 'pending', 'events', 'dataset'} & first.keys()

    atomic(run / 'jobs' / job / 'progress.json', {'completed': 3, 'total': 4})
    status, catalogue = service.catalogue()
    assert status == 200
    listed, = catalogue['runs']
    assert listed['id'] == first['id']
    assert listed['job'] == {**first['job'], 'completed': 3}
    assert listed['validation'] == first['validation']
    assert not {'activity', 'references', 'comparisons', 'pending', 'events', 'dataset'} & listed.keys()


def test_compact_summary_recovers_legacy_or_interrupted_publication(tmp_path, monkeypatch):
    run, _, service = _run(tmp_path)
    state_path = run / 'state.json'
    summary_path = run / public_summary.SUMMARY_FILE
    atomic(state_path, {'stage': 'build', 'phase': 1})
    assert not summary_path.exists()
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'build'
    assert summary_path.exists()
    atomic(state_path, {'stage': 'verify', 'phase': 1})
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'verify'

    real_read = workflow._read

    def read(path, **kwargs):
        assert path != state_path
        return real_read(path, **kwargs)

    monkeypatch.setattr(workflow, '_read', read)
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'verify'


def test_compact_cache_does_not_publish_across_a_new_state_revision(tmp_path, monkeypatch):
    run, _, service = _run(tmp_path)
    state_path = run / 'state.json'
    summary_path = run / public_summary.SUMMARY_FILE
    atomic(state_path, {'stage': 'build', 'phase': 1})
    real_read = workflow._read

    def read(path, **kwargs):
        result = real_read(path, **kwargs)
        if path == state_path and result['stage'] == 'build':
            atomic(state_path, {'stage': 'verify', 'phase': 1})
        return result

    monkeypatch.setattr(workflow, '_read', read)
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'build'
    assert not summary_path.exists()
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'verify'
    assert real_read(summary_path)['summary']['stage'] == 'verify'


def test_observations_page_through_comparisons_and_show_only_public_task_text(tmp_path):
    run, _, service = _run(tmp_path)
    history = [{'kind': 'acceptance', 'attempt': index, 'adopted': True,
                'baseline': {'score': 0.25}, 'candidate': {'score': 0.5},
                'delta': 0.25, 'p_value': 0.01, 'reason': 'accepted'} for index in range(1, 24)]
    state = {'stage': 'validate_current', 'history': history,
             'dataset': {
                 'train': [{'id': 'private-record', 'sources': ['private-host-path'],
                            'turns': [{'prompt': f'Question {index}', 'scoring': {'answer': 'private-answer'}}]}
                           for index in range(1, 24)],
                 'validation': [{'id': 'private-file', 'case': {
                     'goal': 'Write a short report', 'inputs': ['private-input'], 'outputs': ['private-output'],
                     'verifier': {'code': 'private-scorer'}}}],
             }, 'draft': [{'turns': [{'prompt': 'Unpublished task'}]}]}
    atomic(run / 'state.json', state)
    status, result = service.observations(run.name, kind='comparisons', page=2)
    assert status == 200 and result['next_page'] is None
    assert [row['attempt'] for row in result['rows']] == [21, 22, 23]

    status, result = service.observations(run.name, kind='tasks', split='train', page=1)
    assert status == 200 and result['next_page'] == 2
    assert result['rows'][0] == {'number': 1, 'kind': 'text', 'prompts': ['Question 1']}
    assert not any('private-' in str(row) for row in result['rows'])
    assert service.observations(run.name, kind='tasks', split='validation', page=1) == (200, {
        'rows': [{'number': 1, 'kind': 'files', 'prompts': ['Write a short report']}],
        'next_page': None,
    })
