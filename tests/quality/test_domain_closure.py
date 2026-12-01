"""Evidence-limited closure, advisory failures and non-progressing control repair."""
from copy import deepcopy
import itertools
import json

import pytest

from harnessgrad.customization.workflow import acceptance, agents, evidence, stopping, worker
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.customization.workflow.contracts import digest, read_json
from test_domain_customization import endpoint, fixture_questions
from test_domain_recovery import prepared, decision, complete_job, valid_review
from test_domain_evidence import analysis_context, reply
from test_domain_main_repair import Client, ENV, VALID


POLICY = {'alpha': .05, 'min_gain': 0, 'hard_floors': {}}


def measurements(rows, scores):
    return {row['id']: [{'status': 'scored', 'score': score}] for row, score in zip(rows, scores)}


@pytest.mark.parametrize('scores,expected_floor', [([1] * 22 + [0, .5], .25), ([1] * 21 + [.5] * 3, .125)])
def test_even_perfect_candidate_is_unreachable_for_historical_small_sets(scores, expected_floor):
    rows = fixture_questions(24); base = measurements(rows, scores)
    original = deepcopy(base)
    capacity = acceptance.reachability(rows, base, trials=1, policy=POLICY)
    comparison = acceptance.compare(rows, base, measurements(rows, [1] * 24), trials=1, policy=POLICY)
    assert capacity['status'] == 'unreachable'
    assert capacity['p_value_lower_bound'] == comparison['p_value'] == expected_floor
    assert not comparison['adopted'] and base == original
    assert 'per_task' not in capacity and not any(row['id'] in json.dumps(capacity) for row in rows)


def test_certificate_survives_all_candidate_scores_and_dependent_variants():
    rows = fixture_questions(4); rows[1]['family'] = rows[0]['family']
    base = measurements(rows, [0, .5, 1, 1])
    cap = acceptance.reachability(rows, base, trials=1, policy=POLICY)
    assert cap['improvable_families'] == 1
    for scores in itertools.product((0, .5, 1), repeat=4):
        result = acceptance.compare(rows, base, measurements(rows, scores), trials=1, policy=POLICY)
        assert result['p_value'] >= cap['p_value_lower_bound'] and not result['adopted']


def test_more_independent_questions_can_restore_evidence_resolution():
    rows = fixture_questions(24); base = measurements(rows, [1] * 19 + [0] * 5)
    cap = acceptance.reachability(rows, base, trials=1, policy=POLICY)
    assert cap['status'] == 'not_ruled_out'
    assert acceptance.compare(rows, base, measurements(rows, [1] * 24), trials=1, policy=POLICY)['adopted']
    duplicate_trials = {key: value * 5 for key, value in measurements(rows, [1] * 22 + [0, .5]).items()}
    assert acceptance.reachability(rows, duplicate_trials, trials=5, policy=POLICY)['status'] == 'unreachable'


def test_score_headroom_and_missing_measurements_are_not_feasibility_claims():
    rows = fixture_questions(2); base = measurements(rows, [1, 1])
    assert 'insufficient_score_headroom' in acceptance.reachability(rows, base, trials=1, policy=POLICY)['reasons']
    with pytest.raises(ValueError, match='incomplete'):
        acceptance.reachability(rows, {}, trials=1, policy=POLICY)


def test_monte_carlo_estimate_cannot_break_proven_lower_bound(monkeypatch):
    class ExtremeDraw:
        def choice(self, values): return -1
    monkeypatch.setattr(acceptance.random, 'Random', lambda *args: ExtremeDraw())
    rows = fixture_questions(18)
    result = acceptance.compare(rows, measurements(rows, [0] + [1] * 17),
        measurements(rows, [1] + [.99] * 17), trials=1, policy=POLICY)
    assert result['p_value'] == .5 and not result['adopted']


def test_references_only_analysis_attaches_real_values_and_versions():
    context = analysis_context();context['evidence_contract'] = 'references_v2'
    result = reply(context);result['findings'][0].pop('observations')
    before = deepcopy((context, result))
    checked = evidence.validate_analysis(result, context)
    fact = checked['findings'][0]['evidence'][0]
    assert fact['values']['score'] == 0 and fact['values']['turns'][0]['answer'] == 'actual submission'
    assert fact['binding']['candidate_sha256'] == context['current_candidate_sha256']
    assert fact['binding']['partition'] == 'train'
    assert (context, result) == before
    checked['findings'][0]['evidence'][0]['values']['score'] = 100
    assert context == before[0]


def test_references_only_rejects_unknown_ids_and_still_checks_legacy_claims():
    context = analysis_context();context['evidence_contract'] = 'references_v2'
    result = reply(context);result['findings'][0].pop('observations')
    result['findings'][0]['evidence_ids'] = ['unknown']
    with pytest.raises(ValueError, match='unknown evidence'): evidence.validate_analysis(result, context)
    result = reply(context);result['findings'][0]['observations'][0]['value'] = 1
    with pytest.raises(ValueError, match='contradicts'): evidence.validate_analysis(result, context)


@pytest.mark.parametrize('failed_role', ['analyze', 'review_finish'])
def test_advisory_failure_can_request_independent_closure_with_original_evidence(tmp_path, endpoint, failed_role):
    env, _, _ = endpoint
    flow, state = prepared(tmp_path, env)
    before = deepcopy((state['dataset'], state['train_measurements'], state['validation_measurements'], state['current']))
    flow._failure(state, 'Invalid analysis citation.', {'awaiting': failed_role, 'job': 'old-advisory'})
    state['analysis'] = {'summary': 'Stale narrative'}
    assert 'finish' in flow._main_context(state)['allowed_actions']
    flow._decide(state, decision('finish', attempted=['measured work'], unresolved=['Target unmet']))
    assert state['stage'] == 'review_finish' and state['analysis'] is None
    assert state['closure_advisory_issue']['operation']['job'] == 'old-advisory'
    assert not (flow.store.root/'delivery.json').exists()
    flow.store.save(state); result = complete_job(flow)
    assert result['stage'] == 'frozen' and result['finish_feedback']['verdict'] == 'approve'
    assert before == (result['dataset'],result['train_measurements'],result['validation_measurements'],result['current'])
    delivery = read_json(flow.store.root/'delivery.json')
    assert delivery['completion']['target_met'] is False
    assert delivery['closure_advisory_issue']['error'] == 'Invalid analysis citation.'


def test_advisory_closure_still_needs_review_even_when_score_reached_target(tmp_path, endpoint):
    env, _, _ = endpoint;flow,state = prepared(tmp_path,env,score=1)
    flow._failure(state,'review unavailable',{'awaiting':'review_finish','job':'failed'})
    flow._decide(state,decision('finish',attempted=[],unresolved=['Review failed']))
    assert state['stage']=='review_finish' and not (flow.store.root/'delivery.json').exists()


def test_rejected_advisory_closure_cannot_skip_review_by_repeating_finish(tmp_path, endpoint):
    env, _, mode = endpoint;mode.update(reject_finish_once=True, reject_finish_action='extend_validation')
    flow,state=prepared(tmp_path,env,score=1)
    flow._failure(state,'analysis failed',{'awaiting':'analyze','job':'failed'})
    proposal=decision('finish',attempted=[],unresolved=['Advisory failure'])
    flow._decide(state,proposal);flow.store.save(state)
    result=complete_job(flow)
    assert result['stage']=='plan' and result['finish_feedback']['verdict']=='reject'
    with pytest.raises(ValueError, match='unchanged closure evidence'):
        flow._decide(result,proposal)
    assert result['stage']=='plan' and not (flow.store.root/'delivery.json').exists()


@pytest.mark.parametrize('failure', ['verify','check_scorers','train','validate_candidate'])
def test_required_failures_cannot_enter_closure_review(tmp_path, endpoint, failure):
    env, _, _ = endpoint;flow,state=prepared(tmp_path,env)
    flow._failure(state,'required work failed',{'awaiting':failure,'job':'required'})
    assert 'finish' not in flow._main_context(state)['allowed_actions']


def test_hard_floors_block_freeze_even_with_complete_measurements(tmp_path, endpoint):
    env, _, _ = endpoint;flow,state=prepared(tmp_path,env,score=.5)
    category=state['dataset']['validation'][0]['category']
    state['config']['acceptance']['hard_floors']={category:.9}
    state['config']['target']=.4
    assert flow._completion(state)['target_met']
    assert 'finish' not in flow._main_context(state)['allowed_actions']
    flow._failure(state,'analysis failed',{'awaiting':'analyze','job':'failed'})
    assert 'improve' in flow._main_context(state)['allowed_actions']
    assert 'finish' not in flow._main_context(state)['allowed_actions']


def test_reachability_is_bound_to_current_candidate_without_private_validation(tmp_path, endpoint):
    env, _, _ = endpoint;flow,state=prepared(tmp_path,env)
    ctx=flow._analysis_context(state,[])
    fact=next(f for f in ctx['program_facts'] if f['kind']=='acceptance_reachability')
    assert fact['binding']['candidate_sha256']==state['current']['sha256']
    assert fact['binding']['dataset_sha256']==digest(state['dataset']['validation'])
    assert fact['values']==flow._main_context(state)['acceptance_reachability']
    serialized=json.dumps(ctx)
    for q in state['dataset']['validation']:
        assert q['turns'][0]['prompt'] not in serialized
    state['validation_measurements']={}
    assert flow._acceptance_reachability(state)['status']=='unknown'


def test_review_cannot_ignore_proven_adoption_limit_but_can_request_more_evidence(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint;flow,state=prepared(tmp_path,env,score=1)
    next(iter(state['validation_measurements'].values()))[0]['score']=0
    context={};monkeypatch.setattr(flow,'_agent',lambda s,r,c,a:context.update(c))
    flow._decide(state,decision('finish',attempted=[],unresolved=['Target unmet']))
    flow._dispatch(state)
    assert context['acceptance_reachability']['status']=='unreachable'
    assert 'improve' not in flow._main_context(state)['allowed_actions']
    assert context['continuation_actions']==['extend_validation']
    assert 'improve' in context['adoption_blocked_actions']
    # Defense in depth for an older request that advertised every route.
    context['continuation_actions']=['improve','diagnostic','research','build_train','extend_validation']
    review=valid_review(context);review['verdict']='reject'
    review['alternatives'][0]['disposition']='available'
    with pytest.raises(ValueError,match='contradicts acceptance_reachability'):
        stopping.review(review,context)
    next(a for a in review['alternatives'] if a['action']=='extend_validation')['disposition']='available'
    assert stopping.review(review,context)['verdict']=='reject'


def test_repeated_unavailable_action_stops_despite_reworded_reasons_and_confidence(tmp_path, monkeypatch):
    bad={**VALID,'action':'finish','attempted':[],'unresolved':[]}
    client=Client([bad,{**bad,'reason':'Different prose','confidence':.91},VALID])
    monkeypatch.setattr(worker,'execute',lambda *args:agents.invoke('main',
        {'allowed_actions':['retry']},timeout=600,env=ENV,client=client))
    job=tmp_path/'job';job.mkdir();atomic(job/'request.json',{'kind':'agent','payload':{}})
    assert worker.main([str(job)])==1
    result=read_json(job/'result.json')
    assert result['diagnostics']['failure']=='repeated_invalid_decision'
    assert len(client.requests)==2 and result['output']['usage']['logical_calls']==2
    assert len(result['output']['decision_repairs'])==2
    assert 'reply' not in result['output']


def test_finish_verdict_must_match_available_plan_without_forcing_approval(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint; flow, state = prepared(tmp_path, env)
    context = {}; monkeypatch.setattr(flow, '_agent', lambda s, r, c, a: context.update(c))
    flow._decide(state, decision('finish', attempted=[], unresolved=['Target unmet']))
    flow._dispatch(state)
    reply = valid_review(context)
    reply.update(verdict='reject', reason='No authorized next plan exists, but the target is unmet.')
    with pytest.raises(ValueError, match='rejection needs an available'):
        stopping.review(reply, context)
    assert reply['verdict'] == 'reject'  # Never silently convert a rejection to approval.
    reply.update(verdict='uncertain', reason='Cannot establish whether supplied scope obligations are complete.')
    assert stopping.review(reply, context)['verdict'] == 'uncertain'
    reply.update(verdict='approve', reason='All alternatives are outside this scoped task; record the unmet target.')
    assert stopping.review(reply, context)['verdict'] == 'approve'


def test_closure_can_cite_analyst_training_facts_rebuilt_from_current_receipts(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint; flow, state = prepared(tmp_path, env)
    source = flow._analysis_context(state)
    analysis = reply(source); analysis['findings'][0].pop('observations')
    state['analysis'] = evidence.validate_analysis(analysis, source)
    fid = analysis['findings'][0]['evidence_ids'][0]
    state['analysis']['findings'][0]['evidence'][0]['values']['score'] = 999
    context = {}; monkeypatch.setattr(flow, '_agent', lambda s, r, c, a: context.update(c))
    flow._decide(state, decision('finish', attempted=[], unresolved=['Target unmet']))
    flow._dispatch(state)
    facts = evidence.registry(context)
    assert facts[fid]['values']['score'] == .5
    assert len([f for f in facts.values() if f['kind'] == 'training_trial']) == 1
    assert context['training'] == []
    assert evidence.validate_analysis(analysis, context)['findings'][0]['evidence'][0] == facts[fid]
    for row in state['dataset']['validation']:
        assert row['turns'][0]['prompt'] not in json.dumps(context)


@pytest.mark.parametrize('foreign', ['forged', 'stale_candidate', 'validation'])
def test_closure_does_not_promote_foreign_facts_from_analyst_text(tmp_path, endpoint, monkeypatch, foreign):
    env, _, _ = endpoint; flow, state = prepared(tmp_path, env)
    side = 'validation' if foreign == 'validation' else 'train'
    row = state['dataset'][side][0]; trial = deepcopy(state[side + '_measurements'][row['id']][0])
    if foreign == 'stale_candidate': trial['candidate_sha256'] = 'another-candidate'
    fact = evidence.training_fact(row, trial)
    if foreign == 'forged': fact = evidence.fact('invented', {}, {'score': 1})
    state['analysis'] = {'summary': 'Untrusted copied facts.', 'findings': [{'evidence_ids': [fact['id']], 'evidence': [fact]}]}
    context = {}; monkeypatch.setattr(flow, '_agent', lambda s, r, c, a: context.update(c))
    flow._decide(state, decision('finish', attempted=[], unresolved=['Target unmet']))
    flow._dispatch(state)
    assert fact['id'] not in evidence.registry(context)
