"""Difficulty planning keeps application-specific definitions with scenario IDs."""

import pytest

from harnessgrad.customization.workflow import data_plan


def _scenario(description, purpose, level, required_work, *, batch):
    return {'description': description, 'purpose': purpose, 'batch': batch,
            'difficulty': {'level': level, 'required_work': required_work}}


def _proposal():
    return {
        'difficulty_levels': {'direct': 'Apply the given rule.', 'exception': 'Identify an applicable exception.'},
        'capabilities': [{
            'name': 'Review requests',
            'scenarios': [
                _scenario('Review a routine request.', 'train', 'direct', 'Apply the stated rule.', batch=1),
                _scenario('Review a request with a time exemption.', 'validation', 'exception',
                          'Select the overriding time exception.', batch=1),
                _scenario('Review a request with an eligibility exemption.', 'train', 'exception',
                          'Select the applicable eligibility exception.', batch=2),
            ],
        }],
    }


def test_difficulty_coverage_preserves_adaptive_bands_and_batch_order():
    reply = _proposal()
    plan = data_plan.normalize(reply, {'questions': 3}, require_difficulty=True)
    assert plan['difficulty_levels'] == reply['difficulty_levels']
    assert data_plan.difficulty_coverage(plan) == {
        'by_split': {'train': {'direct': 1, 'exception': 1}, 'validation': {'exception': 1}},
        'by_batch': [{'direct': 1, 'exception': 1}, {'exception': 1}],
    }
    assert data_plan.difficulty_coverage(plan, batches=[['scenario-3'], ['scenario-1']])['by_batch'] == [
        {'exception': 1}, {'direct': 1},
    ]


def test_topic_coverage_groups_subjects_separately_from_difficulty_and_unlabeled_scenarios():
    reply = _proposal()
    train, validation, _ = reply['capabilities'][0]['scenarios']
    train['topic'] = ' Eligibility  rules '
    validation['topic'] = 'eligibility rules'
    plan = data_plan.normalize(reply, {})
    assert plan['scenarios'][0]['topic'] == 'Eligibility rules'
    assert data_plan.topic_coverage(plan, approved={'scenario-1'}) == [
        {'topic': 'Eligibility rules',
         'train': {'approved': ['scenario-1'], 'pending': []},
         'validation': {'approved': [], 'pending': ['scenario-2']}},
        {'topic': None, 'train': {'approved': [], 'pending': ['scenario-3']}},
    ]


@pytest.mark.parametrize(('difficulty', 'message'), [
    (None, 'level and required_work'),
    ({'level': 'unplanned', 'required_work': 'Apply the rule.'}, 'a level from difficulty_levels'),
    ({'level': 'direct', 'required_work': '   '}, 'required_work must be nonempty text'),
    ({'level': 'direct', 'required_work': 'Apply the rule.', 'rank': 1}, 'level and required_work'),
])
def test_tagged_plan_requires_meaningful_metadata_for_each_scenario(difficulty, message):
    reply = _proposal()
    reply['capabilities'][0]['scenarios'][0]['difficulty'] = difficulty
    with pytest.raises(ValueError, match=message):
        data_plan.normalize(reply, {})


def test_single_difficulty_level_can_be_enough_and_untagged_plans_require_explicit_allowance():
    reply = _proposal()
    reply['difficulty_levels'].pop('exception')
    for item in reply['capabilities'][0]['scenarios']:
        item['difficulty']['level'] = 'direct'
    plan = data_plan.normalize(reply, {}, require_difficulty=True)
    assert data_plan.difficulty_coverage(plan)['by_split'] == {'train': {'direct': 2}, 'validation': {'direct': 1}}

    reply.pop('difficulty_levels')
    for item in reply['capabilities'][0]['scenarios']:
        item.pop('difficulty')
    assert data_plan.difficulty_coverage(data_plan.normalize(reply, {})) is None
    with pytest.raises(ValueError, match='nonempty difficulty_levels'):
        data_plan.normalize(reply, {}, require_difficulty=True)


def test_calibration_objective_is_optional_and_applies_only_to_initial_difficulty_plan():
    reply = _proposal()
    reply['calibration_objective'] = '  Check whether precedence cases distinguish the baseline.  '
    plan = data_plan.normalize(reply, {})
    assert plan['calibration_objective'] == 'Check whether precedence cases distinguish the baseline.'
    scenarios = reply['capabilities'][0]['scenarios']
    scenarios[:] = [item for item in scenarios if item['purpose'] == 'train']
    with pytest.raises(ValueError, match='initial difficulty plan'):
        data_plan.normalize(reply, {}, purpose='train')
    reply = _proposal()
    reply['calibration_objective'] = ''
    with pytest.raises(ValueError, match='calibration_objective must be nonempty text'):
        data_plan.normalize(reply, {})


def test_plan_revision_retains_original_scope_and_extends_difficulty_definitions():
    reply = _proposal()
    reply['calibration_objective'] = 'Estimate the challenge on an eligibility decision.'
    plan = data_plan.normalize(reply, {})
    proposal = {
        'keep_scenarios': ['scenario-1', 'scenario-2'],
        'difficulty_levels': {'missing_evidence': 'Apply the rule when a required input is missing.'},
        'capabilities': [{
            'name': 'Review requests',
            'scenarios': [_scenario('Resolve a request with a missing record.', 'train', 'missing_evidence',
                                    'Determine whether the supplied substitute counts as evidence.', batch=1)],
        }],
    }
    revised = data_plan.revise(plan, proposal, {'questions': 3})
    assert revised['difficulty_levels'] == plan['difficulty_levels'] | proposal['difficulty_levels']
    assert revised['scenarios'][:2] == plan['scenarios'][:2]
    assert revised['scenarios'][2]['id'] == 'scenario-4'
    assert revised['calibration_objective'] == plan['calibration_objective']
    assert revised['batches'] == [['scenario-1', 'scenario-2'], ['scenario-4']]
    with pytest.raises(ValueError, match='cannot redefine'):
        data_plan.revise(plan, {**proposal, 'difficulty_levels': {'direct': 'Compare conflicting rules'}}, {})
