"""Explicit task and scoring constraints apply to drafting and evaluation."""
from copy import deepcopy

import pytest

from harnessgrad.customization.workflow import cases, data, execution
from harnessgrad.customization.workflow.contracts import configuration
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import fixture_config, fixture_questions


RULES = [{'kind': 'exact', 'case_sensitive': True},
         {'kind': 'numeric', 'absolute_tolerance': 0.000001, 'relative_tolerance': 0}]


def numeric_rows(count=12):
    rows = fixture_questions(count)
    for row in rows:
        row['turns'].append({'prompt': 'Return the duration in minutes.', 'scoring': {
            **RULES[1], 'value': 35.0}})
    return rows


@pytest.mark.parametrize('rules', [[], {}, [{'kind': 'exact', 'case_sensitive': 1}],
    [{'kind': 'exact', 'case_sensitive': True, 'answers': ['private']}],
    [{'kind': 'numeric', 'absolute_tolerance': True, 'relative_tolerance': 0}],
    [{'kind': 'numeric', 'absolute_tolerance': -1, 'relative_tolerance': 0}],
    [{'kind': 'numeric', 'absolute_tolerance': 0}],
    [{'kind': 'rubric', 'criteria': 'private'}], [{'kind': 'command', 'code': 'private'}],
    [{'kind': 'unknown'}]])
def test_configuration_rejects_nonpublic_or_ambiguous_scoring_constraints(tmp_path, rules):
    config = fixture_config(tmp_path)
    config['protocol']['turn_scoring'] = rules
    with pytest.raises(ValueError):
        configuration(config, base=tmp_path)


def test_optional_scoring_constraints_preserve_configured_numbers(tmp_path):
    config = fixture_config(tmp_path)
    assert 'turn_scoring' not in configuration(config, base=tmp_path)['protocol']
    rows = numeric_rows(1)
    rows[0]['turns'][1]['scoring']['absolute_tolerance'] = 0
    data.assert_scoring_protocol(rows, config['protocol'])
    config['protocol']['turn_scoring'] = deepcopy(RULES)
    configured = configuration(config, base=tmp_path)
    rows[0]['turns'][1]['scoring'].update(absolute_tolerance=0.000001, relative_tolerance=0.0)
    before = deepcopy(rows)
    data.assert_scoring_protocol(rows, configured['protocol'])
    assert rows == before and type(rows[0]['turns'][1]['scoring']['relative_tolerance']) is float


@pytest.mark.parametrize('field,value', [('kind', 'exact'), ('absolute_tolerance', 0),
    ('relative_tolerance', 0.1), ('relative_tolerance', False), ('relative_tolerance', float('inf'))])
def test_every_declared_numeric_setting_is_enforced(field, value):
    rows = numeric_rows(1)
    rows[0]['turns'][1]['scoring'][field] = value
    with pytest.raises(ValueError, match='turn 2 ' + field):
        data.assert_scoring_protocol(rows, {'turn_scoring': RULES})


def test_protocol_errors_report_all_safe_locations_without_ids_or_reference_values():
    rows = numeric_rows(3)
    rows[0]['turns'].pop()
    for row in rows[1:]:
        row['turns'][0]['scoring']['case_sensitive'] = False
        row['turns'][1]['scoring']['absolute_tolerance'] = 0
    before = deepcopy(rows)
    with pytest.raises(ValueError) as caught:
        data.assert_scoring_protocol(rows, {'turn_scoring': RULES})
    message = str(caught.value)
    assert 'turn_count (1 records)' in message
    assert 'turn 1 case_sensitive (2 records)' in message
    assert 'turn 2 absolute_tolerance (2 records)' in message
    assert all(row['id'] not in message and row['turns'][0]['scoring']['answers'][0] not in message for row in rows)
    assert rows == before


def test_typed_protocol_shape_is_validated_before_any_planning(tmp_path):
    config = fixture_config(tmp_path)
    config['protocol']['task_shape'] = {'task_kind': 'files'}
    resolved = configuration(config, base=tmp_path)
    assert resolved['protocol']['task_shape'] == {'task_kind': 'files'}

    config['protocol']['turn_scoring'] = [{'kind': 'exact', 'case_sensitive': True}]
    with pytest.raises(ValueError, match=r'protocol.task_shape conflicts with protocol.turn_scoring'):
        configuration(config, base=tmp_path)


def test_fixed_task_shape_is_enforced_for_submitted_rows_without_changing_them():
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


def test_generated_bad_settings_never_reach_publication(tmp_path):
    config = fixture_config(tmp_path)
    config['protocol']['turn_scoring'] = deepcopy(RULES)
    row, = numeric_rows(1)
    row['turns'][1]['scoring']['relative_tolerance'] = 0.1
    atomic(tmp_path / 'draft.json', row)
    with pytest.raises(ValueError, match='relative_tolerance'):
        cases.read_draft(tmp_path, 'draft.json', purpose='train', sources=config['sources'],
                         protocol=config['protocol'], run_root=tmp_path / 'run', goal=config['goal'])


def test_direct_measurement_refuses_wrong_settings_before_any_actor_or_runtime(tmp_path):
    rows = numeric_rows(1); rows[0]['turns'][1]['scoring']['absolute_tolerance'] = 0
    root = tmp_path / 'measurement'
    with pytest.raises(ValueError, match='absolute_tolerance'):
        execution._measure({'config': {'protocol': {'turn_scoring': RULES}}, 'questions': rows},
            run_root=root, progress=lambda _: pytest.fail('must not start'),
            actor=lambda *a, **k: pytest.fail('must not call actor'))
    assert not root.exists()
