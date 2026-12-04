"""Automatic development plans must survive the normal scheduler and review gates."""

from copy import deepcopy

import pytest

from harnessgrad.customization.workflow import agents, data_plan
from harnessgrad.customization.workflow.contracts import configuration
from harnessgrad.customization.workflow.engine import Workflow

from test_domain_customization import fixture_config, fixture_questions
from test_domain_web_research import execute_inline


def scenario_plan():
    return {'capabilities': [
        {'name': 'Reverse observation labels', 'scenarios': [
            {'description': 'Reverse a sample label from an observation sheet.', 'purpose': 'train'},
            {'description': 'Reverse an equipment tag before an inspection.', 'purpose': 'validation'},
            {'description': 'Reverse a location identifier in a log.', 'purpose': 'train'},
        ]},
        {'name': 'Preserve hexadecimal characters', 'scenarios': [
            {'description': 'Preserve repeated digits while reversing a serial number.', 'purpose': 'train'},
            {'description': 'Preserve leading zeroes while reversing an archive key.', 'purpose': 'validation'},
            {'description': 'Preserve letters while reversing a collection reference.', 'purpose': 'train'},
        ]},
    ]}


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


def offline_workflow(tmp_path, monkeypatch, data, calls, *, alter_first_draft=None):
    execute_inline(monkeypatch)
    questions = {f'scenario-{index}': row for index, row in enumerate(fixture_questions(6), 1)}

    def invoke(role, context, *, timeout):
        calls.append((role, context))
        if role == 'plan_data':
            return {'reply': scenario_plan()}
        if role == 'build':
            scenarios = context['planned_scenarios']
            assert len(scenarios) == context['count']
            rows = [
                {**deepcopy(questions[item['id']]), 'id': item['id'], 'category': item['capability']}
                for item in scenarios
            ]
            if alter_first_draft and sum(call_role == 'build' for call_role, _ in calls) == 1:
                alter_first_draft(rows)
            return {'reply': {'questions': rows}}
        if role == 'solve':
            return {'reply': {'solutions': [
                {'id': row['id'], 'answers': ['fixture answer']} for row in context['questions']
            ]}}
        if role == 'verify':
            return {'reply': {'reviews': [
                {'id': row['id'], 'outcome': 'pass', 'family': row['family'], 'reason': 'Fixture approved.'}
                for row in context['questions']
            ]}}
        assert role == 'review_pairs'
        return {'reply': {'pairs': [
            {'id': pair['id'], 'verdict': 'different', 'reason': 'Independent observations.',
             'left_quote': pair['left'][0], 'right_quote': pair['right'][0]}
            for pair in context['pairs']
        ]}}

    monkeypatch.setattr(agents, 'invoke', invoke)
    config = fixture_config(tmp_path)
    config['data'] = data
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


@pytest.mark.parametrize('constraints', [
    {}, {'questions': 6}, {'validation_fraction': 0.3},
], ids=['both-automatic', 'fixed-count', 'fixed-validation-fraction'])
def test_initial_plan_drives_batched_construction_and_publication(tmp_path, monkeypatch, constraints):
    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {'batch_size': 2, **constraints}, calls)
    plan = advance_to(flow, 'build')['data_plan']
    assert [role for role, _ in calls] == ['plan_data']
    assert calls[0][1]['constraints'] == constraints
    assert plan['counts'] == {'train': 4, 'validation': 2}
    assert [item['id'] for item in plan['scenarios']] == [f'scenario-{index}' for index in range(1, 7)]
    assert {item['capability'] for item in plan['scenarios']} == {
        capability['name'] for capability in scenario_plan()['capabilities']
    }

    resumed = Workflow(flow.store.root, env={})
    state = advance_to(resumed, 'train')
    assert state['data_plan'] == plan
    batches = [context['planned_scenarios'] for role, context in calls if role == 'build']
    assert batches == [plan['scenarios'][start:start + 2] for start in range(0, 6, 2)]
    assert sum(role == 'plan_data' for role, _ in calls) == 1
    assert state['validation_version']['count'] == 2
    for side in ('train', 'validation'):
        expected = {item['id']: item['capability'] for item in plan['scenarios'] if item['purpose'] == side}
        assert {row['id']: row['category'] for row in state['dataset'][side]} == expected
    assert {row['family'] for row in state['dataset']['train']}.isdisjoint(
        row['family'] for row in state['dataset']['validation']
    )


@pytest.mark.parametrize('field', ['id', 'category'])
def test_builder_scope_error_rebuilds_against_the_saved_initial_plan(tmp_path, monkeypatch, field):
    def wrong_assignment(rows):
        rows[0][field] = 'outside-plan'

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, alter_first_draft=wrong_assignment)
    plan = advance_to(flow, 'build')['data_plan']
    state = advance_to(flow, 'plan')
    assert state['error']
    assert state['failed_operation']['awaiting'] == 'build'
    assert state['dataset'] == {'train': [], 'validation': []}
    assert [role for role, _ in calls] == ['plan_data', 'build']

    flow._decide(state, {'action': 'rebuild_data', 'reason': 'Repair the draft to match the saved plan.',
                         'objective': 'Use the supplied scenario assignment.', 'confidence': 1})
    flow.store.save(state)
    resumed = Workflow(flow.store.root, env={})
    state = advance_to(resumed, 'train')
    assert state['data_plan'] == plan
    assert sum(role == 'plan_data' for role, _ in calls) == 1
    assert [context['planned_scenarios'] for role, context in calls if role == 'build'] == [
        plan['scenarios'], plan['scenarios'],
    ]


def test_related_planned_scenarios_cannot_cross_partitions(tmp_path, monkeypatch):
    def repeat_train_question_in_validation(rows):
        rows[1]['turns'] = deepcopy(rows[0]['turns'])

    calls = []
    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, alter_first_draft=repeat_train_question_in_validation)
    plan = advance_to(flow, 'build')['data_plan']
    assert [item['purpose'] for item in plan['scenarios'][:2]] == ['train', 'validation']
    state = advance_to(flow, 'plan')
    assert state['error']
    assert state['dataset'] == {'train': [], 'validation': []}
    assert state['validation_version'] is None
    assert state['data_plan'] == plan
    assert any(event['kind'] == 'data_relations_reviewed' for event in state['events'])
