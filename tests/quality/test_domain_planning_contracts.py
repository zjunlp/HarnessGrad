"""Regressions from repeated closure, contradictory audits and multi-turn edits."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import agents, data, execution, planned_work, planning, runtime_contract, worker
from harnessgrad.customization.workflow.contracts import digest, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import endpoint, fixture_config, fixture_questions, fixture_scorer_tests
from test_domain_main_repair import Client, ENV
from test_domain_recovery import prepared, decision, complete_job, stop_context, valid_review


def test_build_reply_retry_requires_scenario_ids_to_change_the_assignment():
    context = {'allowed_actions': ['retry'], 'retry_role': 'build',
               'build_reply_recovery': {'scenario_ids': ['scenario-1', 'scenario-2']}}
    with pytest.raises(ValueError, match='Use scenario_ids'):
        planning.validate_plan(decision('retry', count=1), context)
    planning.validate_plan(decision('retry', scenario_ids=['scenario-2']), context)


def test_repeated_parser_error_informs_main_without_changing_authorized_scope():
    context = {'allowed_actions': ['retry'], 'retry_role': 'build',
               'build_reply_recovery': {'scenario_ids': ['scenario-1', 'scenario-2'],
                                            'same_scope_parser_error_seen': True}}
    planning.validate_plan(decision('retry'), context)
    planning.validate_plan(decision('retry', scenario_ids=['scenario-2', 'scenario-1']), context)
    planning.validate_plan(decision('retry', scenario_ids=['scenario-1']), context)


def test_reschedule_changes_only_current_pending_groups():
    first, second, third = 'scenario-1', 'scenario-2', 'scenario-3'
    context = {'allowed_actions': ['reschedule'], 'draft_plan': {
        'pending_scenario_ids': [first, second, third],
        'pending_batches': [[first, second], [third]],
        'approved_scenarios': ['scenario-4'],
        'constraints': {'batch_size': 2}}}
    schedule = [[third], [second, first]]
    original_context = deepcopy(context)
    assert planning.validate_plan(decision('reschedule', scenario_batches=schedule), context) == schedule
    assert context == original_context
    for groups, error in (
        ([[first, second], [third]], 'must change'),
        ([[first], [first, third]], 'exactly once'),
        ([[first, second], ['scenario-4']], 'exactly once'),
        ([[first, second, third]], 'batch_size'),
    ):
        with pytest.raises(ValueError, match=error):
            planning.validate_plan(decision('reschedule', scenario_batches=groups), context)


def test_reschedule_can_reopen_deferred_construction_and_stalled_review():
    context = {'allowed_actions': ['reschedule'], 'draft_plan': {
        'pending_scenario_ids': ['scenario-2'], 'pending_batches': [['scenario-2']],
        'deferred_scenarios': ['scenario-2']}}
    assert planning.validate_plan(decision('reschedule', scenario_batches=[['scenario-2']]), context) == [['scenario-2']]
    context['draft_plan'] = {'pending_scenario_ids': ['scenario-2'], 'pending_batches': [['scenario-2']],
                             'verify_stalled_scenarios': ['scenario-2']}
    assert planning.validate_plan(decision('reschedule', scenario_batches=[['scenario-2']]), context) == [['scenario-2']]


def test_reschedule_dispatches_in_order_even_when_later_cases_need_repair():
    items = [{'id': name} for name in ('fresh', 'repair', 'isolated')]
    work = {'repair': {'repair': {'phase': 'verify'}},
            'isolated': {'repair': {'phase': 'build'}, 'isolate': True}}
    batches = [['fresh', 'isolated', 'repair']]
    assert planned_work.next_batch(items, work, size=None, batches=batches) == [items[0], items[2], items[1]]
    work['repair']['needs_decision'] = True
    work['fresh'] = {'approved': {}}
    assert planned_work.next_batch(items, work, size=None, batches=batches) == items[2:]


def test_defer_batch_and_explicit_retry_only_address_the_failed_assignment():
    context = {'allowed_actions': ['defer_batch', 'retry'], 'retry_job_id': '015',
               'build_reply_recovery': {'scenario_ids': ['scenario-1', 'scenario-3']}}
    planning.validate_plan(decision('defer_batch', scenario_ids=['scenario-3']), context)
    planning.validate_plan(decision('retry', job_id='015'), context)
    with pytest.raises(ValueError, match='failed batch'):
        planning.validate_plan(decision('defer_batch', scenario_ids=['scenario-2']), context)
    with pytest.raises(ValueError, match='current failed job'):
        planning.validate_plan(decision('retry', job_id='009'), context)


def test_conflicting_review_fields_are_repaired_without_changing_supplied_records():
    rows = fixture_questions(1); original = deepcopy(rows)
    good = {'reviews': [{'id': 'q0', 'family': 'f0', 'outcome': 'pass',
                         'reason': 'The supplied answer agrees with the policy.',
                         'scorer_tests': fixture_scorer_tests(rows[0])}]}
    bad = {'reviews': [{**good['reviews'][0], 'issue': 'reference_error'}]}
    client = Client([bad, good])
    context = {'questions': rows, 'preserved_import_ids': ['q0'], 'review_contract': 'outcome_v2'}
    result = agents.invoke('verify', context, timeout=10, env=ENV, client=client)
    assert result['reply'] == data.normalize_reviews(good) and result['usage']['logical_calls'] == 2
    assert len(result['contract_repairs']) == 1
    correction = json.loads(client.requests[1]['messages'][1]['content'])['contract_repair']
    assert correction['previous_reply'] == bad and 'one outcome' in correction['error']
    assert data.review_result(rows, result['reply'], retain_ids={'q0'}, require_controls=True) == original == rows
    assert len({r['deadline'] for r in client.requests}) == 1


def test_rewording_a_structurally_invalid_review_does_not_restart_repair():
    row = fixture_questions(1)
    bad = {'reviews': [{'id': 'q0', 'family': 'f0', 'outcome': 'reject:none', 'reason': 'First prose'}]}
    reworded = deepcopy(bad); reworded['reviews'][0]['reason'] = 'Different prose'
    client = Client([bad, reworded])
    with pytest.raises(agents.MainDecisionError) as caught:
        agents.invoke('verify', {'questions': row, 'review_contract': 'outcome_v2'},
                      timeout=10, env=ENV, client=client)
    assert caught.value.diagnostics['failure'] == 'repeated_invalid_verify'
    assert caught.value.usage['logical_calls'] == 2 and len(client.requests) == 2


def test_valid_reference_disagreement_remains_a_flag_not_automatic_correction():
    rows = fixture_questions(1); before = deepcopy(rows)
    review = {'reviews': [{'id': 'q0', 'family': 'other', 'outcome': 'reject:reference_error', 'subject': 'reference',
                          'reason': 'A claimed semantic disagreement needs independent judgment.'}]}
    assert data.review_result(rows, review, retain_ids={'q0'}) == before
    assert data.review_result(rows, review) == [] and rows == before


def test_finish_review_repairs_contradictory_verdict_locally(tmp_path, endpoint, monkeypatch):
    flow, state = prepared(tmp_path, endpoint[0]); context = stop_context(flow, state, monkeypatch)
    good = valid_review(context); bad = {**good, 'verdict': 'reject'}
    client = Client([bad, good])
    result = agents.invoke('review_finish', context, timeout=10, env=ENV, client=client)
    assert result['reply']['verdict'] == 'approve' and len(result['contract_repairs']) == 1
    assert 'available justified' in result['contract_repairs'][0]['error']
    assert state['stage'] == 'review_finish'  # a role reply alone cannot freeze a run


def test_closure_dedup_survives_restarts_and_allows_a_fact_based_correction(tmp_path, endpoint):
    env, _, mode = endpoint; mode['reject_finish_once'] = True
    flow, state = prepared(tmp_path, env)
    finish = decision('finish', attempted=['untrusted narrative'], unresolved=['Target unmet'])
    flow._decide(state, finish); flow.store.save(state); state = complete_job(flow)
    assert state['finish_feedback']['verdict'] == 'reject'
    restarted = Workflow(flow.store.root, env=env)
    key = planning.closure_key(state)
    state['analysis'] = {'summary': 'New phrasing is not new measured evidence.'}
    state['events'].append({'kind': 'main_decision', 'decision': {'reason': 'Another try'}})
    assert planning.closure_key(state) == key
    with pytest.raises(ValueError, match='unchanged closure evidence'):
        restarted._decide(state, {**finish, 'reason': 'Reworded ending'})
    gate = restarted._closure_gate(state)
    response = {'review_job': gate['review_jobs'][0], 'issue': 'misapplied_scope',
                'evidence_ids': [gate['fact_ids'][-1]], 'reason': 'Review overlooked supplied scope.'}
    appeal = {**finish, 'finish_response': response}
    restarted._decide(state, appeal)
    with pytest.raises(ValueError, match='already assessed'):
        restarted._decide(state, {**appeal, 'finish_response': {**response, 'reason': 'Same facts, new words'}})
    diagnostic = deepcopy(state['train_measurements'])
    for trials in diagnostic.values():
        for trial in trials:
            trial['identity'] = digest(['new diagnostic', trial['identity']])
    state['history'].append({'kind': 'diagnostic', 'measurements': diagnostic})
    diagnostic_key = planning.closure_key(state)
    assert diagnostic_key != key
    assert not restarted._closure_gate(state)['previous']
    state['history'].append({'kind': 'diagnostic', 'measurements': diagnostic, 'objective': 'Replayed job'})
    assert planning.closure_key(state) == diagnostic_key


def test_fact_ledger_and_delivery_distinguish_rejected_candidate_from_incumbent(tmp_path, endpoint):
    flow, state = prepared(tmp_path, endpoint[0]); current = state['current']['sha256']
    state['events'] += [
        {'kind': 'acceptance', 'attempt': 1, 'parent': 'base', 'candidate': current,
         'decision': {'adopted': True, 'reason': 'accepted', 'candidate': {'score': .5}}},
        {'kind': 'acceptance', 'attempt': 2, 'parent': current, 'candidate': 'rejected-version',
         'decision': {'adopted': False, 'reason': 'insufficient evidence', 'candidate': {'score': .6}}},
        {'kind': 'job_completed', 'job': 'diagnostic-1', 'role': 'diagnostic', 'status': 'completed'}]
    state['history'].append({'kind': 'diagnostic'})
    state['stage'] = 'incomplete'
    flow._deliver(state, decision('incomplete', attempted=['candidate 2 adopted'], unresolved=['Review unavailable']))
    report = read_json(flow.store.root / 'delivery.json'); facts = report['state_facts']
    assert facts['current_candidate_sha256'] == current and facts['validation']['score'] == .5
    assert facts['comparisons'][-1]['adopted'] is False and facts['comparisons'][-1]['score'] == .6
    assert facts['completed_diagnostics'] == 1
    assert report['attempted'] == planning.ledger(state)
    assert report['agent_assessment']['attempted_claims'] == ['candidate 2 adopted']
    assert 'per_task' not in json.dumps(facts)


def test_claimed_statistical_limit_must_match_program_certificate(tmp_path, endpoint):
    flow, state = prepared(tmp_path, endpoint[0])
    assert flow._acceptance_reachability(state)['status'] == 'not_ruled_out'
    with pytest.raises(ValueError, match='finish_basis contradicts'):
        flow._decide(state, decision('finish', finish_basis='statistical_limit', attempted=[], unresolved=[]))


def test_public_decoder_handles_nested_json_and_marker_inside_previous_content():
    facts = {'a': 10, 'b': 5, 'q': False, 'note': '\nCurrent question:\n'}
    first = 'Facts: ' + json.dumps(facts)
    dialogue = [{'role': 'user', 'content': first}, {'role': 'assistant', 'content': 'REORDER'}]
    task = runtime_contract.public_task([first, 'How many?'], dialogue)
    scope = {}; exec(runtime_contract.contract()['decoder_python'], scope)
    decoded, current = scope['decode_goal'](task['goal'])
    assert decoded == dialogue and current == 'How many?'
    assert json.loads(decoded[0]['content'][7:]) == facts
    assert runtime_contract.decode_goal(first) == ([], first)
    assert runtime_contract.public_task([first], [])['task_id'] != task['task_id']
    assert set(task) == {'task_id', 'goal', 'submission'}


def test_actual_sandbox_uses_history_across_fresh_turns_and_private_tmp(tmp_path, monkeypatch):
    config = fixture_config(tmp_path); source = Path(config['harness'])
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.setenv('HARNESSGRAD_WORK_ROOT', str(tmp_path / 'runtime'))
    code = runtime_contract.contract()['decoder_python'] + '''
import argparse
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--task');p.add_argument('--workdir');a=p.parse_args()
w=Path(a.workdir);task=json.loads(Path(a.task).read_text())
assert not (w/'turn-cache').exists()
assert not Path('/tmp/domain-turn-cache').exists()
(w/'turn-cache').write_text('not persistent')
Path('/tmp/domain-turn-cache').write_text('not persistent')
try:
    Path(__file__).with_name('source-cache').write_text('must fail')
except OSError:
    pass
else:
    raise AssertionError('candidate source must be read-only')
history,current=decode_goal(task['goal'])
first=history[0]['content'] if history else current
value=json.JSONDecoder().raw_decode(first)[0]['quantity']
(w/'answer.txt').write_text(str(value))
(w/'trace.jsonl').write_text('{}\\n')
'''
    (source / 'agent.py').write_text(code)
    row = fixture_questions(1)[0]
    row['turns'] = [{'prompt': '{"quantity":7}', 'scoring': {'kind': 'exact', 'answers': ['7'], 'case_sensitive': True}},
                    {'prompt': 'Return the original quantity again.', 'scoring': {'kind': 'numeric', 'value': 7,
                     'absolute_tolerance': 0, 'relative_tolerance': 0}}]
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
               'questions': [row], 'models': {}, 'sample': 'formal', 'run_id': 'history-contract'}
    result = execution.measure(payload, run_root=tmp_path / 'receipts', progress=lambda _: None)
    assert result['measurements']['q0'][0]['score'] == 1
    assert [x['answer'] for x in result['measurements']['q0'][0]['turns']] == ['7', '7']


def test_improve_and_retry_select_actual_input_without_reducing_measurements(tmp_path, endpoint, monkeypatch):
    flow, state = prepared(tmp_path, endpoint[0])
    before = deepcopy((state['dataset'], state['train_measurements'], state['validation_measurements']))
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda s, r, c, a: captured.update(c))
    flow._decide(state, decision('improve', task_ids=['q0', 'q2'])); flow._dispatch(state)
    assert [x['question']['id'] for x in captured['training']] == ['q0', 'q2']
    assert captured['training_scope']['total'] == 6
    example = captured['runtime_example']['tasks'][0]
    assert example['goal'].startswith(state['dataset']['train'][0]['turns'][0]['prompt'])
    assert 'answer.txt' in example['goal'] and example['cli_task'] == example['goal']
    assert captured['state_facts']['validation']['count'] == 6
    atomic(flow.store.root / 'jobs' / 'old-improve' / 'request.json',
           {'kind': 'agent', 'payload': {'role': 'improve', 'context': captured, 'timeout': 20}})
    flow._failure(state, 'request deadline', {'awaiting': 'edit', 'job': 'old-improve'})
    submitted = {}
    monkeypatch.setattr(flow.store, 'submit', lambda s, k, p, **kw: submitted.update(p))
    flow._decide(state, decision('retry', task_ids=['q2']))
    assert [x['question']['id'] for x in submitted['context']['training']] == ['q2']
    assert submitted['context']['training_scope']['total'] == 6
    assert before == (state['dataset'], state['train_measurements'], state['validation_measurements'])
    for row in state['dataset']['validation']:
        assert row['turns'][0]['prompt'] not in json.dumps(submitted['context'])


def test_execution_adjustment_is_scoped_persistent_and_applied_to_retry(tmp_path, endpoint, monkeypatch):
    env = endpoint[0]; flow, state = prepared(tmp_path, env)
    original = deepcopy((state['config'], state['models'], state['config_sha256'], state['validation_measurements']))
    state['events'].append({'kind': 'job_completed', 'job': 'slow', 'role': 'improve',
        'status': 'failed', 'elapsed_s': 20, 'timeout_s': 20, 'input_bytes': 50000})
    atomic(flow.store.root / 'jobs' / 'slow' / 'request.json', {'kind': 'agent',
        'payload': {'role': 'improve', 'context': flow._edit_context(state), 'timeout': 20}})
    flow._failure(state, 'request deadline', {'awaiting': 'edit', 'job': 'slow'})
    flow._decide(state, decision('adjust_execution', role_timeouts={'improve': 45}))
    flow.store.save(state); restarted = Workflow(flow.store.root, env=env); state = restarted.store.read()
    context = restarted._main_context(state)
    assert context['execution_profile']['improve']['recent'][0]['input_bytes'] == 50000
    assert state['error'] == 'request deadline' and state['role_timeouts_sha256'] == digest({'improve': 45})
    for timeouts in ({'improve': 45}, {'actor': 100}, {'judge': 100}, {'improve': 0}):
        with pytest.raises(ValueError):
            restarted._decide(state, decision('adjust_execution', role_timeouts=timeouts))
    submitted = {}; monkeypatch.setattr(restarted.store, 'submit', lambda s, k, p, **kw: submitted.update(p))
    restarted._decide(state, decision('retry', task_ids=['q0']))
    assert submitted['timeout'] == 45
    assert original == (state['config'], state['models'], state['config_sha256'], state['validation_measurements'])


def test_retry_cannot_shrink_mandatory_question_audit(tmp_path, endpoint):
    flow, state = prepared(tmp_path, endpoint[0])
    flow._failure(state, 'invalid review', {'awaiting': 'verify', 'job': 'private-audit'})
    before = deepcopy(state)
    with pytest.raises(ValueError, match='training-side'):
        flow._decide(state, decision('retry', task_ids=['q0']))
    assert state == before


def test_review_retry_preserves_private_feedback_but_main_gets_only_safe_cause(tmp_path, endpoint, monkeypatch):
    flow, state = prepared(tmp_path, endpoint[0]); original = deepcopy(state['dataset'])
    question = state['dataset']['validation'][0]
    private = {'reviews': [{'id': question['id'], 'family': question['family'],
                            'outcome': 'reject:none', 'reason': 'PRIVATE-REVIEW-CANARY'}]}
    error = 'invalid review outcome; choose a documented pass or problem outcome'
    job = flow.store.root / 'jobs' / 'failed-private-review'
    atomic(job / 'request.json', {'kind': 'agent', 'payload': {'role': 'verify', 'timeout': 20,
        'context': {'questions': [question], 'review_contract': 'outcome_v2'}}})
    atomic(job / 'result.json', {'status': 'failed',
                                 'output': {'contract_repairs': [{'reply': private, 'error': error}]}})
    flow._failure(state, 'verify contract repair repeated an invalid control',
                  {'awaiting': 'verify', 'job': 'failed-private-review',
                   'diagnostics': {'failure': 'repeated_invalid_verify'}})
    context = flow._main_context(state)
    assert context['reply_repair']['contract_error'] == 'invalid_review_outcome'
    assert 'retry' in context['allowed_actions']
    assert 'PRIVATE-REVIEW-CANARY' not in json.dumps(context)
    assert question['turns'][0]['prompt'] not in json.dumps(context)
    submitted = {};monkeypatch.setattr(flow.store, 'submit', lambda s,k,p,**kw: submitted.update(p))
    flow._decide(state, decision('retry', objective='Choose a valid review outcome without editing the question.'))
    assert submitted['role'] == 'verify'
    assert submitted['context']['contract_repair'] == {'previous_reply': private, 'error': error}
    assert submitted['context']['questions'] == [question] and state['dataset'] == original


def test_failed_review_worker_retains_role_and_safe_repair_diagnostics(tmp_path, monkeypatch):
    rows = fixture_questions(1)
    bad = {'reviews': [{'id': 'q0', 'family': 'f0', 'outcome': 'reject:none', 'reason': 'PRIVATE-REASON'}]}
    client = Client([bad])
    monkeypatch.setattr(worker, 'execute', lambda *args: agents.invoke('verify',
        {'questions': rows, 'review_contract': 'outcome_v2'}, timeout=10, env=ENV, client=client))
    request = {'kind': 'agent', 'payload': {'role': 'verify'}}
    job = tmp_path / 'job'
    job.mkdir()
    atomic(job / 'request.json', request)
    assert worker.main([str(job), digest(request)]) == 1
    result = read_json(job / 'result.json')
    assert result['output']['role'] == 'verify' and 'decision_repairs' not in result['output']
    assert len(result['output']['contract_repairs']) == 2
    assert result['diagnostics']['reply_repair']['contract_error'] == 'invalid_review_outcome'
    assert 'PRIVATE-REASON' not in json.dumps(result['diagnostics'])
    assert result['output']['usage']['logical_calls'] == 2


@pytest.mark.parametrize('outcome,pair', list(data.REVIEW_OUTCOMES.items()))
def test_single_outcome_expands_only_the_reviewers_explicit_choice(outcome, pair):
    row = fixture_questions(1)
    raw = {'reviews': [{'id': 'q0', 'family': 'f0', 'reason': 'Source-based review.', 'outcome': outcome,
                        'scorer_tests': fixture_scorer_tests(row[0])}]}
    original = deepcopy(raw)
    result = agents.invoke('verify', {'questions': row, 'preserved_import_ids': ['q0'],
        'review_contract': 'outcome_v2'}, timeout=10, env=ENV, client=Client([raw]))
    review = result['reply']['reviews'][0]
    assert (review['verdict'], review['issue']) == pair
    assert result['submitted_reply'] == original == raw
    assert data.review_result(row, result['reply'], retain_ids={'q0'}, require_controls=True) == row


@pytest.mark.parametrize('fields', [{'outcome': 'reject:none'}, {'outcome': 'uncertain:none'},
    {'outcome': 'pass', 'verdict': 'pass', 'issue': 'none'}, {'outcome': None}])
def test_outcome_contract_cannot_hide_a_conflict_or_infer_an_answer(fields):
    with pytest.raises(ValueError):
        data.normalize_reviews({'reviews': [{'id': 'q0', **fields}]})


def test_joined_review_subject_is_rejected_and_exact_choices_return_to_verifier():
    rows = fixture_questions(1)
    raw = {'reviews': [{'id': 'q0', 'family': 'f0', 'reason': 'Question checked.',
                       'outcome': 'pass', 'subject': 'question|reference|unspecified',
                       'scorer_tests': fixture_scorer_tests(rows[0])}]}
    corrected = deepcopy(raw)
    corrected['reviews'][0]['subject'] = 'question'
    client = Client([raw, corrected])
    result = agents.invoke('verify', {'questions': rows, 'review_contract': 'outcome_v2'},
                           timeout=10, env=ENV, client=client)
    repair = result['contract_repairs'][0]
    assert repair['reply'] == raw
    assert 'choose exactly one of question, reference, conversion, scorer' in repair['error']
    assert result['submitted_reply'] == corrected
    assert result['reply']['reviews'][0]['verdict'] == 'pass'
    assert result['usage']['logical_calls'] == 2


def test_reworded_cross_job_review_retry_is_blocked_but_transport_retry_is_not(tmp_path, endpoint):
    flow, state = prepared(tmp_path, endpoint[0]);qid = state['dataset']['validation'][0]['id']
    first = {'reviews': [{'id': qid, 'outcome': 'reject:none', 'reason': 'PRIVATE-FIRST'}]}
    again = deepcopy(first);again['reviews'][0]['reason'] = 'PRIVATE-REWORDED'
    job = flow.store.root / 'jobs' / 'corrective-retry'
    request = {'kind': 'agent', 'payload': {'role': 'verify', 'implementation_sha256': state['implementation_sha256'],
               'context': {'review_contract': 'outcome_v2', 'contract_repair': {'previous_reply': first}}}}
    result = {'status': 'failed', 'diagnostics': {'failure': 'repeated_invalid_verify'},
              'output': {'contract_repairs': [{'reply': again, 'error': 'invalid review outcome'}]}}
    atomic(job / 'request.json', request);atomic(job / 'result.json', result)
    flow._failure(state, 'Repeated invalid review', {'awaiting': 'verify', 'job': 'corrective-retry'})
    context = flow._main_context(state)
    assert context['reply_repair']['repeated_recovery'] and 'retry' not in context['allowed_actions']
    assert 'PRIVATE-' not in json.dumps(context)
    with pytest.raises(ValueError, match='unavailable action'):
        flow._decide(state, decision('retry', objective='A different wording of the same correction'))
    # No structured reply after a transport failure is a different recovery case.
    atomic(job / 'result.json', {'status': 'failed', 'diagnostics': {'failure': 'endpoint_error'}})
    assert 'retry' in flow._main_context(state)['allowed_actions']
    # An explicitly recorded implementation change before any measurement can
    # supply an actual changed repair mechanism; it is not merely a new job ID.
    request['payload']['implementation_sha256'] = 'older-implementation'
    atomic(job / 'request.json', request);atomic(job / 'result.json', result)
    assert 'retry' in flow._main_context(state)['allowed_actions']
