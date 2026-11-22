"""Fixed public scoring rules survive model agreement, imports and final execution."""
from copy import deepcopy
import json
import time

import pytest

from harnessgrad.customization.workflow import data, execution, final_test, import_mapping
from harnessgrad.customization.workflow.contracts import configuration
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive
from test_domain_imports import input_rows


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


def test_optional_constraints_preserve_legacy_config_and_do_not_rewrite_numbers(tmp_path):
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


def test_model_agreement_cannot_approve_a_protocol_violation():
    rows = numeric_rows(2)
    for row in rows:
        row['turns'][1]['scoring']['absolute_tolerance'] = 0
    records = [{'record_id': f'source-{i}', 'source_id': 'provided', 'purpose': 'train', 'content': row}
               for i, row in enumerate(rows)]
    plan = {'template': {key: {'field': [key]} for key in import_mapping.FIELDS}, 'explanation': 'Copy input.'}
    reply = {'verdict': 'pass', 'reason': 'Model approves these settings.', 'checks': [
        {'record_id': record['record_id'], 'expected': {key: record['content'][key] for key in import_mapping.FIELDS}}
        for record in records]}
    import_mapping.review(plan, records, reply)  # Matching model expectations alone are insufficient.
    with pytest.raises(ValueError, match='absolute_tolerance'):
        import_mapping.review(plan, records, reply, protocol={'turn_scoring': RULES})


def test_full_source_guard_catches_an_unsampled_bad_record_before_publication(tmp_path):
    flow = Workflow(tmp_path / 'run'); config = fixture_config(tmp_path)
    config['protocol']['turn_scoring'] = deepcopy(RULES)
    flow.initialize(config); state = flow.store.read()
    rows = numeric_rows(24)
    records = [{'record_id': f'source-{i}', 'source_id': 'provided', 'purpose': 'train', 'content': row}
               for i, row in enumerate(rows)]
    sample = import_mapping.examples(records, 8)
    omitted = next(record for record in records if record not in sample)
    omitted['content']['turns'][1]['scoring']['absolute_tolerance'] = 0
    plan = {'template': {key: {'field': [key]} for key in import_mapping.FIELDS}, 'explanation': 'Copy input.'}
    import_mapping.convert(sample, plan, protocol=config['protocol'])
    state.update(awaiting='map_import', mapping_source='provided', import_records=records)
    with pytest.raises(ValueError, match='absolute_tolerance'):
        flow._consume(state, {'reply': plan}, 'bad-map')
    assert not state['import_plans'] and not any(state['dataset'].values())


def test_generated_bad_settings_never_reach_solver_or_publication(tmp_path, monkeypatch):
    flow = Workflow(tmp_path / 'run'); config = fixture_config(tmp_path)
    config['protocol']['turn_scoring'] = deepcopy(RULES)
    flow.initialize(config); state = flow.store.read()
    state.update(awaiting='build', stage='build', sources=[{'id': 'provided'}])
    rows = numeric_rows(12); rows[-1]['turns'][1]['scoring']['relative_tolerance'] = 0.1
    monkeypatch.setattr(flow, '_agent', lambda *a, **k: pytest.fail('must not dispatch an agent'))
    with pytest.raises(ValueError, match='relative_tolerance'):
        flow._consume(state, {'reply': {'questions': rows}}, 'bad-build')
    assert state['stage'] == 'build' and not any(state['dataset'].values())
    state['verified'] = rows
    with pytest.raises(ValueError, match='relative_tolerance'):
        flow._publish_data(state)


def test_direct_measurement_refuses_wrong_settings_before_any_actor_or_runtime(tmp_path):
    rows = numeric_rows(1); rows[0]['turns'][1]['scoring']['absolute_tolerance'] = 0
    root = tmp_path / 'measurement'
    with pytest.raises(ValueError, match='absolute_tolerance'):
        execution._measure({'config': {'protocol': {'turn_scoring': RULES}}, 'questions': rows},
            run_root=root, progress=lambda _: pytest.fail('must not start'),
            actor=lambda *a, **k: pytest.fail('must not call actor'))
    assert not root.exists()


def test_real_workers_repair_protocol_mismatch_and_guard_final_input(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode.update(wrong_protocol_once=True, retry_errors=True)
    config = fixture_config(tmp_path)
    config['protocol']['turn_scoring'] = [RULES[0]]
    path = tmp_path / 'pool.json'; atomic(path, input_rows())
    config['data'].update(questions=0, batch_size=4, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path)); state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'data builder specifying a reusable import mapping' in r['messages'][0]['content']]
    assert len(contexts) == 2
    assert 'case_sensitive' in contexts[1]['repair']['error']
    assert contexts[1]['protocol']['turn_scoring'] == [RULES[0]]
    assert contexts[1]['repair']['previous_mapping']['template']['turns'][0]['scoring']['case_sensitive'] == {'literal': False}
    reviews = [json.loads(r['messages'][1]['content']) for r in requests
               if 'independent data verifier reviewing a proposed import mapping' in r['messages'][0]['content']]
    assert len(reviews) == 1  # Invalid settings are blocked before independent review.
    before = {name: (flow.store.root / name).read_bytes() for name in ('state.json', 'delivery.json')}
    final = tmp_path / 'final.json'; rows = fixture_questions(2)
    rows[0]['turns'][0]['scoring']['case_sensitive'] = False
    atomic(final, {'questions': rows})
    with pytest.raises(ValueError, match='case_sensitive'):
        final_test.launch(flow, final)
    assert not (flow.store.root / 'final-test' / 'state.json').exists()
    rows[0]['turns'][0]['scoring']['case_sensitive'] = True
    atomic(final, {'questions': rows})
    assert final_test.launch(flow, final)['status'] == 'running'
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        report = final_test.poll(flow)
        if report['status'] != 'running':
            break
        time.sleep(0.05)
    assert report['status'] == 'completed' and report['score'] == 1
    assert before == {name: (flow.store.root / name).read_bytes() for name in before}
