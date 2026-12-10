"""Automatic development plans must survive the normal scheduler and review gates."""

from copy import deepcopy
import json

import pytest

from harnessgrad.customization.workflow import agents, data_plan, planning, timeline
from harnessgrad.customization.workflow.contracts import configuration, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.improvement.model import ModelReplyError
from methods.endpoint_client import EndpointError

from test_domain_customization import (drive, fixture_config, fixture_difficulty_plan, fixture_questions,
                                       fixture_scorer_tests)
from test_domain_web_research import GUIDE, PASSAGE, Script, bind_http, execute_inline, use_scripted_models


LABEL_RULE = 'Reverse each label character by character.'
QUANTITY_SCORER = '''def score(answer, params):
    parts = answer.split()
    if len(parts) != 2 or parts[1] != params['unit']:
        return 0
    try:
        return float(float(parts[0]) == params['value'])
    except ValueError:
        return 0
'''


def scenario_plan():
    return {'capabilities': [
        {'name': 'Reverse observation labels', 'scenarios': [
            {'description': 'Reverse a sample label from an observation sheet.', 'purpose': 'train',
             'family': 'observation-sheet'},
            {'description': 'Reverse an equipment tag before an inspection.', 'purpose': 'validation',
             'family': 'equipment-inspection'},
            {'description': 'Reverse a location identifier in a log.', 'purpose': 'train',
             'family': 'location-log'},
        ]},
        {'name': 'Preserve hexadecimal characters', 'scenarios': [
            {'description': 'Preserve repeated digits while reversing a serial number.', 'purpose': 'train',
             'family': 'serial-number'},
            {'description': 'Preserve leading zeroes while reversing an archive key.', 'purpose': 'validation',
             'family': 'archive-key'},
            {'description': 'Preserve letters while reversing a collection reference.', 'purpose': 'train',
             'family': 'collection-reference'},
        ]},
    ]}


def batched_plan(*groups):
    plan = scenario_plan()
    batch_by_index = {index: batch for batch, group in enumerate(groups, 1) for index in group}
    scenarios = [scenario for capability in plan['capabilities'] for scenario in capability['scenarios']]
    for index, scenario in enumerate(scenarios, 1):
        scenario['batch'] = batch_by_index[index]
    return plan


def plan_with_validation_count(count, *, grouped=False):
    plan = batched_plan((1, 2, 3), (4, 5, 6)) if grouped else scenario_plan()
    scenarios = [scenario for capability in plan['capabilities'] for scenario in capability['scenarios']]
    for scenario in scenarios:
        scenario['purpose'] = 'train'
    for scenario in scenarios[-count:]:
        scenario['purpose'] = 'validation'
    return plan


@pytest.mark.parametrize('constraints, message', [
    ({'questions': 5}, 'exactly 5 scenarios'),
    ({'validation_fraction': 0.6}, 'assign 4 of 6 scenarios to validation'),
])
def test_data_plan_rejects_an_explicit_constraint_violation(constraints, message):
    with pytest.raises(ValueError, match=message):
        data_plan.normalize(scenario_plan(), constraints)


def test_data_plan_rejects_duplicate_scenario_descriptions_across_capabilities():
    proposal = scenario_plan()
    first, second = proposal['capabilities']
    second['scenarios'][0]['description'] = first['scenarios'][0]['description'].upper()
    with pytest.raises(ValueError, match='distinct descriptions'):
        data_plan.normalize(proposal, {})


def test_plan_counts_dependency_families_instead_of_scenario_ids():
    proposal = plan_with_validation_count(5)
    validation = [row for capability in proposal['capabilities'] for row in capability['scenarios']
                  if row['purpose'] == 'validation']
    validation[-1]['family'] = validation[0]['family']
    with pytest.raises(ValueError, match='at least 5 independent validation families.*received 4'):
        data_plan.normalize(proposal, {}, require_families=True, acceptance={'alpha': 0.05})
    fixed = {'questions': 6, 'validation_fraction': 0.8}
    assert data_plan.required_validation_families(fixed, {'alpha': 0.05}) == 5
    fixed['validation_fraction'] = 0.65
    validation[0]['purpose'] = 'train'
    validation[-1]['family'] = validation[1]['family']
    assert data_plan.required_validation_families(fixed, {'alpha': 0.05}) is None
    plan = data_plan.normalize(proposal, fixed, require_families=True, acceptance={'alpha': 0.05})
    assert plan['counts'] == {'train': 2, 'validation': 4}
    rows = [{'id': row['id'], 'family': row['family']} for row in plan['scenarios']]
    assert len(data_plan.partition(rows, plan, acceptance={'alpha': 0.05}, constraints=fixed)['validation']) == 4


def test_planned_publication_checks_reviewed_family_membership():
    plan = data_plan.normalize(plan_with_validation_count(5), {}, require_families=True, acceptance={'alpha': 0.05})
    rows = [{'id': row['id'], 'family': row['family']} for row in plan['scenarios']]
    rows[-1]['family'] = rows[1]['family']
    with pytest.raises(ValueError, match='at least 5 independent validation families.*received 4'):
        data_plan.partition(rows, plan, acceptance={'alpha': 0.05})
    rows[-1]['family'] = rows[0]['family']
    with pytest.raises(ValueError, match='cannot span training and validation'):
        data_plan.partition(rows, plan)


def test_validation_extension_plans_by_scenario_without_a_new_full_partition():
    proposal = {'capabilities': [{'name': 'Check tide records', 'scenarios': [
        {'description': 'Read a station record.', 'purpose': 'validation', 'family': 'station-record', 'batch': 1},
        {'description': 'Read a second station record.', 'purpose': 'validation', 'family': 'station-east', 'batch': 2},
    ]}]}
    plan = data_plan.normalize(proposal, {'questions': 2}, purpose='validation', start=10,
                               require_families=True, require_batches=True, acceptance={'alpha': 0.05})
    assert plan['counts'] == {'train': 0, 'validation': 2}
    assert plan['batches'] == [['scenario-10'], ['scenario-11']]
    assert plan['next_scenario'] == 12
    rows = [{'id': row['id'], 'family': row['family']} for row in plan['scenarios']]
    assert data_plan.partition(rows, plan, acceptance={'alpha': 0.05}) == {'train': [], 'validation': rows}


def offline_workflow(tmp_path, monkeypatch, data, calls, *, edit_build=None, edit_reviews=None,
                     decide=None, task_brief=False, alpha=0.25, proposal=None):
    execute_inline(monkeypatch)
    questions = {
        f'scenario-{index}': {key: row[key] for key in ('sources', 'evidence', 'turns')}
        for index, row in enumerate(fixture_questions(10), 1)
    }

    def invoke(role, context, *, timeout, tools=None, pause_requested=None):
        calls.append((role, context))
        if role == 'plan_data':
            return {'reply': fixture_difficulty_plan(scenario_plan() if proposal is None else proposal)}
        if role == 'build':
            scenarios = context['planned_scenarios']
            assert len(scenarios) == context['count']
            rows = {item['id']: deepcopy(questions[item['id']]) for item in scenarios}
            extra = None
            if edit_build:
                extra = edit_build(rows, sum(call_role == 'build' for call_role, _ in calls), context)
            if extra and set(extra) == {'needs_sources'}:
                return {'reply': extra}
            return {'reply': {'questions': rows, **(extra or {})}}
        if role == 'verify':
            assert context['independent_solutions'] == []
            assert context['available_trial_ids'] == [row['id'] for row in context['questions']]
            assert context['planned_review'] is True
            reviews = [
                {'id': row['id'], 'family': row['family'], 'outcome': 'pass', 'reason': 'Fixture approved.',
                 'scorer_tests': fixture_scorer_tests(row)}
                for row in context['questions']
            ]
            if edit_reviews:
                edit_reviews(reviews, context)
            return {'reply': {'reviews': reviews}}
        if role == 'main' and decide:
            return {'reply': decide(context)}
        pytest.fail(f'unexpected agent role {role}')

    monkeypatch.setattr(agents, 'invoke', invoke)
    config = fixture_config(tmp_path)
    config['data'] = data
    config['acceptance']['alpha'] = alpha
    if task_brief:
        config.update(sources=[], task_brief_source=True)
        config['goal'] += ' ' + LABEL_RULE
        config['protocol'].pop('description')
        location = {'locator': 'goal', 'quote': LABEL_RULE}
        for row in questions.values():
            row.update(sources=['task-brief'], source_locations={'task-brief': [location]})
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    return flow


def advance_to(flow, stage):
    for _ in range(50):
        state = flow.store.read()
        if state['stage'] == stage and state['pending'] is None:
            return state
        assert state['error'] is None, state['error']
        flow.step()
    pytest.fail(f'workflow did not reach {stage}')


def timeline_events(flow):
    return [json.loads(line) for line in (flow.store.root / timeline.FILENAME).read_text().splitlines()]


def redraft_held_cases(context):
    return {'action': 'repair_scenarios',
            'scenario_ids': [item['id'] for item in context['quality_recovery']['scenarios']],
            'reason': 'The independent check found a question or scoring problem.',
            'objective': 'Repair just the affected drafts.', 'confidence': 1.0}


def finish_data_with_recovery(flow):
    state = drive(flow, stop=lambda item: item['stage'] == 'train' and item['pending'] is None, timeout=30)
    assert state['stage'] == 'train', state.get('error')
    return state


@pytest.mark.parametrize('constraints', [
    {}, {'questions': 6}, {'validation_fraction': 0.3}, {'questions': 6, 'validation_fraction': 0.3},
], ids=['both-automatic', 'fixed-count', 'fixed-validation-fraction', 'both-fixed'])
def test_initial_plan_drives_batched_construction_and_publication(tmp_path, monkeypatch, constraints):
    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 2, **constraints}, calls)
    plan = advance_to(flow, 'build')['data_plan']
    assert [role for role, _ in calls] == ['plan_data']
    assert calls[0][1]['constraints'] == {**constraints, 'batch_size': 2}
    assert calls[0][1]['minimum_validation_families'] == 2
    assert plan['counts'] == {'train': 4, 'validation': 2}
    assert [item['id'] for item in plan['scenarios']] == [f'scenario-{index}' for index in range(1, 7)]
    assert {(item['task_kind'], item['turn_count']) for item in plan['scenarios']} == {('text', 1)}
    assert {item['capability'] for item in plan['scenarios']} == {
        capability['name'] for capability in scenario_plan()['capabilities']
    }

    resumed = Workflow(flow.store.root, env={})
    state = advance_to(resumed, 'train')
    assert state['data_plan'] == plan
    batches = [context['planned_scenarios'] for role, context in calls if role == 'build']
    assert batches == [plan['scenarios'][start:start + 2] for start in range(0, 6, 2)]
    assert [context['available_trial_ids'] for role, context in calls if role == 'verify'] == [
        [item['id'] for item in batch] for batch in batches
    ]
    assert sum(role == 'plan_data' for role, _ in calls) == 1
    assert state['validation_version']['count'] == 2
    for side in ('train', 'validation'):
        expected = {item['id']: item['capability'] for item in plan['scenarios'] if item['purpose'] == side}
        assert {row['id']: row['category'] for row in state['dataset'][side]} == expected
    assert {row['family'] for row in state['dataset']['train']}.isdisjoint(
        row['family'] for row in state['dataset']['validation']
    )


def test_initial_planner_repairs_missing_batches_and_small_validation_plan(tmp_path, monkeypatch):
    execute_inline(monkeypatch)
    config = fixture_config(tmp_path)
    config['data'] = {}
    config['acceptance']['alpha'] = 0.05
    unbatched = fixture_difficulty_plan(plan_with_validation_count(5))
    too_few = fixture_difficulty_plan(plan_with_validation_count(4, grouped=True))
    valid = fixture_difficulty_plan(plan_with_validation_count(5, grouped=True))

    def propose(context):
        assert context['minimum_validation_families'] == 5
        assert context['build_timeout_s'] == 20
        assert context['require_difficulty']
        return unbatched

    def add_batches(context):
        assert context['contract_repair']['previous_reply'] == unbatched
        assert 'positive batch number' in context['contract_repair']['error']
        return too_few

    def correct(context):
        assert context['minimum_validation_families'] == 5
        assert context['contract_repair']['previous_reply'] == too_few
        assert 'at least 5 independent validation' in context['contract_repair']['error']
        return valid

    planner = Script(propose, add_batches, correct)
    use_scripted_models(monkeypatch, {'plan_data': planner})
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))

    state = advance_to(flow, 'build')
    assert len(planner.calls) == 3
    assert state['data_plan']['counts'] == {'train': 1, 'validation': 5}
    assert list(map(len, state['data_plan']['batches'])) == [3, 3]


@pytest.mark.parametrize('constraints, expected', [
    ({}, [(2, 3, 5), (1, 4, 6)]),
    ({'batch_size': 2}, [(2, 3), (5,), (1, 4), (6,)]),
], ids=['planner-sized', 'user-capped'])
def test_initial_construction_follows_the_planners_group_boundaries(tmp_path, monkeypatch, constraints, expected):
    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, constraints, calls,
                            proposal=batched_plan((2, 3, 5), (1, 4, 6)))
    state = advance_to(flow, 'train')
    assert state['data_plan']['batches'] == [
        ['scenario-2', 'scenario-3', 'scenario-5'], ['scenario-1', 'scenario-4', 'scenario-6'],
    ]
    planned_ids = [[f'scenario-{index}' for index in batch] for batch in expected]
    assert [[item['id'] for item in context['planned_scenarios']]
            for role, context in calls if role == 'build'] == planned_ids
    assert [[item['id'] for item in context['questions']]
            for role, context in calls if role == 'verify'] == planned_ids
    assert sum(role == 'plan_data' for role, _ in calls) == 1
    assert sum(map(len, state['dataset'].values())) == 6


def test_partial_planned_batch_is_verified_before_drafting_its_remaining_cases(tmp_path, monkeypatch):
    calls = []

    def submit_ready_drafts(rows, attempt, context):
        if attempt == 1:
            rows.pop('scenario-5')
        elif 'scenario-5' in rows:
            assert 'scenario-5' not in context['planned_repairs']

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=submit_ready_drafts,
                            proposal=batched_plan((2, 3, 5), (1, 4, 6)))
    state = advance_to(flow, 'train')
    progress = [
        (role, [row['id'] for row in context['planned_scenarios' if role == 'build' else 'questions']])
        for role, context in calls if role in ('build', 'verify')
    ]
    assert progress == [
        ('build', ['scenario-2', 'scenario-3', 'scenario-5']),
        ('verify', ['scenario-2', 'scenario-3']),
        ('build', ['scenario-5']),
        ('verify', ['scenario-5']),
        ('build', ['scenario-1', 'scenario-4', 'scenario-6']),
        ('verify', ['scenario-1', 'scenario-4', 'scenario-6']),
    ]
    assert sum(map(len, state['dataset'].values())) == 6


def test_goal_only_case_can_be_cited_without_copying_goal_into_sources(tmp_path, monkeypatch):
    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, task_brief=True)
    drafting = advance_to(flow, 'verify')
    trial_source, = flow._draft_sources(drafting, trial_rows=drafting['draft'])
    trial_excerpt, = trial_source['excerpts']
    assert trial_source['id'] == 'task-brief'
    assert trial_excerpt['text'] == LABEL_RULE
    state = advance_to(flow, 'train')
    brief, = state['sources']
    assert brief['id'] == 'task-brief' and brief['text_from'] == 'goal' and 'text' not in brief
    goal = state['config']['goal']
    for role, context in calls:
        if role not in ('plan_data', 'build', 'verify'):
            continue
        if role == 'verify':
            cited, = context['sources']
            assert {key: cited[key] for key in brief} == brief
            excerpt, = cited['excerpts']
            assert excerpt['locator'] == 'goal'
            assert excerpt['offset'] == goal.index(LABEL_RULE)
            assert excerpt['text'] == LABEL_RULE
        else:
            assert context['sources'] == [brief]
        assert context['goal'] == goal
        assert 'actor_contract' not in context
        assert context.get('objective') != goal
        assert 'description' not in context['protocol']
    assert all(row['sources'] == ['task-brief'] for rows in state['dataset'].values() for row in rows)


def test_source_grounding_repairs_only_ungrounded_scenarios(tmp_path, monkeypatch):
    unsupported = ' Treat the first two characters as the station identifier.'

    def edit_build(rows, attempt, _context):
        if attempt == 1:
            rows['scenario-2']['source_locations']['task-brief'][0]['locator'] = 'invented-section'
            fabricated = rows['scenario-5']['source_locations']['task-brief'][0]
            fabricated['quote'] = 'The first two characters are the station code.'
            rows['scenario-3'].pop('source_locations')
            rows['scenario-3']['sources'] = []
            rows['scenario-3']['evidence'] = 'The prompt supplies the full label and says to reverse it.'
            rows['scenario-4']['turns'][0]['prompt'] += unsupported

    def edit_reviews(reviews, context):
        for review, question in zip(reviews, context['questions'], strict=True):
            if question['turns'][0]['prompt'].endswith(unsupported):
                assert context['sources'][0]['excerpts'][0]['text'] == LABEL_RULE
                review.update(outcome='reject:unsupported', subject='question',
                              reason='The cited rule does not identify a station code.')

    def decide(context):
        if 'quality_recovery' in context:
            return redraft_held_cases(context)
        return {'action': 'retry', 'scenario_ids': context['build_reply_recovery']['scenario_ids'],
                'reason': 'The citation shape can be corrected.',
                'objective': 'Repair the two invalid citations.', 'confidence': 1.0}

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=edit_build,
                            edit_reviews=edit_reviews, task_brief=True, decide=decide)
    state = finish_data_with_recovery(flow)
    builds = [context for role, context in calls if role == 'build']
    repairs = {sid: repair for ctx in builds[1:] for sid, repair in ctx['planned_repairs'].items()}
    assert {sid: repair['phase'] for sid, repair in repairs.items()} == {
        'scenario-2': 'build', 'scenario-4': 'verify', 'scenario-5': 'build',
    }
    assert 'station code' in repairs['scenario-4']['error']
    assert len(builds) == 3
    reviews = [[row['id'] for row in context['questions']] for role, context in calls if role == 'verify']
    assert reviews == [['scenario-1', 'scenario-3', 'scenario-4', 'scenario-6'],
                       ['scenario-2', 'scenario-5'], ['scenario-4']]
    published = {row['id']: row for rows in state['dataset'].values() for row in rows}
    assert len(published) == 6
    assert published['scenario-3']['sources'] == []
    assert not published['scenario-4']['turns'][0]['prompt'].endswith(unsupported)


def test_partial_draft_repairs_only_missing_or_invalid_planned_scenarios(tmp_path, monkeypatch):
    def mixed_draft(rows, attempt, _context):
        if attempt == 1:
            rows.pop('scenario-2')
            rows['scenario-3']['sources'] = ['unknown-source']

    def reschedule(context):
        assert context['draft_plan']['drafts_awaiting_decision'] == ['scenario-3']
        return {'action': 'reschedule', 'scenario_batches': [['scenario-2'], ['scenario-3']],
                'objective': 'Draft the ready case before repairing the rejected citation.',
                'reason': 'The unused case has complete evidence.', 'confidence': 1}

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=mixed_draft, decide=reschedule)
    prepared = advance_to(flow, 'build')
    plan = prepared['data_plan']
    flow.step()
    flow.step()
    resumed = Workflow(flow.store.root, env={})
    state = finish_data_with_recovery(resumed)
    assert state['data_plan'] == plan
    assert sum(role == 'plan_data' for role, _ in calls) == 1
    builds = [context for role, context in calls if role == 'build']
    assert [context['planned_scenarios'] for context in builds] == [
        plan['scenarios'], plan['scenarios'][1:2], plan['scenarios'][2:3]]
    assert builds[1]['planned_repairs'] == {}
    assert set(builds[2]['planned_repairs']) == {'scenario-3'}
    assert builds[2]['planned_repairs']['scenario-3']['phase'] == 'build'
    assert 'unknown source' in builds[2]['planned_repairs']['scenario-3']['error']
    reviews = [context['questions'] for role, context in calls if role == 'verify']
    assert [[row['id'] for row in batch] for batch in reviews] == [
        ['scenario-1', 'scenario-4', 'scenario-5', 'scenario-6'],
        ['scenario-2'],
        ['scenario-3'],
    ]
    assert all(context['sources'] == prepared['sources'] for context in builds)
    assert [role for role, _ in calls].count('main') == 1
    assert state['sources'] == prepared['sources']
    assert sum(map(len, state['dataset'].values())) == 6
    events = timeline_events(flow)
    records = [entry for entry in events if entry['event'] == 'scenario']
    assert any(row['status'] == 'failed' and row['fields'].get('scenario_id') == 'scenario-3'
               and row['fields'].get('code') == 'citation_unknown_source' for row in records)
    assert any(row['status'] == 'skipped' and row['fields'].get('scenario_id') == 'scenario-2'
               and row['fields'].get('code') == 'draft_deferred' for row in records)
    assert set().union(*(row['fields']['scenario_ids'] for row in records
                         if row['fields'].get('operation') == 'approve')) == {item['id'] for item in plan['scenarios']}
    assert any(row['event'] == 'data_publication' and row['fields'].get('train') == 4
               and row['fields'].get('validation') == 2 for row in events)


def test_planned_task_type_and_turn_mismatches_repair_only_affected_questions(tmp_path, monkeypatch):
    def change_task_shapes(rows, attempt, _context):
        if attempt == 1:
            rows['scenario-2']['turns'] *= 2
            rows['scenario-5'].pop('turns')
            rows['scenario-5']['case'] = {'kind': 'files'}

    def repair_together(context):
        assert context['draft_plan']['drafts_awaiting_decision'] == ['scenario-2', 'scenario-5']
        return {'action': 'reschedule', 'scenario_batches': [['scenario-2', 'scenario-5']],
                'objective': 'Rebuild both cases using their planned text shape.',
                'reason': 'The two rejected cases share the same correction.', 'confidence': 1}

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=change_task_shapes, decide=repair_together)
    state = finish_data_with_recovery(flow)
    repairs = [context['planned_repairs'] for role, context in calls if role == 'build'][1]
    assert set(repairs) == {'scenario-2', 'scenario-5'}
    assert {repair['phase'] for repair in repairs.values()} == {'build'}
    reviewed = [[row['id'] for row in context['questions']] for role, context in calls if role == 'verify']
    assert reviewed == [['scenario-1', 'scenario-3', 'scenario-4', 'scenario-6'], ['scenario-2', 'scenario-5']]
    assert all(len(row['turns']) == 1 for partition in state['dataset'].values() for row in partition)


def test_failed_builtin_control_repairs_one_case_and_reuses_shared_scorer(tmp_path, monkeypatch):
    quantity = {'kind': 'text', 'code': QUANTITY_SCORER}
    expected = {'scenario-1': (2.4, '2.40', 'Convert 240 cm to meters (100 cm = 1 m). Answer in 米.'),
                'scenario-2': (1800, '1800.0', 'A pulse travels at 1500 m/s for 2.4 seconds round trip. '
                                                'Give the one-way distance in 米.')}

    def edit_build(rows, attempt, context):
        for sid in rows.keys() & expected.keys():
            value, _, prompt = expected[sid]
            rule = {'kind': 'command', 'scorer': 'meters', 'params': {'value': value, 'unit': '米'}}
            if sid == 'scenario-2' and attempt == 1:
                rule = {'kind': 'exact', 'answers': ['1800 米'], 'case_sensitive': True}
            rows[sid] = {'sources': [], 'evidence': 'Compute the distance from the information in the question.',
                         'turns': [{'prompt': prompt, 'scoring': rule}]}
        if attempt == 1:
            return {'scorers': {'meters': quantity}}
        assert context['scorers'] == {'meters': quantity}
        return {}

    def edit_reviews(reviews, context):
        assert context['scorers'] == {'meters': quantity}
        for review in reviews:
            if review['id'] in expected:
                value, equivalent, _ = expected[review['id']]
                review['scorer_tests'] = {'0': [
                    {'answer': f'{value} 米', 'score': 1},
                    {'answer': f'{equivalent} 米', 'score': 1},
                    {'answer': f'{value} 秒', 'score': 0},
                ]}

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=edit_build,
                            edit_reviews=edit_reviews, decide=redraft_held_cases)
    state = finish_data_with_recovery(flow)
    assert state['scorers'] == {'meters': quantity}
    first, repaired = [context for role, context in calls if role == 'build']
    assert [item['id'] for item in first['planned_scenarios']] == [
        f'scenario-{index}' for index in range(1, 7)]
    assert [item['id'] for item in repaired['planned_scenarios']] == ['scenario-2']
    assert repaired['planned_repairs']['scenario-2']['phase'] == 'scorer'
    assert [{row['id'] for row in ctx['questions']} for role, ctx in calls if role == 'verify'] == [
        {f'scenario-{index}' for index in range(1, 7)}, {'scenario-2'}]

    published = {row['id']: row for part in state['dataset'].values() for row in part}
    for sid, (value, _, _) in expected.items():
        assert published[sid]['turns'][0]['scoring'] == {
            'kind': 'command', 'scorer': 'meters', 'params': {'value': value, 'unit': '米'}}
    snapshot_path = flow.store.root / 'validation-versions' / (state['validation_version']['sha256'] + '.json')
    assert read_json(snapshot_path)['scorers'] == {'meters': quantity}
    changed = deepcopy(state)
    changed['scorers']['meters']['code'] = 'def score(answer, params): return 1'
    with pytest.raises(ValueError, match='validation'):
        flow._check_validation_version(changed)


def test_fixed_count_plan_repairs_scorer_and_keeps_the_rest_of_its_batch(tmp_path, monkeypatch):
    proposal = scenario_plan()
    del proposal['capabilities'][1:]
    for index, scenario in enumerate(proposal['capabilities'][0]['scenarios']):
        scenario['batch'] = 1 if index < 2 else 2
    sid = 'scenario-1'

    def edit_build(drafts, _attempt, context):
        if sid not in drafts:
            return
        repairs = context['planned_repairs']
        if repairs:
            assert set(drafts) == set(repairs) == {sid}
            assert repairs[sid]['phase'] == 'scorer'
            assert {'answer': 'y', 'score': 1} in repairs[sid]['controls']['0']
        drafts[sid]['turns'][0].update(
            prompt='Is 1 + 1 equal to 2? Answer Y or y.',
            scoring={'kind': 'exact', 'answers': ['Y'], 'case_sensitive': not repairs},
        )

    def edit_reviews(reviews, _context):
        for review in reviews:
            if review['id'] == sid:
                review['scorer_tests']['0'].append({'answer': 'y', 'score': 1})

    calls = []
    constraints = {'questions': 3, 'validation_fraction': 0.3, 'batch_size': 2}
    flow = offline_workflow(tmp_path, monkeypatch, constraints, calls, proposal=proposal,
                            edit_build=edit_build, edit_reviews=edit_reviews, decide=redraft_held_cases)
    state = finish_data_with_recovery(flow)
    batches = [['scenario-1', 'scenario-2'], ['scenario-3'], ['scenario-1']]
    assert [[item['id'] for item in context['planned_scenarios']] for role, context in calls if role == 'build'] == batches
    assert [[row['id'] for row in context['questions']] for role, context in calls if role == 'verify'] == batches
    published = {row['id']: row for part in state['dataset'].values() for row in part}
    assert published[sid]['turns'][0]['scoring']['case_sensitive'] is False
    rows = fixture_questions(3)
    for index in (1, 2):
        row = published[f'scenario-{index + 1}']
        assert {field: row[field] for field in ('sources', 'evidence', 'turns')} == {
            field: rows[index][field] for field in ('sources', 'evidence', 'turns')}
    publication = next(event for event in state['events'] if event['kind'] == 'data_published')
    assert publication['attempted'] == publication['approved'] == 3


def test_planned_batch_deadline_returns_to_main_for_recovery(tmp_path, monkeypatch):
    decisions = []

    def time_out_second_batch(_rows, attempt, _context):
        if attempt == 2:
            raise EndpointError('method endpoint deadline prevents retry after 1 attempt(s)', attempts=1)

    def recover(context):
        failure = context['failed_operation']
        assert failure['awaiting'] == 'build'
        assert failure['diagnostics']['transport_attempts'] == 1
        assert context['execution_profile']['build']['recent'][-1]['timeout_s'] == 20
        assert context['draft_plan']['approved_scenarios'] == ['scenario-1', 'scenario-2']
        policy = context['execution_policy']
        if policy['role_timeouts'].get('build') == 45:
            assert 'retry' in context['allowed_actions']
            decisions.append('retry')
            return {'action': 'retry', 'reason': 'The original batch has a longer time allowance.',
                    'objective': 'Complete the outstanding batch.', 'confidence': 1}
        assert 'adjust_execution' in context['allowed_actions']
        decisions.append('adjust_execution')
        return {'action': 'adjust_execution', 'role_timeouts': {'build': 45}, 'confidence': 1,
                'reason': 'The construction call exhausted its deadline.',
                'objective': 'Give this construction batch time to finish.'}

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 2}, calls,
                            edit_build=time_out_second_batch, decide=recover)
    failed = advance_to(flow, 'plan')
    failed_job = failed['failed_operation']['job']
    assert failed_job in failed['build_research_jobs']
    assert [role for role, _ in calls] == ['plan_data', 'build', 'verify', 'build']

    for _ in range(4):
        flow.step()
    retried = flow.store.read()
    retry = read_json(flow.store.root / 'jobs' / retried['pending']['id'] / 'request.json')['payload']
    assert decisions == ['adjust_execution', 'retry']
    assert retry['timeout'] == 45
    assert failed_job in retry['tool_policy']['research_jobs']
    assert retried['planned_work'] == failed['planned_work']

    state = advance_to(flow, 'train')
    builds = [[item['id'] for item in context['planned_scenarios']]
              for role, context in calls if role == 'build']
    assert builds == [
        ['scenario-1', 'scenario-2'],
        ['scenario-3', 'scenario-4'],
        ['scenario-3', 'scenario-4'],
        ['scenario-5', 'scenario-6'],
    ]
    assert sum(map(len, state['dataset'].values())) == 6


def invalid_build_reply(*, envelope='other', json_error='expected_value'):
    return ModelReplyError(diagnostics={'failure': 'invalid_json', 'envelope': envelope, 'json_error': json_error},
                           usage={})


def test_main_defers_only_remaining_cases_and_uses_other_batches(tmp_path, monkeypatch):
    calls = []
    plan = batched_plan((1, 2, 3), (4, 5, 6))

    def fail_first_batch(rows, attempt, _context):
        if attempt == 1:
            job = flow.store.read()['pending']['id']
            atomic(flow.store.root / 'jobs' / job / 'drafts' / 'scenario-1.json', {
                'scenario_id': 'scenario-1', 'question': rows['scenario-1'],
                'scorers': {}, 'research_sources': [],
            })
            raise agents.MainDecisionError('Fixture construction timeout.', usage={}, repairs=[],
                                           role='build', failure='build_timeout')

    def decide(context):
        if recovery := context.get('build_reply_recovery'):
            assert recovery['checkpointed_scenario_ids'] == ['scenario-1']
            assert recovery['scenario_ids'] == ['scenario-2', 'scenario-3']
            assert 'defer_batch' in context['allowed_actions']
            return {'action': 'defer_batch', 'reason': 'An independent batch can use the current sources.',
                    'objective': 'Verify useful work and draft the independent batch.', 'confidence': 1.0}
        assert 'retry' not in context['allowed_actions']
        return {'action': 'incomplete', 'reason': 'The deferred cases still need evidence.',
                'unresolved': ['Two deferred cases need evidence.'], 'attempted': ['Verified checkpoint and next batch.'],
                'confidence': 1.0}

    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 3}, calls,
                            edit_build=fail_first_batch, decide=decide, proposal=plan)
    for _ in range(30):
        if flow.step() == 'incomplete':
            break
    state = flow.store.read()
    assert state['stage'] == 'incomplete'
    builds = [[item['id'] for item in context['planned_scenarios']] for role, context in calls if role == 'build']
    assert builds == [['scenario-1', 'scenario-2', 'scenario-3'], ['scenario-4', 'scenario-5', 'scenario-6']]
    work = state['planned_work']
    assert {sid for sid, status in work.items() if 'approved' in status} == {
        'scenario-1', 'scenario-4', 'scenario-5', 'scenario-6'}
    assert {sid for sid, status in work.items() if status.get('deferred')} == {'scenario-2', 'scenario-3'}
    assert not any(state['dataset'].values())


def test_main_can_defer_part_of_last_failed_batch(tmp_path, monkeypatch):
    calls = []
    plan = batched_plan((1, 2, 3), (4, 5, 6))
    remaining = ['scenario-4', 'scenario-5', 'scenario-6']

    def fail_last_batch(_rows, attempt, _context):
        if attempt == 2:
            raise invalid_build_reply()

    def decide(context):
        if recovery := context.get('build_reply_recovery'):
            assert 'defer_batch' in context['allowed_actions']
            assert recovery['defer_keep_runnable_scenario_ids'] == remaining
            decision = {'action': 'defer_batch', 'reason': 'One case can use the current sources.',
                        'objective': 'Draft the case that can run.', 'confidence': 1.0}
            with pytest.raises(ValueError, match='leave at least one listed runnable scenario'):
                planning.validate_plan(decision, context)
            return {**decision, 'scenario_ids': remaining[:2]}
        return {'action': 'incomplete', 'reason': 'The other cases still need evidence.',
                'unresolved': ['Two deferred cases need evidence.'], 'attempted': ['Verified the runnable case.'],
                'confidence': 1.0}

    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 3}, calls,
                            edit_build=fail_last_batch, decide=decide, proposal=plan)
    for _ in range(30):
        if flow.step() == 'incomplete':
            break
    state = flow.store.read()
    assert state['stage'] == 'incomplete'
    builds = [[item['id'] for item in context['planned_scenarios']] for role, context in calls if role == 'build']
    assert builds == [['scenario-1', 'scenario-2', 'scenario-3'], remaining, ['scenario-6']]
    assert state['planned_work']['scenario-6']['approved']['id'] == 'scenario-6'
    assert all(state['planned_work'][sid]['deferred'] for sid in remaining[:2])


@pytest.mark.parametrize('failure_type', ['invalid_json', 'build_timeout'])
def test_failed_planned_build_retries_main_selected_scenarios(tmp_path, monkeypatch, failure_type):
    calls = []
    selected = ['scenario-5', 'scenario-6']
    search_query = 'Synthetic equipment labels'
    search_receipt = {}
    download_receipt = {}
    location = {'locator': 'content', 'offset': 0, 'length': len(PASSAGE)}
    connections = bind_http(monkeypatch, {GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})})

    def fail_second_batch(rows, attempt, context):
        if attempt == 2:
            if failure_type == 'invalid_json':
                raise invalid_build_reply()
            raise agents.MainDecisionError('Construction ran out of time while using a tool', usage={}, repairs=[],
                                           role='build', failure='build_timeout')
        if attempt == 3:
            sid = download_receipt['source_id']
            rows[selected[0]].update(sources=[sid], source_locations={sid: [location]})
        if attempt == 4:
            assert context['known_source_locations'] == {download_receipt['source_id']: [location]}

    def recover(context):
        failure = context['failed_operation']
        recovery = context['build_reply_recovery']
        assert failure['awaiting'] == 'build'
        assert failure['diagnostics']['failure'] == failure_type
        assert recovery['scenario_ids'] == ['scenario-4', *selected]
        assert recovery['count'] == 3 and recovery['timeout_s'] == 20
        assert recovery['elapsed_s'] >= 0
        assert failure['job'] in recovery['research_jobs']
        assert recovery['new_source_ids'] == [download_receipt['source_id']]
        assert context['draft_plan']['approved_scenarios'] == ['scenario-1', 'scenario-2', 'scenario-3']
        assert context['draft_plan']['repair_phases'] == {}
        assert 'retry' in context['allowed_actions']
        return {'action': 'retry', 'job_id': failure['job'], 'scenario_ids': selected, 'confidence': 1,
                'reason': 'Isolate the selected cases after the construction job failed.',
                'objective': 'Submit one JSON object for the selected cases.'}

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=fail_second_batch, decide=recover,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    invoke = agents.invoke

    def invoke_with_search(role, context, *, timeout, tools=None, pause_requested=None):
        if role == 'build':
            assigned = [item['id'] for item in context['planned_scenarios']]
            if assigned == ['scenario-4', *selected]:
                search_receipt.update(tools.record_search(
                    {'provider': 'qwen', 'queries': [search_query],
                     'results': [{'url': 'https://docs.example/labels', 'title': 'Equipment labels'}]}))
                download_receipt.update(tools.call('download_file', {'url': GUIDE}, timeout=timeout))
            elif assigned == selected:
                saved, = context['previous_research']['searches']
                assert saved['search_id'] == search_receipt['search_id']
                assert saved['queries'] == [search_query]
                assert [row['id'] for row in context['previous_research']['sources']] == [
                    download_receipt['source_id']]
        return invoke(role, context, timeout=timeout, tools=tools, pause_requested=pause_requested)

    monkeypatch.setattr(agents, 'invoke', invoke_with_search)
    plan = advance_to(flow, 'build')['data_plan']
    failed = advance_to(flow, 'plan')
    checkpoints = failed['planned_work']
    assert set(checkpoints) == {'scenario-1', 'scenario-2', 'scenario-3'}
    assert all('approved' in entry for entry in checkpoints.values())
    failed_job = failed['failed_operation']['job']
    assert read_json(flow.store.root / 'jobs' / failed_job / 'search-results'
                     / f"{search_receipt['search_id']}.json") == search_receipt

    resumed = Workflow(flow.store.root, env={})
    resumed.step()
    resumed.step()
    retried = resumed.store.read()
    retry = read_json(resumed.store.root / 'jobs' / retried['pending']['id'] / 'request.json')['payload']
    assert retry['context']['count'] == len(selected)
    assert [item['id'] for item in retry['context']['planned_scenarios']] == selected
    assert retried['planned_work'] == checkpoints
    state = advance_to(resumed, 'train')
    assert state['data_plan'] == plan
    assert sum(role == 'main' for role, _ in calls) == 1
    builds = [[item['id'] for item in context['planned_scenarios']]
              for role, context in calls if role == 'build']
    assert builds == [['scenario-1', 'scenario-2', 'scenario-3'],
                      ['scenario-4', *selected], selected, ['scenario-4']]
    published = {row['id']: row for rows in state['dataset'].values() for row in rows}
    assert published.keys() == {item['id'] for item in plan['scenarios']}
    assert all(published[sid] == entry['approved'] for sid, entry in checkpoints.items())
    assert connections == [GUIDE]


@pytest.mark.parametrize('narrow', [False, True], ids=['end-incomplete', 'narrow-after-failure'])
def test_main_decides_after_repeated_invalid_planned_build_reply(tmp_path, monkeypatch, narrow):
    calls = []
    original = ['scenario-4', 'scenario-5', 'scenario-6']
    narrowed = ['scenario-5']

    def fail_after_approved_batch(_rows, attempt, _context):
        if attempt > 1:
            raise invalid_build_reply()

    def recover(context):
        recovery = context['build_reply_recovery']
        assigned = recovery['scenario_ids']
        decision = {'action': 'retry', 'confidence': 1,
                    'reason': 'Try an explicit response format reminder for this batch.',
                    'objective': 'Return one JSON object for the assigned scenarios.'}
        if recovery.get('same_scope_parser_error_seen'):
            if narrow and assigned == original:
                return {**decision, 'scenario_ids': narrowed}
            assert 'retry' in context['allowed_actions']
            return {'action': 'incomplete', 'confidence': 1,
                    'reason': 'Same format failure after corrective construction retry.',
                    'unresolved': ['No usable draft reply.'], 'attempted': ['Format correction.']}
        return decision

    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 3}, calls,
                            edit_build=fail_after_approved_batch, decide=recover)
    failed = advance_to(flow, 'plan')
    for _ in range(12):
        if flow.step() == 'incomplete':
            break
    state = flow.store.read()
    assert state['stage'] == 'incomplete'
    assert state['pending'] is None
    assert state['data_plan'] == failed['data_plan']
    assert state['planned_work'] == failed['planned_work']
    failed_operation = state['failed_operation']
    assert failed_operation['diagnostics']['failure'] == 'invalid_json'
    assert failed_operation['build_reply_recovery']['same_scope_parser_error_seen'] is True
    assignments = [[item['id'] for item in context['planned_scenarios']]
                   for role, context in calls if role == 'build']
    retries = [original, narrowed, narrowed] if narrow else [original]
    assert assignments == [['scenario-1', 'scenario-2', 'scenario-3'], original, *retries]
    assert sum(role == 'main' for role, _ in calls) == (4 if narrow else 2)
    report = read_json(flow.store.root / 'delivery.json')
    assert report['status'] == 'incomplete'
    assert report['reason'] == 'Same format failure after corrective construction retry.'
    events = timeline_events(flow)
    failed_jobs = {row['job'] for row in events if row['event'] == 'job' and row['status'] == 'failed'}
    decisions = [row for row in events if row['event'] == 'main_decision']
    assert decisions and all(row['fields']['linked_job'] in failed_jobs for row in decisions)
    retries = [row for row in events if row['event'] == 'job' and row['status'] == 'scheduled'
               and 'linked_job' in row['fields']]
    assert len(retries) == len(assignments) - 2
    assert all(row['fields']['linked_job'] in failed_jobs for row in retries)
    assert any(row['event'] == 'workflow' and row['status'] == 'incomplete' for row in events)
    assert report['reason'] not in (flow.store.root / timeline.FILENAME).read_text()


@pytest.mark.parametrize('second_error', ['expected_colon', 'expected_comma'], ids=['different-format', 'same-format'])
def test_corrective_build_reply_can_reuse_archived_source(tmp_path, monkeypatch, second_error):
    calls = []
    source = {}
    connections = bind_http(monkeypatch, {GUIDE: (200, PASSAGE.encode(), {'Content-Type': 'text/plain'})})

    def fail_before_third_reply(_rows, attempt, _context):
        if attempt < 3:
            raise invalid_build_reply(envelope='object_prefix',
                                      json_error='expected_comma' if attempt == 1 else second_error)

    def recover(context):
        recovery = context['build_reply_recovery']
        assert recovery['new_source_ids'] == ([source['source_id']] if source else [])
        decision = {'action': 'retry', 'confidence': 1,
                    'objective': 'Use the available observation material and return the requested JSON.',
                    'reason': 'The builder can revisit its assigned task using the available source.'}
        expected_stall = bool(source) and second_error == 'expected_comma'
        assert recovery.get('same_scope_parser_error_seen', False) is expected_stall
        if expected_stall:
            decision['scenario_ids'] = recovery['scenario_ids'][:2]
        return decision

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls,
                            edit_build=fail_before_third_reply, decide=recover)
    invoke = agents.invoke

    def invoke_with_download(role, context, *, timeout, tools=None, pause_requested=None):
        if role == 'build':
            completed_calls = sum(previous == 'build' for previous, _ in calls)
            if completed_calls == 1:
                source.update(tools.call('download_file', {'url': GUIDE}, timeout=timeout))
            elif completed_calls == 2:
                assert [row['id'] for row in context['previous_research']['sources']] == [source['source_id']]
        return invoke(role, context, timeout=timeout, tools=tools, pause_requested=pause_requested)

    monkeypatch.setattr(agents, 'invoke', invoke_with_download)
    advance_to(flow, 'plan')
    flow.step()
    flow.step()
    flow.step()
    assert flow.store.read()['stage'] == 'plan'
    flow.step()
    flow.step()
    state = advance_to(flow, 'train')
    assert sum(map(len, state['dataset'].values())) == 6
    assert [role for role, _ in calls].count('main') == 2
    assert connections == [GUIDE]


def test_planned_local_source_gap_allows_other_scenarios_to_finish(tmp_path, monkeypatch):
    target = 'scenario-2'

    def gap_in_first_batch(rows, attempt, _context):
        if attempt == 1:
            rows[target] = {'needs_sources': 'Need an observation sheet.'}

    def retry(context):
        assert context['draft_plan']['pending_scenarios'] == [target]
        assert len(context['draft_plan']['approved_scenarios']) == 5
        return {'action': 'research_scenarios', 'scenario_ids': [target],
                'reason': 'Look for an alternate observation sheet.',
                'objective': 'Complete the missing scenario from an available source.', 'confidence': 1}

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 2}, calls,
                            edit_build=gap_in_first_batch, decide=retry)
    advance_to(flow, 'plan')
    flow.step()
    flow.step()
    state = advance_to(flow, 'train')
    builds = [[item['id'] for item in context['planned_scenarios']]
              for role, context in calls if role == 'build']
    assert builds == [['scenario-1', target], ['scenario-3', 'scenario-4'], ['scenario-5', 'scenario-6'], [target]]
    assert sum(map(len, state['dataset'].values())) == 6


def test_source_gap_for_a_whole_planned_group_does_not_block_another_group(tmp_path, monkeypatch):
    calls = []
    blocked = ['scenario-1', 'scenario-2', 'scenario-3']
    independent = ['scenario-4', 'scenario-5', 'scenario-6']

    def build(rows, attempt, _context):
        if attempt == 1:
            assert list(rows) == blocked
            return {'needs_sources': 'An observation sheet is missing for all these questions.'}

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=build,
                            proposal=batched_plan((1, 2, 3), (4, 5, 6)))
    failed = advance_to(flow, 'plan')
    assert [item['id'] for role, context in calls if role == 'build'
            for item in context['planned_scenarios']] == [*blocked, *independent]
    work = failed['planned_work']
    assert all(work[scenario]['repair']['phase'] == 'sources' for scenario in blocked)
    assert all('approved' in work[scenario] for scenario in independent)
    assert failed['failed_operation']['diagnostics']['scenario_ids'] == blocked


def test_verifier_rejection_of_runner_details_rebuilds_only_that_scenario(tmp_path, monkeypatch):
    target = 'scenario-2'
    delivery = ' Write the reversed label to answer.txt.'

    def edit_build(rows, attempt, context):
        if attempt == 1:
            rows[target]['turns'][0]['prompt'] += delivery
        else:
            repair = context['planned_repairs'][target]
            assert repair['phase'] == 'verify'
            assert 'answer.txt' in repair['error']
            assert set(repair['previous_draft']) == {'sources', 'evidence', 'turns'}

    def edit_reviews(reviews, context):
        for review, question in zip(reviews, context['questions'], strict=True):
            if review['id'] == target and question['turns'][0]['prompt'].endswith(delivery):
                review.update(outcome='reject:protocol_mismatch', subject='question',
                              reason='answer.txt is a runner detail outside the requested task.')

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=edit_build,
                            edit_reviews=edit_reviews, decide=redraft_held_cases)
    state = finish_data_with_recovery(flow)
    planned_ids = [f'scenario-{index}' for index in range(1, 7)]
    assert [[scenario['id'] for scenario in context['planned_scenarios']]
            for role, context in calls if role == 'build'] == [planned_ids, [target]]
    verified = [context['questions'] for role, context in calls if role == 'verify']
    assert [[row['id'] for row in batch] for batch in verified] == [planned_ids, [target]]
    published = {question['id']: question for rows in state['dataset'].values() for question in rows}
    assert set(published) == set(planned_ids)
    assert 'answer.txt' not in published[target]['turns'][0]['prompt']
    for original in verified[0]:
        if original['id'] != target:
            assert published[original['id']]['turns'] == original['turns']
    quality, = [context['quality_recovery'] for role, context in calls if role == 'main']
    assert [item['id'] for item in quality['scenarios']] == [target]


def test_planned_questions_with_same_prompt_keep_their_assigned_partitions(tmp_path, monkeypatch):
    def repeat_train_question_in_validation(rows, _attempt, _context):
        if {'scenario-1', 'scenario-2'} <= rows.keys():
            rows['scenario-2']['turns'] = deepcopy(rows['scenario-1']['turns'])

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=repeat_train_question_in_validation)
    plan = advance_to(flow, 'build')['data_plan']
    assert [item['purpose'] for item in plan['scenarios'][:2]] == ['train', 'validation']
    state = advance_to(flow, 'train')
    assert state['data_plan'] == plan
    train = {row['id']: row for row in state['dataset']['train']}
    validation = {row['id']: row for row in state['dataset']['validation']}
    assert train['scenario-1']['turns'] == validation['scenario-2']['turns']
    assert [role for role, _ in calls] == ['plan_data', 'build', 'verify']


@pytest.mark.parametrize('expand', [False, True], ids=['reduce', 'replace-and-expand'])
def test_main_revises_unpublished_plan_after_unchanged_repair(tmp_path, monkeypatch, expand):
    persistent = 'scenario-6'
    retained = [f'scenario-{index}' for index in range(1, 6)]

    def edit_build(rows, _attempt, _context):
        if persistent in rows:
            rows[persistent]['sources'] = ['unknown-source']

    def revise(context):
        assert 'revise_plan' in context['allowed_actions']
        assert 'retry' in context['allowed_actions']
        assert 'rebuild_data' not in context['allowed_actions']
        assert context['draft_plan']['plan']['counts'] == initial_counts
        assert context['draft_plan']['approved_scenarios'] == retained
        assert context['draft_plan']['pending_scenarios'] == [persistent]
        rejection = context['build_reply_recovery']['diagnostics']['draft_rejections'][persistent]
        if not rejection['same_submission_seen']:
            return {'action': 'retry', 'scenario_ids': [persistent], 'confidence': 1,
                    'objective': 'Use a self-contained case.', 'reason': 'A source-free revision is possible.'}
        return {
            'action': 'revise_plan',
            'objective': 'Use the revised set of independent scenarios.',
            'reason': 'The remaining training cases cover the capability of the unsupported case.',
            'confidence': 1,
            'plan_revision': fixture_difficulty_plan({
                'keep_scenarios': retained,
                'capabilities': [{
                    'name': 'Preserve hexadecimal characters',
                    'scenarios': [
                        {'description': 'Preserve upper-case digits in a second archive.', 'purpose': 'train',
                         'family': 'second-archive'},
                        {'description': 'Preserve the suffix of a registration label.', 'purpose': 'train',
                         'family': 'registration-label'},
                        {'description': 'Preserve leading digits in an electronic ticket.', 'purpose': 'train',
                         'family': 'electronic-ticket'},
                        {'description': 'Preserve a repeated check digit in a storage record.', 'purpose': 'validation',
                         'family': 'storage-record'},
                    ],
                }] if expand else [],
            }),
        }

    calls = []
    initial_counts = {'train': 1, 'validation': 5} if expand else {'train': 4, 'validation': 2}
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=edit_build, decide=revise,
                            alpha=0.05 if expand else 0.25,
                            proposal=plan_with_validation_count(5) if expand else None)
    original = advance_to(flow, 'build')['data_plan']
    blocked = advance_to(flow, 'plan')
    assert blocked['error']
    assert not any(blocked['dataset'].values())
    flow.step()
    flow.step()
    state = finish_data_with_recovery(flow)

    plan = state['data_plan']
    assert plan['counts'] == ({'train': 4, 'validation': 5} if expand else {'train': 3, 'validation': 2})
    assert plan['scenarios'][:5] == original['scenarios'][:5]
    added = [f'scenario-{index}' for index in range(7, 11)] if expand else []
    assert [scenario['id'] for scenario in plan['scenarios'][5:]] == added
    builds = [[scenario['id'] for scenario in context['planned_scenarios']]
              for role, context in calls if role == 'build']
    assert builds == [retained + [persistent], [persistent]] + ([added] if added else [])
    assert sum(role == 'main' for role, _ in calls) == 2
    verified = [context['questions'] for role, context in calls if role == 'verify']
    assert [[question['id'] for question in batch] for batch in verified] == [retained] + ([added] if added else [])
    published = {item['id']: item for rows in state['dataset'].values() for item in rows}
    assert published.keys() == set(retained + added)
    assert all(published[item['id']]['turns'] == item['turns'] for item in verified[0])
    assert {side: len(rows) for side, rows in state['dataset'].items()} == plan['counts']
