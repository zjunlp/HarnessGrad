"""The run list and active polling read only the persisted public summary."""

import pytest

from console.customization import workflow
from harnessgrad.customization.workflow import acceptance, evaluation, public_summary, scorers
from harnessgrad.customization.workflow.contracts import model_identity
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.store import Store, atomic


def _unexpected_state_read(_):
    raise AssertionError('The saved summary already identifies the Pi run')


def _run(tmp_path):
    runs = tmp_path / 'runs'
    run = runs / ('1' * 32)
    store = Store(run)
    control = workflow._control_path(run)
    control.mkdir(parents=True)
    (control / 'controller.lock').touch()
    atomic(control / 'command.json', {'runner': 'pi', 'action': 'run', 'status': 'completed', 'title': 'Fixture run'})
    service = workflow.DomainWorkflow(runs, tmp_path / 'platform', {})
    return run, store, service


def test_compact_poll_reads_summary_with_live_job_progress(tmp_path, monkeypatch):
    run, store, service = _run(tmp_path)
    job = '2' * 32
    version = {'sha256': 'f' * 64, 'count': 1}
    store.save({
        'runner': 'pi', 'stage': 'validate_candidate', 'phase': 1,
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
    monkeypatch.setattr(workflow, '_record_state', _unexpected_state_read)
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


@pytest.mark.parametrize('saved_summary', ['current', 'missing', 'stale'])
def test_first_rejected_comparison_preserves_shared_scorer_validation(tmp_path, monkeypatch, saved_summary):
    run, store, service = _run(tmp_path)
    flow = Workflow(run, env={})
    current = {'path': str(run / 'versions' / 'baseline'), 'sha256': 'a' * 64}
    candidate = {'path': str(run / 'versions' / 'proposal'), 'sha256': 'b' * 64}
    rows = [{'id': 'label', 'family': 'label', 'category': 'reading',
             'turns': [{'prompt': 'Read the label.', 'scoring': {
                 'kind': 'command', 'scorer': 'labels', 'params': {}}}]}]
    config = {'data': {}, 'protocol': {}, 'seed': '0', 'execution': {'trials': 1},
              'acceptance': {'alpha': 0.05, 'min_gain': 0, 'hard_floors': {}}}
    state = {'runner': 'pi', 'run_id': run.name, 'stage': 'validate_candidate', 'phase': 1, 'attempt': 0,
             'config': config, 'models': model_identity(flow.env), 'current': current, 'candidate': candidate,
             'history': [], 'events': [], 'work': {}, 'sources': [], 'dataset': {'train': [], 'validation': []},
             'scorers': scorers.register({}, {'labels': {'kind': 'text', 'code': 'def score(a, p): return 1'}})}
    flow.jobs.ops.cases._publish_snapshot(state, previous=state['dataset'], dataset={'train': [], 'validation': rows})

    def measure(version, score):
        receipts = {'label': [{'status': 'scored', 'score': score}]}
        return {'binding': evaluation.measure_spec(run, state, 'validation', version, env=flow.env),
                'models': {}, 'measurements': receipts, 'summary': acceptance.summary(rows, receipts, 1)}

    baseline, proposed = measure(current, 1), measure(candidate, 0)
    decision = evaluation.compare(state, baseline, proposed)
    assert decision['adopted'] is False
    flow.jobs.ops.evaluation.commit(state, {'kind': 'compare', 'id': 'comparison'}, {
        'current': current, 'candidate': candidate, 'baseline': baseline, 'measurement': proposed,
        'decision': decision,
    })
    assert state['current'] == current
    assert [event['kind'] for event in state['events']] == ['acceptance']
    if saved_summary == 'missing':
        state.pop('validation_summary')
    elif saved_summary == 'stale':
        state['validation_summary'].update(version={'sha256': 'f' * 64}, score=0)
    else:
        def unexpected_recalculation(*_):
            raise AssertionError('Use the already bound validation summary')

        monkeypatch.setattr(acceptance, 'summary', unexpected_recalculation)

    expected = {'score': 1, 'count': 1}
    assert public_summary.build(state)['validation'] == expected
    store.save(state)
    for include_details in (True, False):
        status, detail = service.detail(run.name, include_details=include_details)
        assert status == 200, detail
        assert detail['validation'] == expected
    status, catalogue = service.catalogue()
    assert status == 200
    listed, = catalogue['runs']
    assert listed['validation'] == expected


def test_compact_summary_recovers_interrupted_pi_publication(tmp_path, monkeypatch):
    run, _, service = _run(tmp_path)
    state_path = run / 'state.json'
    summary_path = run / public_summary.SUMMARY_FILE
    atomic(state_path, {'runner': 'pi', 'stage': 'build', 'phase': 1})
    assert not summary_path.exists()
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'build'
    assert summary_path.exists()
    atomic(state_path, {'runner': 'pi', 'stage': 'verify', 'phase': 1})
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'verify'

    monkeypatch.setattr(workflow, '_record_state', _unexpected_state_read)
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'verify'


def test_compact_cache_does_not_publish_across_a_new_state_revision(tmp_path, monkeypatch):
    run, _, service = _run(tmp_path)
    state_path = run / 'state.json'
    summary_path = run / public_summary.SUMMARY_FILE
    atomic(state_path, {'runner': 'pi', 'stage': 'build', 'phase': 1})
    real_read = workflow._record_state

    def read(current_run):
        result = real_read(current_run)
        if current_run == run and result['stage'] == 'build':
            atomic(state_path, {'runner': 'pi', 'stage': 'verify', 'phase': 1})
        return result

    monkeypatch.setattr(workflow, '_record_state', read)
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'build'
    assert not summary_path.exists()
    assert service.detail(run.name, include_details=False)[1]['stage'] == 'verify'
    assert workflow._read(summary_path)['summary']['stage'] == 'verify'


def test_detail_revision_changes_across_state_writes_with_same_timestamp(tmp_path, monkeypatch):
    run, store, service = _run(tmp_path)
    actual = public_summary.state_revision

    def same_timestamp(path):
        revision = actual(path)
        if revision is not None:
            revision[-2:] = [1000, 1000]
        return revision

    monkeypatch.setattr(public_summary, 'state_revision', same_timestamp)
    store.save({'runner': 'pi', 'stage': 'build', 'phase': 1})
    status, before = service.detail(run.name)
    assert status == 200
    assert before['stage'] == 'build'
    assert service.detail(run.name, include_details=False)[1]['detail_revision'] == before['detail_revision']

    store.save({'runner': 'pi', 'stage': 'verify', 'phase': 1})
    status, current = service.detail(run.name, include_details=False)
    assert status == 200
    assert current['stage'] == 'verify'
    assert current['detail_revision'] != before['detail_revision']
    assert service.detail(run.name)[1]['detail_revision'] == current['detail_revision']
