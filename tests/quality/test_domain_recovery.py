"""Recovery must preserve the checks and receipts that make measured work trustworthy."""
from contextlib import nullcontext
from copy import deepcopy
import json
from pathlib import Path
import time

import pytest

from eval.ckpt import source_tree
from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import agents, data, engine, execution, stopping, store, timeline, worker
from harnessgrad.customization.workflow.contracts import digest, read_json
from harnessgrad.customization.workflow.engine import Workflow, resource_records
from harnessgrad.customization.workflow.store import atomic, lock
from methods.endpoint_client import EndpointError
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive


def prepared(tmp_path, env, *, score=0.5, config=None):
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path) if config is None else config)
    state = flow.store.read()
    state['stage'] = 'plan'
    state['sources'] = [{'id': 'provided', 'text': 'Primary rule: reverse the label.'}]
    rows = fixture_questions(12)
    state['dataset'] = {'train': rows[:6], 'validation': rows[6:]}
    for side, selected in state['dataset'].items():
        state[side + '_measurements'] = {row['id']: [{
            'status': 'scored', 'score': score, 'turns': [{'score': score, 'answer': 'measured-answer'}],
            'candidate_sha256': state['current']['sha256'], 'question_sha256': digest(row),
            'identity': digest([side, row['id']]), 'trial': 0, 'sample': 'formal'}] for row in selected}
    flow.store.save(state)
    return flow, state


def decision(action, **extra):
    return {'action': action, 'reason': 'A specific evidence-based decision.',
            'objective': 'Repair only the advisory step.', 'confidence': 0.7, **extra}


def complete_job(flow, *, timeout=15):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        flow.step()
        state = flow.store.read()
        if not state['pending']:
            return state
        time.sleep(0.03)
    raise AssertionError('local fixture job did not finish')


@pytest.fixture
def pending_job(tmp_path, monkeypatch):
    flow, state = prepared(tmp_path, {})
    flow._seal_validation(state)
    state['awaiting'] = 'sources'
    monkeypatch.setattr(flow.store, 'launch', lambda *args, **kwargs: None)
    flow.store.submit(state, 'sources', {'sources': []}, env=flow.env)
    directory = flow.store.root / 'jobs' / state['pending']['id']
    return flow, state, directory


@pytest.mark.parametrize('activity', ['starting_worker', 'execution_lock', 'live_child_group'])
def test_waiting_scheduler_skips_run_checks_and_request_reads(pending_job, monkeypatch, activity):
    flow, _, directory = pending_job
    state_path = flow.store.root / 'state.json'
    original_state = state_path.read_bytes()
    timeline_path = flow.store.root / timeline.FILENAME
    original_timeline = timeline_path.read_bytes()

    def unexpected_check(*args, **kwargs):
        pytest.fail('an active job wait performed validation or relaunched the worker')

    def read_other_files(path):
        assert path != directory / 'request.json', 'an active job wait read the request'
        return read_json(path)

    for module in (engine, store):
        monkeypatch.setattr(module, 'read_json', read_other_files)
        monkeypatch.setattr(module, 'digest', unexpected_check)
    monkeypatch.setattr(engine, 'identity', unexpected_check)
    monkeypatch.setattr(engine, 'model_identity', unexpected_check)
    monkeypatch.setattr(engine.user_data, 'check_snapshots', unexpected_check)
    monkeypatch.setattr(flow, '_check_validation_version', unexpected_check)
    monkeypatch.setattr(flow.store, 'launch', unexpected_check)

    if activity == 'starting_worker':
        process = {'pid': 12345, 'start': '100', 'boot': 'fixture-boot'}
        atomic(directory / 'launch.json', {'pid': process['pid'], 'process': process})
        monkeypatch.setattr(store, 'process_identity', lambda pid: process if pid == process['pid'] else None)
    elif activity == 'live_child_group':
        atomic(directory / 'started.json', {'pgid': 12345})
        monkeypatch.setattr(store, 'group_active', lambda pgid: pgid == 12345)
    with lock(directory / '.execution.lock') if activity == 'execution_lock' else nullcontext():
        for _ in range(3):
            assert flow.step() == 'running'
    assert state_path.read_bytes() == original_state
    assert timeline_path.read_bytes() == original_timeline


@pytest.mark.parametrize('has_result', [False, True], ids=['relaunch', 'consume'])
@pytest.mark.parametrize(('tamper', 'error'), [
    ('harness', 'adopted version changed'),
    ('validation', 'fixed validation version changed'),
    ('request', 'job input changed'),
])
def test_pending_job_rechecks_integrity_before_relaunch_or_consume(pending_job, monkeypatch,
                                                                  has_result, tamper, error):
    flow, state, directory = pending_job
    if has_result:
        atomic(directory / 'result.json', {'status': 'completed', 'output': {'sources': []},
                                           'input_sha256': state['pending']['input_sha256']})
    if tamper == 'harness':
        (Path(state['current']['path']) / 'agent.py').write_text('# changed after submission\n')
    elif tamper == 'validation':
        state['dataset']['validation'][0]['turns'][0]['prompt'] = 'Changed after submission.'
        flow.store.save(state)
    else:
        request = read_json(directory / 'request.json')
        request['payload']['sources'] = [{'id': 'changed', 'text': 'Changed after submission.'}]
        atomic(directory / 'request.json', request)

    def unexpected_use(*args, **kwargs):
        pytest.fail('the scheduler used a pending job after its inputs changed')

    monkeypatch.setattr(flow, '_consume', unexpected_use)
    monkeypatch.setattr(flow.store, 'launch', unexpected_use)
    state_path = flow.store.root / 'state.json'
    original_state = state_path.read_bytes()
    with pytest.raises(ValueError, match=error):
        flow.step()
    assert state_path.read_bytes() == original_state


def test_scheduler_rejects_a_receipt_from_other_inputs(pending_job):
    flow, state, directory = pending_job
    atomic(directory / 'result.json', {'status': 'completed', 'output': {'sources': []},
                                       'input_sha256': digest('different input')})
    with pytest.raises(ValueError, match='job result belongs to different inputs'):
        flow.step()
    assert flow.store.read() == state


def test_scheduler_consumes_a_single_verified_request(pending_job, monkeypatch):
    flow, state, directory = pending_job
    atomic(directory / 'result.json', {'status': 'completed', 'output': {'sources': []},
                                       'input_sha256': state['pending']['input_sha256']})
    request_reads = []

    def track_reads(path):
        if path == directory / 'request.json':
            request_reads.append(path)
        return read_json(path)

    monkeypatch.setattr(store, 'read_json', track_reads)
    monkeypatch.setattr(engine, 'read_json', track_reads)
    flow.step()
    completed = flow.store.read()
    assert request_reads == [directory / 'request.json']
    assert completed['pending'] is None and completed['error'] is None
    assert any(event['kind'] == 'job_completed' for event in completed['events'])


@pytest.mark.parametrize('operation', ['plan', 'analyze', 'accept', 'publish', 'resume', 'status'])
def test_validation_snapshot_is_hashed_once_per_operation(tmp_path, monkeypatch, operation):
    flow, state = prepared(tmp_path, {})
    flow._seal_validation(state)
    version = state['validation_version']
    snapshot_path = flow.store.root / 'validation-versions' / (version['sha256'] + '.json')
    if operation == 'accept':
        state['candidate'] = state['current']
        state['candidate_measurements'] = state['validation_measurements']
    elif operation == 'publish':
        state.update(data_purpose='train', verified=fixture_questions(13)[12:])
    if operation not in ('resume', 'status'):
        state['stage'] = operation
    flow.store.save(state)
    monkeypatch.setattr(flow.store, 'launch', lambda *args, **kwargs: None)
    original = flow._validation_snapshot
    fingerprints = []

    def count_snapshot(loaded):
        fingerprint, snapshot = original(loaded)
        fingerprints.append(fingerprint)
        return fingerprint, snapshot

    monkeypatch.setattr(flow, '_validation_snapshot', count_snapshot)
    if operation in ('resume', 'status'):
        report = getattr(flow, operation)()
        assert report['validation']['version'] == version
    else:
        flow.step()
        updated = flow.store.read()
        assert updated['error'] is None
        if operation in ('plan', 'analyze'):
            request = read_json(flow.store.root / 'jobs' / updated['pending']['id'] / 'request.json')
            context = request['payload']['context']
            assert context['validation'] == context['state_facts']['validation']
            assert context['validation']['version'] == version
        elif operation == 'publish':
            assert len(updated['dataset']['train']) == 7
            assert updated['validation_version'] == version
            assert read_json(snapshot_path)['version'] == version
        else:
            assert updated['last_candidate_feedback'] is None
            assert updated['history'][-1]['validation_version'] == version
    assert fingerprints == [version['sha256']]


@pytest.mark.parametrize('changed', ['question', 'scorer'])
def test_status_rechecks_validation_after_a_successful_read(tmp_path, changed):
    flow, state = prepared(tmp_path, {})
    question = state['dataset']['validation'][0]['turns'][0]
    question['scoring'] = {'kind': 'command', 'scorer': 'shared', 'params': {}}
    state['scorers'] = {'shared': {'kind': 'text', 'code': 'def score(answer, params): return 1'}}
    flow._seal_validation(state)
    flow.store.save(state)
    assert flow.status()['validation']['count'] == len(state['dataset']['validation'])

    if changed == 'question':
        question['prompt'] = 'Changed after status.'
    else:
        state['scorers']['shared']['code'] = 'def score(answer, params): return 0'
    flow.store.save(state)
    with pytest.raises(ValueError, match='fixed validation version changed'):
        flow.status()


def test_scheduler_launches_deferred_job_and_reports_loss_after_worker_started(pending_job, monkeypatch):
    flow, _, directory = pending_job
    launches = []
    monkeypatch.setattr(flow.store, 'launch', lambda jid, **kwargs: launches.append(jid))
    assert not (directory / 'launch.json').exists()
    assert flow.step() == 'running'
    atomic(directory / 'launch.json', {'process': None, 'at': 0})
    atomic(directory / 'started.json', {'pgid': 12345})
    monkeypatch.setattr(store, 'group_active', lambda pgid: False)
    assert flow.step() == 'plan'
    assert launches == [directory.name]

    rows = [json.loads(line) for line in (flow.store.root / timeline.FILENAME).read_text().splitlines()]
    jobs = [row for row in rows if row['event'] == 'job' and row['job'] == directory.name]
    assert [row['status'] for row in jobs] == ['scheduled', 'launching', 'launching', 'interrupted']
    assert jobs[-2]['fields']['code'] == 'deferred_launch'
    assert jobs[-1]['fields']['code'] == 'worker_lost'


@pytest.mark.parametrize(('stage', 'after_failure', 'failure_field'), [
    ('sources', 'plan', 'failed_operation'),
    ('plan', 'main_blocked', 'main_failure'),
])
@pytest.mark.parametrize('initially_alive', [False, True], ids=['exits_at_launch', 'exits_while_waiting'])
def test_worker_start_failure_reaches_the_scheduler_without_relaunch(
        tmp_path, monkeypatch, stage, after_failure, failure_field, initially_alive):
    flow, state = prepared(tmp_path, {'HG_PLUGIN_CATALOG_OFFLINE': '1',
                                     'HG_PLUGIN_LIBRARY': str(tmp_path / 'plugins')})
    state['stage'] = stage
    flow.store.save(state)
    launches = []

    class Worker:
        pid = 12345
        returncode = None if initially_alive else 23

        def poll(self):
            return self.returncode

    worker = Worker()

    def start(command, **kwargs):
        launches.append(command)
        return worker

    monkeypatch.setattr(store.subprocess, 'Popen', start)
    monkeypatch.setattr(store, 'process_identity', lambda pid: None)
    flow.step()
    pending = flow.store.read()['pending']
    job = pending['id']
    directory = flow.store.root / 'jobs' / job
    assert not (directory / 'started.json').exists()
    if initially_alive:
        assert flow.step() == 'running'
        assert not (directory / 'result.json').exists()
        worker.returncode = 23
    assert flow.step() == after_failure

    current = flow.store.read()
    assert current['pending'] is None
    failure = current[failure_field]
    assert failure['job'] == job and failure['awaiting'] == stage
    diagnostics = failure['diagnostics']
    assert diagnostics['failure'] == 'worker_start_failed'
    assert diagnostics['phase'] == 'startup'
    assert diagnostics['exit_code'] == 23
    assert diagnostics['log_path'] == f'jobs/{job}/worker.log'
    result = flow.store.result(job)
    assert result['status'] == 'failed' and result['input_sha256'] == pending['input_sha256']
    assert result['diagnostics'] == diagnostics
    assert any(row['event'] == 'job' and row['job'] == job and row['status'] == 'failed'
               and row['fields']['code'] == 'worker_start_failed' and row['fields']['phase'] == 'startup'
               and row['fields']['exit_code'] == 23 for row in timeline.page(flow.store.root)['events'])
    assert len(launches) == 1

    if stage == 'sources':
        flow._decide(current, decision('retry', job_id=job), launch_retries=False)
        retry = current['pending']
        assert retry['id'] != job and retry['kind'] == 'sources'
        assert flow.store.checked_request(retry)['payload'] == flow.store.checked_request(pending)['payload']
        assert any(row['event'] == 'job' and row['job'] == retry['id']
                   and row['status'] == 'scheduled' and row['fields']['linked_job'] == job
                   for row in timeline.page(flow.store.root)['events'])
    else:
        assert flow.step() == 'main_blocked'
        assert len(launches) == 1


def test_worker_start_failure_with_only_a_durable_launch_record(pending_job, monkeypatch):
    flow, state, directory = pending_job
    process = {'pid': 12345, 'start': '100', 'boot': 'fixture-boot'}
    atomic(directory / 'launch.json', {'pid': process['pid'], 'process': process, 'at': 0})
    monkeypatch.setattr(store, 'process_identity', lambda pid: None)
    reopened = Workflow(flow.store.root, env=flow.env)

    def unexpected_launch(*args, **kwargs):
        pytest.fail('a dead worker has already attempted this job')

    monkeypatch.setattr(reopened.store, 'launch', unexpected_launch)
    assert reopened.step() == 'plan'
    current = reopened.store.read()
    assert current['pending'] is None
    failure = current['failed_operation']
    assert failure['job'] == state['pending']['id']
    assert failure['diagnostics']['failure'] == 'worker_start_failed'
    assert failure['diagnostics']['phase'] == 'startup'
    assert failure['diagnostics']['log_path'] == f'jobs/{directory.name}/worker.log'
    assert failure['diagnostics'].get('exit_code') is None
    assert reopened.store.result(directory.name)['status'] == 'failed'


def test_worker_popen_error_becomes_a_safe_startup_failure(tmp_path, monkeypatch):
    flow, state = prepared(tmp_path, {'HG_PLUGIN_CATALOG_OFFLINE': '1',
                                     'HG_PLUGIN_LIBRARY': str(tmp_path / 'plugins')})
    state['stage'] = 'sources'
    flow.store.save(state)
    launches = []

    def fail_start(command, **kwargs):
        launches.append(command)
        raise OSError('Synthetic private process invocation details.')

    monkeypatch.setattr(store.subprocess, 'Popen', fail_start)
    assert flow.step() == 'sources'
    pending = flow.store.read()['pending']
    assert flow.step() == 'plan'
    current = flow.store.read()
    assert current['pending'] is None and len(launches) == 1
    failure = current['failed_operation']
    assert failure['awaiting'] == 'sources' and failure['job'] == pending['id']
    assert failure['diagnostics']['failure'] == 'worker_start_failed'
    assert failure['diagnostics']['phase'] == 'startup'
    assert failure['diagnostics']['log_path'] == f"jobs/{failure['job']}/worker.log"
    assert failure['diagnostics'].get('exit_code') is None
    assert 'Synthetic private process invocation details.' not in current['error']
    assert flow.store.result(pending['id'])['status'] == 'failed'


def test_worker_rejects_modified_request_before_execution(pending_job, monkeypatch):
    _, state, directory = pending_job
    request_path = directory / 'request.json'
    request = read_json(request_path)
    request['payload']['sources'] = [{'id': 'unknown', 'text': 'Changed after submission.'}]
    atomic(request_path, request)

    def unexpected_execution(*args):
        pytest.fail('the worker executed a modified request')

    monkeypatch.setattr(worker, 'execute', unexpected_execution)
    with pytest.raises(ValueError, match='job input changed'):
        worker.main([str(directory), state['pending']['input_sha256']])
    assert not (directory / 'started.json').exists()
    assert not (directory / 'result.json').exists()


def stop_context(flow, state, monkeypatch):
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda s, role, context, awaiting: captured.update(context))
    flow._decide(state, decision('finish', attempted=['one comparison'], unresolved=['Target unmet']))
    assert state['stage'] == 'review_finish'
    flow._dispatch(state)
    return captured


def valid_review(context):
    fact = next(f for f in context['program_facts'] if f['kind'] == 'completion')
    return {'verdict': 'approve', 'basis': 'scope_complete', 'reason': 'User requested a bounded comparison.',
            'remaining_gaps': ['Target unmet; the scoped work is complete.'],
            'alternatives': [{'action': action, 'disposition': 'outside_scope',
                              'reason': 'Outside the requested comparison.', 'evidence_ids': [fact['id']]}
                             for action in context['continuation_actions']],
            'assessment': {'summary': 'Scope complete with a measured target gap.', 'findings': [{
                'problem': 'Unmet target.', 'hypothesis': 'Scope is distinct from target attainment.',
                'suggestion': 'Record the gap.', 'confidence': 0.7, 'evidence_ids': [fact['id']],
                'observations': [{'evidence_id': fact['id'], 'field': ['target_met'], 'value': False}]}]}}


def test_helper_gets_materials_current_code_and_only_selected_training(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    flow._failure(state, 'analysis transport failed', {'awaiting': 'analyze', 'job': 'old-analysis'})
    original = deepcopy(state['dataset'])
    context = flow._main_context(state)
    assert {'reanalyze', 'improve', 'diagnostic'} <= set(context['allowed_actions'])
    assert context['provided_materials'] == state['sources']
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda s, role, c, awaiting: captured.update(c))
    flow._decide(state, decision('delegate', task_ids=['q0']))
    flow._dispatch(state)
    assert captured['provided_materials'] == state['sources']
    assert captured['current_sources'] and captured['capabilities']['file_access'] is False
    assert [x['question']['id'] for x in captured['training']] == ['q0']
    serialized = json.dumps(captured)
    for row in state['dataset']['validation']:
        assert row['turns'][0]['prompt'] not in serialized
        assert row['turns'][0]['scoring']['answers'][0] not in serialized
    assert state['dataset'] == original
    flow._failure(state, 'helper transport also failed', {'awaiting': 'helper', 'job': 'helper'})
    assert 'reanalyze' in flow._main_context(state)['allowed_actions']


def test_required_failure_stays_actionable_through_helper_and_main_failure(tmp_path):
    flow, state = prepared(tmp_path, {})
    state['awaiting'] = 'verify'
    timeline.record('model_request', 'timeout', directory=flow.store.root, job='required-verify',
                    code='deadline_exhausted', elapsed_s=20.0, reply='private-synthetic-response')
    timeline.record('model_request', 'failed', directory=flow.store.root, job='unrelated', code='other-job')
    flow._failed_job(state, {'role': 'verify'}, {'status': 'failed', 'error': 'Required verification failed.'},
                     'required-verify')
    original = deepcopy(state['failed_operation'])
    assert original['activity'] == [{'event': 'model_request', 'status': 'timeout',
                                     'code': 'deadline_exhausted', 'elapsed_s': 20.0}]

    flow._failure(state, 'Optional helper failed.', {'awaiting': 'helper', 'job': 'optional-helper'})
    assert state['failed_operation'] == original
    assert state['helper_failure']['job'] == 'optional-helper'
    flow._failure(state, 'The Main reply could not be read.', {'awaiting': 'plan', 'job': 'failed-main',
                  'diagnostics': {'failure': 'invalid_json'}})
    assert state['stage'] == 'main_blocked'
    assert state['failed_operation'] == original
    assert state['error'] == 'Required verification failed.'
    assert not (flow.store.root / 'delivery.json').exists()

    flow.store.save(state)
    flow.resume(recovery_note='The model endpoint is reachable again.')
    resumed = flow.store.read()
    assert resumed['stage'] == 'plan'
    context = flow._main_context(resumed)
    assert context['retry_job_id'] == 'required-verify'
    assert context['previous_main_failure']['job'] == 'failed-main'
    assert context['helper_failure']['job'] == 'optional-helper'


def test_main_failure_activity_keeps_an_earlier_job_acquisition_failure(tmp_path):
    flow, state = prepared(tmp_path, {})
    root, jid = flow.store.root, 'failed-job'
    state['awaiting'] = 'analyze'
    timeline.record('web_fetch', 'failed', directory=root, job='earlier-job', code='unrelated')
    timeline.record('job', 'scheduled', directory=root, job=jid)
    timeline.record('web_fetch', 'timeout', directory=root, job=jid, phase='response_headers',
                    code='operation_deadline', host='example.org', url='https://example.org/private')
    for call in range(60):
        timeline.record('model_request', 'completed', directory=root, job=jid, call=call)
    timeline.record('model_request', 'failed', directory=root, job='other-job', code='unrelated')
    flow._failed_job(state, {'role': 'analyze'}, {'status': 'failed', 'error': 'Synthetic job failed.'}, jid)

    failure = flow._main_context(state)['failed_operation']
    assert failure['activity_truncated'] is True
    assert failure['earlier_acquisition_failure'] == {
        'event': 'web_fetch', 'status': 'timeout', 'phase': 'response_headers',
        'code': 'operation_deadline', 'host': 'example.org'}
    assert failure['activity'] and all(row['event'] == 'model_request' and row['status'] == 'completed'
                                       for row in failure['activity'])


def test_reanalyze_scopes_existing_receipts_but_preserves_full_aggregates(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    before = deepcopy((state['dataset'], state['train_measurements'], state['validation_measurements']))
    flow._failure(state, 'analysis unavailable', {'awaiting': 'analyze', 'job': 'old'})
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda s, role, c, awaiting: captured.update(c))
    with pytest.raises(ValueError, match='only training'):
        flow._decide(state, decision('reanalyze', task_ids=['q6']))
    flow._decide(state, decision('reanalyze', task_ids=['q0', 'q2']))
    assert state['error'] is None and state['analysis'] is None
    flow._dispatch(state)
    assert [x['question']['id'] for x in captured['training']] == ['q0', 'q2']
    assert captured['training_scope']['total'] == 6
    assert captured['analysis_objective'] == 'Repair only the advisory step.'
    aggregate = next(f for f in captured['program_facts'] if f['kind'] == 'train_summary')
    assert aggregate['values']['count'] == 6
    assert before == (state['dataset'], state['train_measurements'], state['validation_measurements'])
    assert any(e['kind'] == 'advisory_failure_replanned' for e in state['events'])


@pytest.mark.parametrize('operation', ['verify', 'check_scorers', 'train', 'validate_candidate', 'build'])
def test_required_failures_cannot_use_advisory_escape(tmp_path, endpoint, operation):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    flow._failure(state, 'required work failed', {'awaiting': operation, 'job': 'failed'})
    assert not {'reanalyze', 'improve', 'diagnostic'} & set(flow._main_context(state)['allowed_actions'])
    with pytest.raises(ValueError, match='unavailable action'):
        flow._decide(state, decision('improve'))


def test_incomplete_measurements_cannot_bypass_analysis_or_finish(tmp_path, endpoint):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    state['train_measurements'].pop('q0')
    flow._failure(state, 'analysis failed', {'awaiting': 'analyze', 'job': 'failed'})
    assert 'reanalyze' not in flow._main_context(state)['allowed_actions']
    state['error'] = state['failed_operation'] = None
    assert 'finish' not in flow._main_context(state)['allowed_actions']
    with pytest.raises(ValueError, match='unavailable action'):
        flow._decide(state, decision('finish', attempted=[], unresolved=[]))


@pytest.mark.parametrize('fault', ['available', 'missing_action', 'invented_evidence', 'wrong_fact', 'missing_gap'])
def test_finish_approval_requires_coverage_and_checked_evidence(tmp_path, endpoint, monkeypatch, fault):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    context = stop_context(flow, state, monkeypatch)
    reply = valid_review(context)
    if fault == 'available':reply['alternatives'][0]['disposition'] = 'available'
    elif fault == 'missing_action':reply['alternatives'].pop()
    elif fault == 'invented_evidence':reply['alternatives'][0]['evidence_ids'] = ['fiction']
    elif fault == 'wrong_fact':reply['assessment']['findings'][0]['observations'][0]['value'] = True
    else:reply['remaining_gaps'] = []
    with pytest.raises(ValueError):stopping.review(reply, context)
    assert not (flow.store.root / 'delivery.json').exists()


def test_real_finish_review_can_reject_then_approve_a_scoped_ending_below_target(tmp_path, endpoint):
    env, _, mode = endpoint
    mode['reject_finish_once'] = True
    flow, state = prepared(tmp_path, env)
    ending = decision('finish', attempted=['scoped comparison'], unresolved=['Target unmet'])
    flow._decide(state, ending);flow.store.save(state)
    result = complete_job(flow)
    assert result['stage'] == 'plan' and result['finish_feedback']['verdict'] == 'reject'
    assert not (flow.store.root / 'delivery.json').exists()
    gate = flow._closure_gate(result)
    ending['finish_response'] = {'review_job': gate['review_jobs'][-1], 'issue': 'misapplied_scope',
                                'evidence_ids': [gate['fact_ids'][-1]],
                                'reason': 'The rejected alternative expands the explicit comparison scope.'}
    flow._decide(result, ending);flow.store.save(result)
    result = complete_job(flow)
    assert result['stage'] == 'frozen'
    delivery = read_json(flow.store.root / 'delivery.json')
    assert delivery['completion']['target_met'] is False
    assert delivery['stop_basis'] == 'scope_complete' and delivery['finish_review']['verdict'] == 'approve'


def test_real_worker_recovers_advisory_failure_into_full_measured_improvement(tmp_path, endpoint):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env, score=0.0)
    state['stage'] = 'validate_current'
    flow.store.save(state)
    flow.step()
    state = complete_job(flow)
    assert state['stage'] == 'analyze'
    flow._failure(state, 'analysis endpoint unavailable', {'awaiting': 'analyze', 'job': 'failed'})
    state['analysis'] = {'summary': 'Stale unsupported advice.'}
    flow._decide(state, decision('improve'))
    assert state['analysis'] is None and state['error'] is None
    flow.store.save(state)
    result = drive(flow)
    assert result['stage'] == 'frozen' and result['stop_basis'] == 'target_met'
    comparisons = [h for h in result['history'] if h['kind'] == 'acceptance']
    assert len(comparisons) == 1 and comparisons[0]['candidate']['count'] == 6
    assert not result['train_measurements']
    assert flow._completion(result)['validation_complete']


def test_initial_transport_failure_keeps_attempts_and_unknown_usage(tmp_path, monkeypatch):
    class Client:
        def complete(self, **kwargs):
            raise EndpointError('method endpoint transport failed after 2 attempt(s)',
                                response_received=False, attempts=2)
    env = {'HG_CUSTOMIZATION_MODEL': 'fixture'}
    monkeypatch.setattr(worker, 'execute', lambda *args: agents.invoke(
        'analyze', {}, timeout=2, env=env, client=Client()))
    job = tmp_path / 'job';job.mkdir()
    atomic(job / 'request.json', {'kind': 'agent', 'payload': {}})
    assert worker.main([str(job)]) == 1
    result = read_json(job / 'result.json')
    assert result['diagnostics']['transport_attempts'] == 2
    records = resource_records([{'kind': 'job_completed', 'job': 'failed', 'status': 'failed',
                                'usage': result['output']['usage']}])
    assert records[0]['logical_calls'] == 1 and records[0]['transport_attempts'] == 2
    assert records[0]['reported_calls'] == 0 and records[0]['reported_input_tokens'] is None


def test_real_scoped_reanalysis_returns_checked_scope_without_remeasuring(tmp_path, endpoint):
    env, requests, _ = endpoint
    flow, state = prepared(tmp_path, env)
    flow._failure(state, 'analysis unavailable', {'awaiting': 'analyze', 'job': 'failed'})
    original = deepcopy(state['train_measurements'])
    flow._decide(state, decision('reanalyze', task_ids=['q1', 'q3']))
    flow.store.save(state)
    result = complete_job(flow)
    assert result['stage'] == 'plan' and result['analysis']['training_scope']['selected'] == ['q1', 'q3']
    assert result['train_measurements'] == original
    assert not list((flow.store.root / 'observations').glob('*.json'))
    context = json.loads(requests[-1]['messages'][1]['content'])
    assert len(context['training']) == 2 and context['training_scope']['total'] == 6


def test_unknown_transport_attempts_prevent_claiming_a_complete_token_total():
    records = resource_records([{'kind': 'job_completed', 'job': 'partial', 'status': 'completed',
        'usage': {'logical_calls': 1, 'transport_attempts': 2,
                  'calls': [{'prompt_tokens': 10, 'completion_tokens': 5, 'unknown_transport_attempts': 1}]}}])
    assert records[0]['transport_attempts'] == 2 and records[0]['reported_input_tokens'] is None


def test_nested_reference_array_error_locates_shape_without_disclosing_answer():
    rows = fixture_questions(1)
    secret = rows[0]['turns'][0]['scoring']['answers'][0]
    rows[0]['turns'][0]['scoring']['answers'] = [[secret]]
    with pytest.raises(ValueError) as caught:
        data.questions(rows, sources={'provided'})
    assert 'answers[0]' in str(caught.value) and 'got list' in str(caught.value)
    assert secret not in str(caught.value)


def test_alternative_fact_values_are_program_bound_without_duplicate_model_copy(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    context = stop_context(flow, state, monkeypatch)
    reply = valid_review(context)
    fact = next(f for f in context['program_facts'] if f['kind'] == 'validation_summary')
    reply['alternatives'][0]['evidence_ids'] = [fact['id']]
    checked = stopping.review(reply, context)
    assert checked['alternatives'][0]['evidence'] == [fact]
    assert checked['alternatives'][0]['evidence'][0]['binding']['candidate_sha256'] == state['current']['sha256']
    assert 'evidence' not in reply['alternatives'][0]


def test_finish_review_can_cite_actual_user_scope(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    context = stop_context(flow, state, monkeypatch)
    fact = next(f for f in context['program_facts'] if f['kind'] == 'task_scope')
    assert fact['values'] == {key: state['config'][key] for key in ('goal', 'protocol')}
    reply = valid_review(context)
    reply['alternatives'][0]['evidence_ids'] = [fact['id']]
    assert stopping.review(reply, context)['alternatives'][0]['evidence'] == [fact]


def test_review_id_error_locates_bad_reply_without_exposing_private_ids():
    rows = fixture_questions(2)
    reply = {'reviews': [{'id': 'invented-private-id'}] * 2}
    with pytest.raises(ValueError) as caught:
        data.review_result(rows, reply)
    message = str(caught.value)
    assert '2 assigned ids missing, 1 unassigned ids, 1 repeated entries' in message
    assert 'repair this review reply without re-importing' in message
    assert 'invented-private-id' not in message
    assert all(row['id'] not in message for row in rows)


def test_formal_candidate_crash_preserves_current_and_allows_next_candidate(tmp_path, endpoint):
    """Exercise the scheduled worker and Main action, then measure a fresh candidate."""
    env, requests, mode = endpoint
    mode['candidate_crash_once'] = True
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    failed = drive(flow, stop=lambda state: bool(state.get('candidate_failure')))
    incumbent = deepcopy(failed['current'])
    frozen_validation = deepcopy(failed['validation_version'])
    training, validation = deepcopy((failed['train_measurements'], failed['validation_measurements']))
    failed_candidate = failed['candidate']
    job = failed['candidate_failure']['job']
    receipt_path = flow.store.root / 'jobs' / job / 'result.json'
    receipt = receipt_path.read_bytes()
    assert read_json(receipt_path)['status'] == 'failed'
    assert 'unmeasured' in read_json(receipt_path)['error']
    assert 'abandon_candidate' in flow._main_context(failed)['allowed_actions']
    assert 'finish' not in flow._main_context(failed)['allowed_actions']

    resumed = drive(flow, stop=lambda state: any(event['kind'] == 'candidate_abandoned' for event in state['events']))
    assert resumed['stage'] == 'plan'
    assert resumed['current'] == incumbent
    assert resumed['validation_version'] == frozen_validation
    assert (resumed['train_measurements'], resumed['validation_measurements']) == (training, validation)
    assert resumed['candidate'] is None and resumed['error'] is None
    assert resumed['failed_operation'] is None
    assert flow._state_facts(resumed)['comparisons'] == []
    abandonment, = flow._state_facts(resumed)['abandoned_candidates']
    assert abandonment['attempt'] == 1
    assert abandonment['candidate_sha256'] == failed_candidate['sha256']
    assert abandonment['job'] == job and 'score' not in abandonment
    assert receipt_path.read_bytes() == receipt

    finished = drive(flow)
    assert finished['stage'] == 'frozen' and finished['attempt'] == 2
    assert finished['validation_version'] == frozen_validation
    assert finished['current']['sha256'] not in (incumbent['sha256'], failed_candidate['sha256'])
    assert (flow.store.root / 'versions' / 'baseline' / 'agent.py').is_file()
    assert receipt_path.read_bytes() == receipt
    report = read_json(flow.store.root / 'delivery.json')
    assert report['attempted']['abandoned_candidates'] == [abandonment]
    comparison, = report['attempted']['comparisons']
    assert comparison['attempt'] == 2 and comparison['adopted']
    next_edit = [json.loads(request['messages'][1]['content']) for request in requests
                 if 'implement a single candidate' in request['messages'][0]['content']][-1]
    assert next_edit['state_facts']['abandoned_candidates'] == [abandonment]
    assert 'synthetic candidate crash' not in json.dumps(next_edit)


def test_abandon_requires_stopped_failed_candidate_and_retains_partial_receipt(tmp_path):
    flow, state = prepared(tmp_path, {})
    state['candidate'] = {'path': str(flow.store.root / 'versions' / 'candidate'), 'sha256': 'candidate'}
    state['attempt'] = 1
    state['candidate_measurements'] = {'partial': []}
    state['candidate_validation_job'] = 'partial-validation'
    partial = flow.store.root / 'jobs' / 'partial-validation' / 'result.json'
    atomic(partial, {'output': {'measurements': state['candidate_measurements']}})
    assert 'abandon_candidate' not in flow._main_context(state)['allowed_actions']

    flow._failure(state, 'candidate measurement is incomplete', {'stage': 'accept'})
    state['pending'] = {'id': 'running-worker'}
    with pytest.raises(ValueError, match='unavailable action'):
        flow._decide(state, decision('abandon_candidate'))
    state['pending'] = None
    flow._failure(state, 'unrelated helper failed', {'awaiting': 'helper', 'job': 'helper'})
    flow._decide(state, decision('abandon_candidate'))
    assert state['stage'] == 'plan'
    assert 'candidate_measurements' not in state and 'candidate_failure' not in state
    assert state['candidate'] is None
    abandoned, = flow._state_facts(state)['abandoned_candidates']
    assert abandoned['job'] == 'partial-validation' and abandoned['failed_stage'] == 'accept'
    assert read_json(partial) == {'output': {'measurements': {'partial': []}}}
    with pytest.raises(ValueError, match='unavailable action'):
        flow._decide(state, decision('abandon_candidate'))


def test_candidate_scoring_dispute_survives_helper_failure_and_can_be_abandoned(tmp_path):
    flow, state = prepared(tmp_path, {})
    incumbent = deepcopy(state['current'])
    state['candidate'] = {'path': str(flow.store.root / 'versions' / 'candidate'), 'sha256': 'candidate'}
    state['attempt'] = 1
    failure = {'awaiting': 'validate_candidate', 'job': 'disputed-score',
               'diagnostics': {'unresolved_review': 'rubric_judgment'}}
    flow._failure(state, 'rubric judgment is unresolved', failure)
    flow._failure(state, 'helper timed out', {'awaiting': 'helper', 'job': 'helper'})
    assert state['failed_operation'] == failure and state['stage'] == 'plan'
    assert state['events'][-1]['operation']['job'] == 'helper'
    allowed = flow._main_context(state)['allowed_actions']
    assert 'retry' not in allowed and 'abandon_candidate' in allowed
    with pytest.raises(ValueError, match='unavailable action'):
        flow._decide(state, decision('retry'))
    flow._decide(state, decision('abandon_candidate'))
    assert state['current'] == incumbent and state['error'] is None and state['candidate'] is None
    assert 'improve' in flow._main_context(state)['allowed_actions']
    abandoned, = flow._state_facts(state)['abandoned_candidates']
    assert abandoned['unresolved_review'] == 'rubric_judgment' and abandoned['job'] == 'disputed-score'


def test_measurement_checks_one_workspace_for_all_trials(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config = fixture_config(tmp_path)
    config['execution']['trials'] = 2
    source = Path(config['harness'])
    rows = fixture_questions(3)
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'batch'}
    root = tmp_path / 'run'
    inspected, executed = [], []
    collect = execution.collect

    def counted_collect(tree):
        inspected.append(tree)
        return collect(tree)

    def actor(repo, task, **options):
        assert options['sandbox'] is True
        executed.append(repo)
        return {'answer': 'fixture', 'exit_code': 0, 'verdict': {}}

    monkeypatch.setattr(execution, 'collect', counted_collect)
    result = execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert len(executed) == 6
    assert inspected == [executed[0]]
    assert set(executed) == set(inspected)
    assert result['measurements'].keys() == {row['id'] for row in rows}

    # An interrupted worker can leave a staging directory. Reusing the saved trial
    # scores must still validate a fresh copy rather than trusting leftover files.
    stale = next((root / 'measurements').iterdir()) / 'harness'
    stale.mkdir()
    (stale / 'agent.py').write_text('# leftover partial staging\n')
    replay = execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert replay == result
    assert len(executed) == 6
    assert len(inspected) == 2 and inspected[0] != inspected[1]
    assert stale not in inspected


def test_measurement_rejects_bytes_changed_during_source_copy(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
               'questions': fixture_questions(1), 'models': {}, 'sample': 'formal', 'run_id': 'stage-race'}
    root = tmp_path / 'run'
    copy_harness = source_tree.copy_harness

    def copy_changed_source(path, target, **options):
        original = path / 'agent.py'
        content = original.read_bytes()
        original.write_bytes(b'# changed just during the copy\n')
        try:
            copy_harness(path, target, **options)
        finally:
            original.write_bytes(content)

    def unexpected_actor(*args, **kwargs):
        pytest.fail('measurement ran an unverified workspace')

    monkeypatch.setattr(source_tree, 'copy_harness', copy_changed_source)
    with pytest.raises(ValueError, match='candidate changed before measurement'):
        execution.measure(payload, run_root=root, progress=lambda _: None, actor=unexpected_actor)
    assert not (root / 'observations').exists()
    assert not (root / 'checkpoints').exists()


def test_measurement_checks_managed_runtime_source_view(tmp_path):
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    manifest_path = source / 'harness.json'
    manifest = read_json(manifest_path)
    manifest.update(name='pi', runtime={'kind': 'npm', 'source': 'pi'})
    atomic(manifest_path, manifest)
    generated = source / 'node_modules'
    generated.mkdir()
    (generated / 'cache').write_text('generated runtime fixture')
    candidate = {'path': str(source), 'sha256': identity(source)}

    repo = tmp_path / 'workspace'
    execution._stage_candidate(candidate, repo)
    assert not (repo / 'node_modules').exists()
    assert (repo / 'agent.py').read_bytes() == (source / 'agent.py').read_bytes()
