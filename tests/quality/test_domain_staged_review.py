"""Offline controls for reviewing and accepting planned questions independently."""
from copy import deepcopy
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import agents, data, execution, planning, source_evidence
from harnessgrad.customization.workflow.engine import Workflow

from test_domain_customization import drive, fixture_scorer_tests
from test_domain_data_plan_workflow import advance_to, batched_plan, offline_workflow


def question(sid, *, family='coast'):
    return {'id': sid, 'family': family, 'category': 'Range',
            'sources': [], 'evidence': 'Subtract low tide from high tide.',
            'turns': [{'prompt': 'What is the range between 3 m and 1 m?',
                       'scoring': {'kind': 'exact', 'answers': ['2 m'], 'case_sensitive': False}}]}


def passed(sid, *, family='coast'):
    return {'id': sid, 'outcome': 'pass', 'family': family, 'reason': 'The range is 3 m minus 1 m.',
            'scorer_tests': {'0': [{'answer': '2 m', 'score': 1}, {'answer': '2 cm', 'score': 0}]}}


def test_planned_reviews_keep_valid_neighbors_without_approving_an_invalid_or_omitted_row():
    scenarios = [question(f'scenario-{count}') for count in range(1, 6)]
    rejection = {'id': 'scenario-2', 'outcome': 'reject:ambiguous', 'reason': 'The unit is ambiguous.'}
    duplicate = passed('scenario-3')
    conflicting = {**passed('scenario-4'), 'scorer_tests': {
        '0': [{'answer': '2 m', 'score': 1}, {'answer': '2 m', 'score': 0}],
    }}
    reply = {'reviews': [passed('scenario-1'), rejection, duplicate, conflicting, duplicate,
                         passed('not-assigned')]}

    reviews, approved, issues = data.planned_reviews(scenarios, reply)

    assert list(reviews) == ['scenario-1', 'scenario-2']
    assert reviews['scenario-2']['verdict'] == 'reject'
    assert reviews['scenario-2']['issue'] == 'ambiguous'
    assert approved == {'scenario-1': scenarios[0]}
    assert issues == {'scenario-3': 'a scenario can have only one review',
                      'scenario-4': 'the same scorer test answer cannot have conflicting expected scores'}
    assert reply['reviews'][0]['outcome'] == 'pass'


def test_passing_review_can_confirm_a_group_in_its_own_partition():
    scenarios = [question('scenario-1'), question('scenario-2'), question('scenario-3')]
    unconfirmed = passed('scenario-3')
    del unconfirmed['family']
    reply = {'reviews': [passed('scenario-1', family='ocean'),
                         passed('scenario-2', family='harbor'), unconfirmed]}

    reviews, approved, issues = data.planned_reviews(
        scenarios, reply, family_purposes={'coast': 'validation', 'ocean': 'validation', 'harbor': 'train'},
        purpose_by_id={row['id']: 'validation' for row in scenarios}, require_family=True)

    assert set(reviews) == set(approved) == {'scenario-1'}
    assert approved['scenario-1'] == {**scenarios[0], 'family': 'ocean'}
    assert issues == {
        'scenario-2': 'confirmed family must stay within its training or validation partition',
        'scenario-3': 'passed review needs a family from the active plan',
    }


def test_planned_review_reply_needs_an_assigned_id_and_regular_review_remains_complete():
    rows = [question('scenario-1'), question('scenario-2')]
    with pytest.raises(ValueError, match='match an assigned scenario'):
        data.planned_reviews(rows, {'reviews': [passed('unassigned')]})
    with pytest.raises(ValueError, match='review every assigned question'):
        data.review_result(rows, {'reviews': [passed('scenario-1')]}, require_controls=True)


def test_scenario_objection_requires_a_generated_difficulty_plan_and_protocol_rejection():
    row = question('scenario-1')
    objection = {'id': row['id'], 'outcome': 'reject:protocol_mismatch', 'subject': 'scenario',
                 'reason': 'This design cannot require the planned decision.', 'scenario_issue': 'too_easy'}
    reply = {'reviews': [objection]}
    tagged = {row['id']}

    for issue in ('too_easy', 'too_hard', 'out_of_scope'):
        classified = {'reviews': [{**objection, 'scenario_issue': issue}]}
        reviews, approved, issues = data.planned_reviews([row], classified, difficulty_scenario_ids=tagged)
        assert not approved and not issues
        assert reviews[row['id']]['scenario_issue'] == issue
    assert data.planned_reviews([row], reply)[2][row['id']].startswith('invalid question review subject')
    with pytest.raises(ValueError, match='invalid question review subject'):
        data.review_result([row], reply, require_controls=True)

    for outcome in ('pass', 'uncertain:protocol_mismatch', 'reject:unsupported'):
        invalid = {'reviews': [{**objection, 'outcome': outcome}]}
        reviews, approved, issues = data.planned_reviews([row], invalid, difficulty_scenario_ids=tagged)
        assert not reviews and not approved
        assert issues[row['id']] == 'a scenario design objection requires reject:protocol_mismatch'

    unclassified = {key: value for key, value in objection.items() if key != 'scenario_issue'}
    invalid = {**objection, 'scenario_issue': 'specific private evidence'}
    for review in (unclassified, invalid):
        reviews, approved, issues = data.planned_reviews([row], {'reviews': [review]}, difficulty_scenario_ids=tagged)
        assert not reviews and not approved
        assert issues[row['id']] == 'scenario_issue must be too_easy, too_hard or out_of_scope'

    draft_objection = {'reviews': [{**objection, 'subject': 'question'}]}
    assert data.planned_reviews([row], draft_objection, difficulty_scenario_ids=tagged)[2] == {
        row['id']: 'scenario_issue is only valid for a scenario design objection',
    }


def test_workflow_checks_inline_scorer_only_against_independent_controls(tmp_path, monkeypatch):
    row = question('scenario-1')
    row['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer): return float(answer == "2 m")',
                                  'cases': [{'answer': '2 m', 'score': 0}, {'answer': 'old example', 'score': 1}]}
    reviews, approved, issues = data.planned_reviews([row], {'reviews': [passed(row['id'])]})
    assert not issues and approved == {row['id']: row}
    controls = {row['id']: reviews[row['id']]['scorer_tests']}
    calls = []

    def score(rule, answer, **options):
        assert rule == row['turns'][0]['scoring']
        calls.append(answer)
        return float(answer == '2 m')

    monkeypatch.setattr(execution, 'command_score', score)
    cases = execution.check_scorers(list(approved.values()), execution={'verify_timeout_s': 5},
                                    scratch=tmp_path, scorer_checks=controls)
    assert cases == [{'id': row['id'], 'turn': 0, 'cases': 2, 'kind': 'command'}]
    assert calls == ['2 m', '2 cm']

    failures = []
    assert execution.check_scorers([row], execution={'verify_timeout_s': 5}, scratch=tmp_path,
                                   scorer_checks={}, failures=failures) == []
    assert [failure['code'] for failure in failures] == ['control_invalid']
    assert calls == ['2 m', '2 cm']


def test_independent_trials_keep_valid_opaque_rows_and_defer_unanswered_questions():
    questions = [{'id': f'question-{i}', 'turns': [{'prompt': 'Compute the range.'}]} for i in range(1, 5)]
    first = {'id': 'question-1', 'answers': ['2 m'], 'evidence': 'Subtract 1 m from 3 m.', 'ambiguities': []}
    incomplete = {**first, 'id': 'question-2', 'answers': []}
    duplicate = {**first, 'id': 'question-3'}
    reply = {'solutions': [first, incomplete, duplicate, duplicate]}

    solutions, issues = data.planned_trial_solutions(questions, reply)

    assert solutions == [first]
    assert set(issues) == {'question-2', 'question-3'}
    assert 'one independent solution' in issues['question-3']


def test_workflow_resumes_partial_review_without_redrafting_or_reasking_about_valid_cases(tmp_path, monkeypatch):
    calls = []

    def partial_reply(reviews, _context):
        if [review['id'] for review in reviews] == ['scenario-1', 'scenario-2', 'scenario-3']:
            reviews[1]['scorer_tests'] = {}
            reviews.pop()

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_reviews=partial_reply,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    advance_to(flow, 'verify')
    flow.step()  # Persist and execute the verifier job.
    flow.step()  # Consume its partial result before reconnecting.

    state = advance_to(Workflow(flow.store.root, env={}), 'train')

    verify_calls = [context for role, context in calls if role == 'verify']
    reviewed = [[row['id'] for row in context['questions']] for context in verify_calls]
    assert reviewed == [['scenario-1', 'scenario-2', 'scenario-3'],
                        ['scenario-2', 'scenario-3'], ['scenario-4', 'scenario-5', 'scenario-6']]
    assert verify_calls[1]['review_repairs'] == {
        'scenario-2': 'scorer needs positive and negative test cases',
        'scenario-3': 'No independent review was submitted for this scenario.',
    }
    build_batches = [[item['id'] for item in context['planned_scenarios']] for role, context in calls if role == 'build']
    assert build_batches == [['scenario-1', 'scenario-2', 'scenario-3'], ['scenario-4', 'scenario-5', 'scenario-6']]
    assert {row['id'] for partition in state['dataset'].values() for row in partition} == {
        f'scenario-{i}' for i in range(1, 7)}


def test_uncertain_review_can_choose_one_local_recheck_of_the_same_draft(tmp_path, monkeypatch):
    calls, examined = [], []
    target = 'scenario-2'

    def edit_reviews(reviews, context):
        for review, row in zip(reviews, context['questions'], strict=True):
            if row['id'] != target:
                continue
            examined.append(deepcopy(row))
            if len(examined) == 1:
                review.update(outcome='uncertain:reference_error', reason='Recalculate the label conversion.',
                              next_step='recheck')
            else:
                assert [item['id'] for item in context['questions']] == [target]
                assert context['review_followups'][target]['code'] == 'reference_error'

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_reviews=edit_reviews,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    state = advance_to(flow, 'train')
    assert not [role for role, _ in calls if role == 'main']
    assert len(examined) == 2 and examined[0] == examined[1]
    assert {row['id'] for partition in state['dataset'].values() for row in partition} == {
        f'scenario-{i}' for i in range(1, 7)}


def test_main_separates_recheck_and_redraft_by_scenario_without_reasking_healthy_cases(tmp_path, monkeypatch):
    calls, decisions, seen = [], [], {}
    uncertain, rejected = 'scenario-2', 'scenario-3'

    def edit_reviews(reviews, context):
        for review, row in zip(reviews, context['questions'], strict=True):
            sid = row['id']
            if sid in seen:
                assert set(item['id'] for item in context['questions']) == {sid}
                if sid == uncertain:
                    assert row == seen[sid]
                    assert context['review_followups'][sid]['verdict'] == 'uncertain'
                continue
            seen[sid] = deepcopy(row)
            if sid == uncertain:
                review.update(outcome='uncertain:reference_error', reason='The quoted labels may be ambiguous.')
            if sid == rejected:
                review.update(outcome='reject:protocol_mismatch', reason='The task needs correction.')

    def decide(context):
        recovery = context['quality_recovery']
        codes = {row['id']: row['code'] for row in recovery['scenarios']}
        verdicts = {row['id']: row['verdict'] for row in recovery['scenarios']}
        assert recovery['can_redraft'] and 'retry' not in context['allowed_actions']
        assert 'The quoted labels' not in str(recovery)
        assert all(verdict == ('uncertain' if sid == uncertain else 'reject') for sid, verdict in verdicts.items())
        decisions.append(codes)
        sid, action = (uncertain, 'recheck_scenarios') if uncertain in codes else (rejected, 'repair_scenarios')
        return {'action': action, 'scenario_ids': [sid], 'reason': 'Scope the repair.',
                'objective': 'Check the schoolbook fixture.', 'confidence': 1.0}

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_reviews=edit_reviews, decide=decide,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    state = drive(flow, stop=lambda item: item['stage'] == 'train' and item['pending'] is None, timeout=20)
    assert state['stage'] == 'train'
    assert decisions == [{uncertain: 'reference_error', rejected: 'protocol_mismatch'},
                         {rejected: 'protocol_mismatch'}]
    build_ids = [[item['id'] for item in context['planned_scenarios']] for role, context in calls if role == 'build']
    assert build_ids == [['scenario-1', 'scenario-2', 'scenario-3'], ['scenario-4', 'scenario-5', 'scenario-6'],
                         [rejected]]


def test_difficulty_review_repairs_drafts_and_replaces_deficient_scenarios(tmp_path, monkeypatch):
    calls, decisions = [], []
    draft_issue, scenario_issue = 'scenario-2', 'scenario-3'
    retained = ['scenario-1', 'scenario-2', 'scenario-4', 'scenario-5', 'scenario-6']
    proposal = batched_plan((1, 2, 3), (4, 5, 6))
    levels = proposal['difficulty_levels'] = {'direct': 'Use the stated input rule.',
                                              'conditional': 'Decide which input rule applies.'}
    for capability in proposal['capabilities']:
        for index, scenario in enumerate(capability['scenarios']):
            scenario['difficulty'] = {'level': 'direct' if index == 0 else 'conditional',
                                      'required_work': scenario['description']}

    def edit_reviews(reviews, context):
        assert context['difficulty_levels'] == levels
        assert all('difficulty' in row for row in context['planned_scenarios'])
        if len(reviews) == 3:
            for review in reviews:
                if review['id'] in (draft_issue, scenario_issue):
                    review.update(outcome='reject:protocol_mismatch', reason='Private fixture review detail',
                                  subject='question' if review['id'] == draft_issue else 'scenario')
                    if review['id'] == scenario_issue:
                        review['scenario_issue'] = 'too_easy'

    def decide(context):
        diagnostics = context['quality_recovery']['scenarios']
        diagnostics = {row['id']: row for row in diagnostics}
        actions = context['allowed_actions']
        approved = context['draft_plan']['approved_scenarios']
        decisions.append(approved)
        assert diagnostics[scenario_issue] == {
            'id': scenario_issue, 'stage': 'verify', 'code': 'protocol_mismatch',
            'subject': 'scenario', 'verdict': 'reject', 'scenario_issue': 'too_easy',
        }
        assert 'Private fixture review detail' not in str(context)
        decision = {'objective': 'Measure the required work.', 'reason': 'Keep the unaffected coverage.',
                    'confidence': 1.0}
        if draft_issue in diagnostics:
            repair = {**decision, 'action': 'repair_scenarios', 'scenario_ids': [draft_issue]}
            for action in ('repair_scenarios', 'recheck_scenarios'):
                with pytest.raises(ValueError, match='available recovery IDs'):
                    planning.validate_plan({**repair, 'action': action, 'scenario_ids': [scenario_issue]}, context)
            return repair
        assert 'revise_plan' in actions
        assert not {'retry', 'repair_scenarios', 'recheck_scenarios'}.intersection(actions)
        revision = {**decision, 'action': 'revise_plan', 'plan_revision': {
            'keep_scenarios': retained,
            'capabilities': [{'name': 'Reverse observation labels', 'scenarios': [
                {'description': 'Decide whether to omit the sign when reversing a signed log identifier.',
                 'purpose': 'train', 'family': 'signed-identifiers', 'batch': 1,
                 'difficulty': {'level': 'conditional', 'required_work': 'Read the applicable sign rule.'}},
            ]}],
        }}
        invalid = deepcopy(revision)
        invalid['plan_revision']['keep_scenarios'].append(scenario_issue)
        with pytest.raises(ValueError, match='must replace at least one blocked scenario'):
            planning.validate_plan(invalid, context)
        return revision

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_reviews=edit_reviews, decide=decide,
                            proposal=proposal)
    state = drive(flow, stop=lambda item: item['stage'] == 'train' and item['pending'] is None, timeout=20)

    assert state['stage'] == 'train'
    assert decisions == [['scenario-1', 'scenario-4', 'scenario-5', 'scenario-6'], retained]
    assert [[row['id'] for row in context['questions']] for role, context in calls if role == 'verify'] == [
        ['scenario-1', 'scenario-2', 'scenario-3'], ['scenario-4', 'scenario-5', 'scenario-6'],
        [draft_issue], ['scenario-7'],
    ]
    assert [row['id'] for row in state['data_plan']['scenarios']] == retained + ['scenario-7']
    assert all('difficulty' not in row for rows in state['dataset'].values() for row in rows)


def test_scorer_disagreement_can_recheck_controls_without_redrafting_the_case(tmp_path, monkeypatch):
    calls, examined = [], []
    target = 'scenario-2'

    def edit_reviews(reviews, context):
        for review, row in zip(reviews, context['questions'], strict=True):
            if row['id'] != target:
                continue
            examined.append(deepcopy(row))
            if len(examined) == 1:
                for test in review['scorer_tests']['0']:
                    test['score'] = 1 - test['score']
            else:
                assert context['review_followups'][target]['stage'] == 'check_scorers'
                assert context['review_followups'][target]['calibration_issues'][0]['control'] == 1

    def decide(context):
        recovery, = context['quality_recovery']['scenarios']
        assert recovery == {'id': target, 'stage': 'check_scorers', 'code': 'control_mismatch', 'subject': 'scorer'}
        return {'action': 'recheck_scenarios', 'scenario_ids': [target], 'reason': 'The original draft may be valid.',
                'objective': 'Check whether the control expected the right outcome.', 'confidence': 1.0}

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_reviews=edit_reviews, decide=decide,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    state = drive(flow, stop=lambda item: item['stage'] == 'train' and item['pending'] is None, timeout=20)
    assert state['stage'] == 'train'
    assert len(examined) == 2 and examined[0] == examined[1]
    assert [role for role, _ in calls].count('build') == 2


def test_planned_trial_receives_only_public_prompts_and_can_return_one_solution(tmp_path, monkeypatch):
    flow = offline_workflow(tmp_path, monkeypatch, {}, [], task_brief=True,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    invoke = agents.invoke
    trial_calls = []

    def review(role, context, **options):
        if role != 'verify':
            return invoke(role, context, **options)
        if context.get('verify_mode') == 'independent_trial':
            trial_calls.append(context)
            assert context['sources'] == [] and 'tools' not in options
            assert [row['id'] for row in context['questions']] == ['question-1', 'question-2']
            assert all(set(turn) == {'prompt'} for row in context['questions'] for turn in row['turns'])
            return {'reply': {'solutions': [{'id': 'question-1', 'answers': ['independent answer'],
                                              'evidence': 'Derived from the prompt.', 'ambiguities': []}]}}
        if [row['id'] for row in context['questions']] != ['scenario-1', 'scenario-2', 'scenario-3']:
            return invoke(role, context, **options)
        if not trial_calls:
            return {'reply': {'trial_ids': ['scenario-1', 'scenario-2']}}
        (solution,) = context['independent_solutions']
        assert solution['id'] == 'scenario-1'
        assert context['available_trial_ids'] == ['scenario-2', 'scenario-3']
        return {'reply': {'reviews': [
            {**passed(row['id'], family=row['family']), 'scorer_tests': fixture_scorer_tests(row)}
            for row in context['questions']
        ]}}

    monkeypatch.setattr(agents, 'invoke', review)
    state = advance_to(flow, 'train')
    assert len(trial_calls) == 1
    assert all(state['dataset'].values())


def test_binary_source_location_refers_to_the_original_not_the_task_brief(tmp_path, monkeypatch):
    original = tmp_path / 'tides.nc'
    original.write_bytes(b'fixture')
    monkeypatch.setattr(source_evidence, 'ResearchSources',
                        lambda _: SimpleNamespace(original=lambda _: original))
    sources = {'tides': {'artifact': {'kind': 'file', 'id': 'tides'}}}
    row = {**question('scenario-1'), 'sources': ['tides'],
           'source_locations': {'tides': [{'locator': 'station A, variable water_level'}]}}
    data.questions([row], sources=sources)
    assert source_evidence.excerpts([row], sources, run_root=tmp_path, goal='Test range.') == {}

    row['source_locations']['tides'] = [{'locator': 'goal', 'quote': 'Test range.'}]
    data.questions([row], sources=sources)
    with pytest.raises(ValueError, match='locator in the original file'):
        source_evidence.excerpts([row], sources, run_root=tmp_path, goal='Test range.')
