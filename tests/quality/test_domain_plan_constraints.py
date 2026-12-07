"""Known planning constraints are bound before drafting begins."""
from copy import deepcopy

import pytest

from harnessgrad.customization.workflow import agents, data, data_plan, planning
from harnessgrad.customization.workflow.contracts import WorkflowPaused, configuration
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import fixture_config
from test_domain_data_plan_workflow import (QUANTITY_SCORER, advance_to, batched_plan,
                                            finish_data_with_recovery, offline_workflow)


def _proposal(**shape):
    scenarios = [
        {'description': 'Explain the role of surface pressure.', 'purpose': 'train', 'family': 'pressure',
         'batch': 1},
        {'description': 'Read a tide height from the station report.', 'purpose': 'validation', 'family': 'heights',
         'batch': 2},
    ]
    for scenario in scenarios:
        scenario.update(shape)
    return {'capabilities': [{'name': 'Read a station report', 'scenarios': scenarios}]}


def test_fixed_split_is_determined_by_program_only_when_both_inputs_are_fixed():
    assert data_plan.fixed_counts({'questions': 5, 'validation_fraction': .5}) == {'train': 3, 'validation': 2}
    assert data_plan.fixed_counts({'questions': 2, 'validation_fraction': .01}) == {'train': 1, 'validation': 1}
    assert data_plan.fixed_counts({'questions': 0, 'validation_fraction': .5}) is None
    assert data_plan.fixed_counts({'questions': 5}) is None
    assert data_plan.fixed_counts({'validation_fraction': .5}) is None


def test_typed_protocol_shape_is_validated_before_any_planning(tmp_path):
    config = fixture_config(tmp_path)
    config['protocol']['task_shape'] = {'task_kind': 'files'}
    resolved = configuration(config, base=tmp_path)
    assert resolved['protocol']['task_shape'] == {'task_kind': 'files'}

    config['protocol']['turn_scoring'] = [{'kind': 'exact', 'case_sensitive': True}]
    with pytest.raises(ValueError, match=r'protocol.task_shape conflicts with protocol.turn_scoring'):
        configuration(config, base=tmp_path)


def test_explicit_shape_outweighs_conflicting_plan_inference():
    goal = 'Use single-turn text questions on tides. The background report is a CSV file.'
    protocol = {'task_shape': {'task_kind': 'text', 'turn_count': 1}}
    reply = _proposal() | {'task_shape': {'task_kind': 'files', 'quote': 'The background report is a CSV file.'}}
    plan = data_plan.normalize(reply, {}, goal=goal, protocol=protocol)
    assert plan['task_shape'] == {'task_kind': 'text', 'turn_count': 1}
    assert 'task_shape_quote' not in plan
    assert all(item['task_kind'] == 'text' and item['turn_count'] == 1 for item in plan['scenarios'])

    wrong = deepcopy(reply)
    wrong['capabilities'][0]['scenarios'][0]['task_kind'] = 'files'
    with pytest.raises(ValueError, match='planned task_kind must be text'):
        data_plan.normalize(wrong, {}, goal=goal, protocol=protocol)


def test_inferred_shape_is_grounded_and_persists_across_revisions():
    goal = 'Use a single turn for each scenario.'
    reply = _proposal() | {'task_shape': {'turn_count': 1, 'quote': goal}}
    plan = data_plan.normalize(reply, {}, goal=goal, require_batches=True)
    assert plan['task_shape'] == {'turn_count': 1} and plan['task_shape_quote'] == goal
    assert all(scenario['turn_count'] == 1 for scenario in plan['scenarios'])

    new = {'name': 'Read a station report', 'scenarios': [{'description': 'Read a second tide height.',
            'purpose': 'validation', 'family': 'second-height', 'batch': 1, 'turn_count': 2}]}
    revision = {'keep_scenarios': ['scenario-1'], 'capabilities': [new]}
    with pytest.raises(ValueError, match='planned turn_count must be 1'):
        data_plan.revise(plan, revision, {})
    new['scenarios'][0]['turn_count'] = 1
    revised = data_plan.revise(plan, revision, {})
    assert revised['task_shape'] == plan['task_shape'] and revised['task_shape_quote'] == goal

    bad_quote = _proposal() | {'task_shape': {'turn_count': 1, 'quote': 'Use exactly four tasks.'}}
    with pytest.raises(ValueError, match='quote must appear'):
        data_plan.normalize(bad_quote, {}, goal=goal)


def test_existing_shape_stays_bound_and_unspecified_task_modes_can_mix():
    reply = _proposal()
    reply['capabilities'][0]['scenarios'][1]['task_kind'] = 'files'
    plan = data_plan.normalize(reply, {}, bound_task_shape={'turn_count': 1})
    assert [row['task_kind'] for row in plan['scenarios']] == ['text', 'files']
    for shape in (None, {'turn_count': 1}):
        scenarios = data_plan.normalize(reply, {}, bound_task_shape=shape)['scenarios']
        assert all(row['turn_count'] == 1 for row in scenarios)

    reply['capabilities'][0]['scenarios'][0]['turn_count'] = 2
    with pytest.raises(ValueError, match='planned turn_count must be 1'):
        data_plan.normalize(reply, {}, bound_task_shape={'turn_count': 1})


def test_main_may_clear_only_inferred_shape_without_changing_retained_cases():
    goal = 'For a reporting task, the artifact itself is scored.'
    protocol = {'task_shape': {'turn_count': 1}}
    reply = _proposal() | {'task_shape': {'task_kind': 'files', 'quote': goal}}
    plan = data_plan.normalize(reply, {}, goal=goal, protocol=protocol)
    decision = {
        'action': 'revise_plan', 'objective': 'Let the output kind differ across scenarios.',
        'reason': 'The cited restriction refers to reporting tasks only.', 'confidence': .9,
        'plan_revision': {'keep_scenarios': ['scenario-1', 'scenario-2'], 'capabilities': [], 'task_shape': None},
    }
    context = {'allowed_actions': ['revise_plan'], 'goal': goal, 'protocol': protocol, 'draft_plan': {'plan': plan}}
    revised = planning.validate_plan(decision, context)
    assert revised['task_shape'] == {'turn_count': 1}
    assert 'task_shape_quote' not in revised
    assert revised['scenarios'] == plan['scenarios']


def test_semantic_revision_rejects_retained_cases_outside_its_replacement_shape():
    goal = 'Output format examples include written answers and PDF reports.'
    plan = data_plan.normalize(_proposal(), {})
    replacements = _proposal()['capabilities']
    replacements[0]['scenarios'][0]['description'] = 'Compare two days of tide heights in a PDF report.'
    revision = {
        'keep_scenarios': ['scenario-1'],
        'capabilities': replacements,
        'task_shape': {'task_kind': 'files', 'quote': 'PDF reports'},
    }
    with pytest.raises(ValueError, match='planned task_kind must be files'):
        data_plan.revise(plan, revision, {}, goal=goal)
    revision['keep_scenarios'] = []
    revised = data_plan.revise(plan, revision, {}, goal=goal)
    assert revised['task_shape'] == {'task_kind': 'files', 'turn_count': 1}
    assert all(row['task_kind'] == 'files' for row in revised['scenarios'])


def test_fixed_task_shape_is_enforced_for_imported_rows_without_changing_them():
    one = {'id': 'private-question', 'turns': [{'prompt': 'What is surface pressure?'}]}
    two = {'id': 'private-question-2', 'turns': one['turns'] * 2}
    file_case = {'id': 'private-file-case', 'case': {'kind': 'files'}}
    rows = [one, two, file_case]
    before = deepcopy(rows)
    with pytest.raises(ValueError, match=r'protocol.task_shape: task_kind \(1 records\), turn_count \(1 records\)') as error:
        data.assert_scoring_protocol(rows, {'task_shape': {'task_kind': 'text', 'turn_count': 1}})
    assert 'private-' not in str(error.value)
    assert rows == before
    data.assert_scoring_protocol([one, file_case], {'task_shape': {'turn_count': 1}})
    data.assert_scoring_protocol(rows, {})


@pytest.mark.parametrize('interruption', ['pause', 'timeout'])
def test_build_successor_reuses_scorer_registered_by_saved_case(tmp_path, monkeypatch, interruption):
    catalog = {'meters': {'kind': 'text', 'code': QUANTITY_SCORER}}
    calls = []
    first, second = 'scenario-1', 'scenario-2'
    amounts = {first: 2, second: 3}

    def build(rows, attempt, context):
        for sid in rows.keys() & amounts.keys():
            amount = amounts[sid]
            scoring = {'kind': 'command', 'scorer': 'meters', 'params': {'value': amount, 'unit': 'm'}}
            rows[sid] = {'sources': [], 'evidence': 'Divide the given number of centimeters by 100.',
                         'turns': [{'prompt': f'Convert {amount * 100} cm to meters using 100 cm = 1 m.',
                                    'scoring': scoring}]}
        if attempt == 1:
            job = flow.store.read()['pending']['id']
            atomic(flow.store.root / 'jobs' / job / 'drafts' / f'{first}.json', {
                'scenario_id': first, 'question': rows[first], 'scorers': catalog, 'research_sources': [],
            })
            if interruption == 'pause':
                flow.store.request_pause()
                raise WorkflowPaused
            raise agents.MainDecisionError('Synthetic construction timeout.', usage={}, repairs=[],
                                           role='build', failure='build_timeout')
        if attempt == 2:
            assert list(rows) == [second]
            assert context['scorers'] == catalog

    def review(reviews, context):
        for item in reviews:
            if item['id'] in amounts:
                assert context['scorers'] == catalog
                item['scorer_tests'] = {'0': [{'answer': f"{amounts[item['id']]} m", 'score': 1},
                                              {'answer': '0 m', 'score': 0}]}

    def decide(context):
        assert interruption == 'timeout'
        recovery = context['build_reply_recovery']
        assert recovery['checkpointed_scenario_ids'] == [first]
        assert recovery['scenario_ids'] == [second]
        return {'action': 'retry', 'reason': 'The first question already has a valid draft.',
                'objective': 'Draft the remaining conversion.', 'confidence': 1.0}

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=build, edit_reviews=review,
                            decide=decide, proposal=batched_plan((1, 2), (3, 4), (5, 6)))
    if interruption == 'pause':
        advance_to(flow, 'build')
        flow.step()
        assert flow.step() == 'paused'
        flow.resume()
    state = finish_data_with_recovery(flow)
    published = {row['id']: row for rows in state['dataset'].values() for row in rows}
    assert [published[sid]['turns'][0]['scoring']['scorer'] for sid in (first, second)] == ['meters', 'meters']


def test_revising_scenario_preserves_rescheduled_batches_for_retained_cases(tmp_path, monkeypatch):
    calls = []
    ids = [f'scenario-{index}' for index in range(1, 7)]
    a, b, c, d, e, f = ids
    rescheduled = [[c, d], [e], [b, f], [a]]

    def fail_initial_and_rescheduled_batch(_rows, attempt, _context):
        if attempt <= 2:
            raise agents.MainDecisionError('Synthetic construction timeout.', usage={}, repairs=[],
                                           role='build', failure='build_timeout')

    def decide(context):
        if context['draft_plan']['pending_batches'] == [ids]:
            return {'action': 'reschedule', 'reason': 'Independent inputs can be investigated separately.',
                    'objective': 'Draft smaller batches.', 'confidence': 1.0, 'scenario_batches': rescheduled}
        assert context['draft_plan']['pending_batches'] == rescheduled
        return {'action': 'revise_plan', 'reason': 'The report used by one planned case is unavailable.',
                'objective': 'Use another report to preserve the capability.', 'confidence': 1.0,
                'plan_revision': {
                    'keep_scenarios': [sid for sid in ids if sid != d],
                    'capabilities': [{'name': 'Preserve hexadecimal characters', 'scenarios': [
                        {'description': 'Reverse a cabinet key before disconnecting the sensors.',
                         'family': 'sensor-cabinet', 'purpose': 'train', 'batch': 1,
                         'difficulty': {'level': 'direct', 'required_work': 'Reverse the cabinet key.'}}]}],
                }}

    flow = offline_workflow(tmp_path, monkeypatch, {}, calls, edit_build=fail_initial_and_rescheduled_batch,
                            decide=decide, proposal=batched_plan((1, 2, 3, 4, 5, 6)))
    state = finish_data_with_recovery(flow)
    revised = [[c], [e], [b, f], [a], ['scenario-7']]
    assert state['data_plan']['batches'] == revised
    assignments = [[row['id'] for row in context['planned_scenarios']] for role, context in calls if role == 'build']
    assert assignments == [ids, [c, d], *revised]
