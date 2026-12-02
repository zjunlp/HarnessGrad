"""Recovery must preserve the checks and receipts that make measured work trustworthy."""
from contextlib import nullcontext
from copy import deepcopy
import json
from pathlib import Path
import time

import pytest

from harnessgrad.customization.workflow import agents, data, engine, stopping, store, worker
from harnessgrad.customization.workflow.contracts import digest, read_json
from harnessgrad.customization.workflow.engine import Workflow, resource_records
from harnessgrad.customization.workflow.store import atomic, lock
from methods.endpoint_client import EndpointError
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive


def prepared(tmp_path, env, *, score=0.5):
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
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


@pytest.mark.parametrize('operation', ['verify', 'check_scorers', 'train', 'validate_candidate', 'adapt'])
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
    flow._failure(state, 'analysis endpoint unavailable', {'awaiting': 'analyze', 'job': 'failed'})
    state['analysis'] = {'summary': 'Stale unsupported advice.'}
    flow._decide(state, decision('improve'))
    assert state['analysis'] is None and state['error'] is None
    flow.store.save(state)
    result = drive(flow)
    assert result['stage'] == 'frozen' and result['stop_basis'] == 'target_met'
    comparisons = [h for h in result['history'] if h['kind'] == 'acceptance']
    assert len(comparisons) == 1 and comparisons[0]['candidate']['count'] == 6
    assert len(result['train_measurements']) == 6


def test_initial_transport_failure_keeps_attempts_and_unknown_usage(tmp_path, monkeypatch):
    class Client:
        def complete(self, **kwargs):
            raise EndpointError('method endpoint transport failed after 2 attempt(s)',
                                response_received=False, attempts=2)
    env = {'HG_METHOD_MODEL': 'fixture'}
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
