"""Data fidelity and fixed validation denominator, including actual scheduler workers."""
from copy import deepcopy
from pathlib import Path
import json

import pytest

from harnessgrad.customization.workflow import data, import_mapping, imports
from harnessgrad.customization.workflow.contracts import configuration, digest
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive
from test_domain_imports import input_rows


def classification_plan():
    return {'template': {'id': {'field': ['id']}, 'family': {'field': ['id']},
            'category': {'field': ['intent']}, 'turns': [{'prompt': {'field': ['message']},
            'scoring': {'kind': {'literal': 'exact'}, 'answers': [{'field': ['intent']}],
                        'case_sensitive': {'literal': True}}}]}, 'explanation': 'Copy original fields.'}


def records(count=120):
    return [{'record_id': f'source-{i}', 'source_id': 'source', 'purpose': 'validation',
             'content': {'id': f'q{i}', 'message': f'Original message {i}', 'intent': f'label-{i % 12}'}}
            for i in range(count)]


def test_one_mapping_preserves_every_original_field_at_scale():
    originals = records(720)
    plan = classification_plan()
    rows, links = import_mapping.convert(originals, plan)
    assert len(rows) == len(links) == 720
    for original, row in zip(originals, rows):
        raw = original['content']
        assert (row['id'], row['category'], row['turns'][0]['prompt'], row['turns'][0]['scoring']['answers']) == (
            raw['id'], raw['intent'], raw['message'], [raw['intent']])
    rows[-1]['category'] = 'intent'
    with pytest.raises(ValueError, match='changed after mapping approval'):
        import_mapping.assert_faithful(originals, plan, rows)


def test_mapping_reports_all_unwrapped_scoring_constants_without_changing_the_plan():
    plan = classification_plan()
    first = plan['template']['turns'][0]['scoring']
    first.update(kind='exact', case_sensitive=True)
    plan['template']['turns'].append({'prompt': {'literal': 'Give a number.'}, 'scoring': {
        'kind': 'numeric', 'value': {'literal': 35.0},
        'absolute_tolerance': 0.000001, 'relative_tolerance': 0}})
    original = deepcopy(plan)
    with pytest.raises(ValueError, match='explicit literal') as caught:
        import_mapping.convert(records(1), plan)
    message = str(caught.value)
    for path in ['turns[0].scoring.kind', 'turns[0].scoring.case_sensitive',
                 'turns[1].scoring.kind', 'turns[1].scoring.absolute_tolerance',
                 'turns[1].scoring.relative_tolerance']:
        assert 'template.' + path in message
    assert plan == original and 'Give a number.' not in message
    for turn in plan['template']['turns']:
        for key, value in list(turn['scoring'].items()):
            if not isinstance(value, (dict, list)):
                turn['scoring'][key] = {'literal': value}
    rows, _ = import_mapping.convert(records(1), plan)
    assert rows[0]['turns'][1]['scoring']['value'] == 35.0


def test_mapping_constant_locations_do_not_echo_unknown_keys_or_private_values():
    plan = classification_plan()
    plan['template']['turns'][0]['scoring']['private-key-should-not-leak'] = 'private-value-should-not-leak'
    with pytest.raises(ValueError, match='explicit literal') as caught:
        import_mapping.convert(records(1), plan)
    assert '<object-key-' in str(caught.value)
    assert 'private-key-should-not-leak' not in str(caught.value)
    assert 'private-value-should-not-leak' not in str(caught.value)


def test_mapping_constant_check_preserves_operator_data_and_depth_guard():
    plan = classification_plan()
    plan['template']['turns'] = {'literal': [{'prompt': 'A literal task.', 'scoring': {
        'kind': 'exact', 'answers': ['literal'], 'case_sensitive': True}}]}
    rows, _ = import_mapping.convert(records(1), plan)
    assert rows[0]['id'] == 'q0' and rows[0]['turns'] == plan['template']['turns']['literal']
    expression = {'literal': 1}
    for _ in range(42):
        expression = {'number': expression}
    plan['template']['category'] = expression
    with pytest.raises(ValueError, match='nesting exceeds'):
        import_mapping.convert(records(1), plan)


def test_mapping_can_cite_supplied_guides_but_cannot_invent_sources():
    plan = classification_plan()
    plan['supporting_sources'] = ['routing-guide']
    with pytest.raises(ValueError, match='supplied source IDs'):
        import_mapping.convert(records(1), plan)
    rows, _ = import_mapping.convert(records(1), plan, allowed_sources={'routing-guide'})
    assert rows[0]['sources'] == ['source', 'routing-guide']
    assert digest(records(1)[0]['content']) in rows[0]['evidence']
    import_mapping.assert_faithful(records(1), plan, rows, allowed_sources={'routing-guide'})
    plan['supporting_sources'] = ['source', 'routing-guide']
    rows, _ = import_mapping.convert(records(1), plan, allowed_sources={'routing-guide'})
    assert rows[0]['sources'] == ['source', 'routing-guide']


def test_independent_expectations_catch_literal_instead_of_field():
    original = records(3)
    wrong = classification_plan()
    wrong['template']['category'] = {'literal': 'intent'}
    checks = [{'record_id': r['record_id'], 'expected': {
        'id': r['content']['id'], 'family': r['content']['id'], 'category': r['content']['intent'],
        'turns': [{'prompt': r['content']['message'], 'scoring': {'kind': 'exact',
            'answers': [r['content']['intent']], 'case_sensitive': True}}]}} for r in original]
    review = {'verdict': 'pass', 'reason': 'Check each field independently.', 'checks': checks}
    with pytest.raises(ValueError, match='independently expected'):
        import_mapping.review(wrong, original, review)
    import_mapping.review(classification_plan(), original, review)
    review['checks'].pop()
    with pytest.raises(ValueError, match='every assigned'):
        import_mapping.review(classification_plan(), original, review)


def test_mapping_copies_nested_multiturn_scoring_and_explicit_scalar_conversion():
    row = fixture_questions(1)[0]
    row['turns'].append({'prompt': 'What is the numeric value?', 'scoring': {
        'kind': 'numeric', 'value': 2.5, 'absolute_tolerance': .01, 'relative_tolerance': 0}})
    record = {'record_id': 'r0', 'source_id': 'source', 'purpose': 'validation', 'content': {'task': row}}
    plan = {'template': {key: {'field': ['task', key]} for key in import_mapping.FIELDS},
            'explanation': 'Copy native multi-turn fields.'}
    assert import_mapping.convert([record], plan)[0][0]['turns'] == row['turns']
    record['content']['value'] = '2.50'
    assert import_mapping.evaluate({'number': {'field': ['value']}}, record) == 2.5
    assert import_mapping.evaluate({'text': {'number': {'field': ['value']}}}, record) == '2.5'
    assert import_mapping.evaluate({'record_id': True}, record) == 'r0'


def test_field_paths_start_inside_original_content_without_stripping_real_nested_keys():
    record = records(1)[0]
    assert import_mapping.evaluate({'field': ['id']}, record) == 'q0'
    with pytest.raises(ValueError, match='field is missing'):
        import_mapping.evaluate({'field': ['content', 'id']}, record)
    record['content']['content'] = {'id': 'actual-nested-id'}
    assert import_mapping.evaluate({'field': ['content', 'id']}, record) == 'actual-nested-id'
    assert import_mapping.evaluate({'field': ['id']}, record) == 'q0'


@pytest.mark.parametrize('claimed,valid', [(720.0, True), (720.000001, False),
                                         ('720', False), (True, False)])
def test_mapping_review_preserves_numeric_value_without_requiring_its_json_notation(claimed, valid):
    row = fixture_questions(1)[0]
    row['turns'][0]['scoring'] = {'kind': 'numeric', 'value': 720,
                                'absolute_tolerance': 0, 'relative_tolerance': 0}
    record = {'record_id': 'r0', 'source_id': 'source', 'purpose': 'validation', 'content': row}
    plan = {'template': {key: {'field': [key]} for key in import_mapping.FIELDS},
            'explanation': 'Native fields are already in the required schema.'}
    expected = deepcopy({key: row[key] for key in import_mapping.FIELDS})
    expected['turns'][0]['scoring']['value'] = claimed
    review = {'verdict': 'pass', 'reason': 'Independent expectations.',
              'checks': [{'record_id': 'r0', 'expected': expected}]}
    if valid:
        import_mapping.review(plan, [record], review)
        # The reviewer does not rewrite the original number or its snapshot identity.
        converted = import_mapping.convert([record], plan)[0][0]
        assert type(converted['turns'][0]['scoring']['value']) is int
    else:
        with pytest.raises(ValueError, match='independently expected'):
            import_mapping.review(plan, [record], review)


def test_mapping_review_sees_only_editable_fields_while_provenance_remains_recorded(tmp_path, monkeypatch):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    row = fixture_questions(1)[0]
    row.update(sources=['guide'], evidence='Original author evidence is retained in the input snapshot.')
    record = {'record_id': 'source-0', 'source_id': 'source', 'purpose': 'validation', 'content': row}
    plan = {'template': {key: {'field': [key]} for key in import_mapping.FIELDS},
            'explanation': 'Preserve native fields.', 'supporting_sources': ['guide']}
    state.update(stage='review_mapping', mapping_examples=[record], mapping_proposal=plan,
                 sources=[{'id': 'guide', 'text': 'Provided reference guide.'}])
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda s, role, context, awaiting: captured.update(context))
    flow._dispatch(state)
    assert set(captured['converted_examples'][0]) == import_mapping.FIELDS
    assert captured['converted_examples'][0]['turns'] == row['turns']
    assert captured['original_examples'][0]['content']['evidence'] == row['evidence']
    assert captured['required_record_ids'] == ['source-0']
    converted, _ = import_mapping.convert([record], plan, allowed_sources={'guide'})
    assert converted[0]['sources'] == ['source', 'guide']
    assert digest(row) in converted[0]['evidence']


def test_mapping_diagnostics_are_counts_not_approval_or_private_content():
    original = records(2); plan = classification_plan()
    converted = import_mapping.convert(original, plan)[0]
    reply = {'verdict': 'reject', 'reason': 'private-review-prose', 'checks': [
        {'record_id': record['record_id'], 'expected': {key: row[key] for key in import_mapping.FIELDS}}
        for record, row in zip(original, converted)]}
    report = import_mapping.review_diagnostics(plan, original, reply)
    assert report == {'verdict': 'reject', 'assigned_examples': 2, 'matching_examples': 2,
                      'mismatching_examples': 0, 'missing_examples': 0, 'invalid_or_duplicate_checks': 0}
    assert not any(value in json.dumps(report) for value in ('private-review-prose', 'Original message', 'label-', 'source-0'))
    with pytest.raises(ValueError, match='did not approve'):
        import_mapping.review(plan, original, reply)
    reply['checks'][1]['expected']['category'] = 'changed'
    reply['checks'].append(reply['checks'][0])
    report = import_mapping.review_diagnostics(plan, original, reply)
    assert (report['matching_examples'], report['mismatching_examples'], report['invalid_or_duplicate_checks']) == (1, 1, 1)


def test_reviewer_retry_gets_its_previous_verdict_while_main_only_gets_counts(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode.update(reject_mapping_review_once=True, retry_errors=True)
    config = fixture_config(tmp_path); path = tmp_path / 'pool.json'
    atomic(path, input_rows())
    config['data'].update(questions=0, batch_size=4, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert mode['mapping_calls'] == 1  # reviewer is repaired; a correct mapping is not regenerated
    reviews = [json.loads(r['messages'][1]['content']) for r in requests
               if 'independent data verifier reviewing a proposed import mapping' in r['messages'][0]['content']]
    assert len(reviews) == 2
    repair = reviews[1]['repair']
    assert repair['previous_review']['reason'] == 'mapping-private-review-reason'
    assert repair['check_summary']['matching_examples'] == 4
    for r in requests:
        if 'global main agent' not in r['messages'][0]['content']:
            continue
        c = json.loads(r['messages'][1]['content'])
        assert 'mapping-private-review-reason' not in json.dumps(c)
        if c['error']:
            assert c['mapping_review']['matching_examples'] == 4
            assert c['mapping_review']['verdict'] == 'reject'
        else:
            assert c['mapping_review'] is None


@pytest.mark.parametrize('expression', [
    'intent', {'field': 'intent'}, {'field': ['absent']}, {'field': ['message', 0]},
    {'field': ['intent'], 'literal': 'intent'}, {'record_id': 1},
    {'number': {'literal': 'NaN'}}, {'number': {'literal': True}},
    {'number': {'literal': 'private-invalid-value'}},
])
def test_bad_mapping_is_rejected_without_echoing_original_value(expression):
    with pytest.raises(ValueError) as caught:
        import_mapping.evaluate(expression, records(1)[0])
    assert 'private-invalid-value' not in str(caught.value)


def test_late_missing_reference_blocks_source_before_any_publication(tmp_path, endpoint):
    env, _, mode = endpoint
    config = fixture_config(tmp_path)
    rows = input_rows()
    rows[-1].pop('answer')
    path = tmp_path / 'pool.json'
    atomic(path, rows)
    config['data'].update(questions=0, batch_size=2, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow)
    assert state['stage'] == 'incomplete'
    assert state['import_index'] == 0 and not state['import_accepted']
    assert not list((flow.store.root / 'observations').glob('*.json'))
    assert mode['mapping_calls'] == 1


def test_fixed_validation_keeps_disputed_reference_and_all_records(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode['withhold'] = ['q11']
    config = fixture_config(tmp_path)
    declarations = []
    for purpose, start, stop in [('train', 0, 6), ('validation', 6, 12)]:
        rows = input_rows(start, stop)
        if purpose == 'validation':
            rows[-1]['answer'] = 'original-disputed-reference'
        path = tmp_path / (purpose + '.json')
        atomic(path, rows)
        declarations.append({'path': str(path), 'purpose': purpose})
    config['data'].update(questions=0, batch_size=3, imports=declarations)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert len(state['dataset']['validation']) == 6
    disputed = next(q for q in state['dataset']['validation'] if q['id'] == 'q11')
    assert disputed['turns'][0]['scoring']['answers'] == ['original-disputed-reference']
    assert state['validation_version']['flagged_original_count'] == 1
    assert state['validation_version']['original_user_count'] == 6
    assert state['validation_measurements']['q11'][0]['score'] == 0
    assert flow.status()['validation']['count'] == 6
    progress = flow._main_context(state)['import_progress']
    assert progress['approved_records'] == 11 and progress['retained_records'] == 12
    assert progress['flagged_original_validation_records'] == 1 and progress['withheld_records'] == 0
    assert mode['mapping_calls'] == 2  # one per file, not one per batch
    for request in requests:
        if 'global main agent' in request['messages'][0]['content']:
            assert 'original-disputed-reference' not in request['messages'][1]['content']
    state['dataset']['validation'].pop()
    flow.store.save(state)
    with pytest.raises(ValueError, match='fixed validation version changed'):
        flow.step()


def test_rejected_mapping_can_be_repaired_before_conversion(tmp_path, endpoint):
    env, _, mode = endpoint
    mode['bad_mapping_once'] = True
    config = fixture_config(tmp_path)
    path = tmp_path / 'pool.json'
    atomic(path, input_rows())
    config['data'].update(questions=0, batch_size=4, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert mode['mapping_calls'] == 2
    assert any(e['kind'] == 'execution_failed' and 'independently expected' in e['error'] for e in state['events'])
    assert all(q['category'] == 'reverse' for rows in state['dataset'].values() for q in rows)
    assert not any(e['kind'] == 'imports_review_restarted' for e in state['events'])


def test_review_repairs_platform_ids_without_changing_question_ids(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode.update(wrong_review_ids_once=True, retry_errors=True)
    config = fixture_config(tmp_path); path = tmp_path / 'pool.json'
    atomic(path, input_rows())
    config['data'].update(questions=0, batch_size=4, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path)); state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'independent data verifier reviewing a proposed import mapping' in r['messages'][0]['content']]
    assert len(contexts) == 2
    assert contexts[0]['required_record_ids'] == contexts[1]['required_record_ids']
    repair = contexts[1]['repair']
    assert 'checks[].record_id' in repair['error'] and 'expected.id' in repair['error']
    assert repair['check_summary']['invalid_or_duplicate_checks'] == 4
    assert {row['id'] for rows in state['dataset'].values() for row in rows} == {row['id'] for row in input_rows()}
    assert mode['mapping_calls'] == 1


@pytest.mark.parametrize('action', ['retry', 'revise_mapping'])
def test_worker_returns_all_constant_locations_with_the_rejected_mapping(tmp_path, endpoint, action):
    env, requests, mode = endpoint
    mode.update(bare_mapping_constants_once=True, retry_errors=True,
                revise_bad_mapping=action == 'revise_mapping')
    config = fixture_config(tmp_path); path = tmp_path / 'pool.json'
    atomic(path, input_rows())
    config['data'].update(questions=0, batch_size=4, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path)); state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'data builder specifying a reusable import mapping' in r['messages'][0]['content']]
    assert len(contexts) == 2
    repair = contexts[1]['repair']
    assert all('template.turns[0].scoring.' + key in repair['error'] for key in ('kind', 'case_sensitive'))
    assert repair['previous_mapping']['template']['turns'][0]['scoring']['kind'] == 'exact'
    assert any(e['kind'] == 'main_decision' and e['decision']['action'] == action for e in state['events'])


@pytest.mark.parametrize('action', ['retry', 'revise_mapping'])
def test_mapping_repair_receives_its_own_rejected_plan_not_an_earlier_sources_plan(tmp_path, endpoint, action):
    env, requests, mode = endpoint
    mode.update(bad_mapping_root_call=2, retry_errors=True, revise_bad_mapping=action == 'revise_mapping')
    config = fixture_config(tmp_path); rows = fixture_questions(12); declarations = []
    for purpose, selected in [('train', rows[:6]), ('validation', rows[6:])]:
        path = tmp_path / (purpose + '.json'); atomic(path, selected)
        declarations.append({'id': purpose, 'path': str(path), 'purpose': purpose})
    config['data'].update(questions=0, batch_size=4, imports=declarations)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path)); state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'data builder specifying a reusable import mapping' in r['messages'][0]['content']]
    assert [c['source_id'] for c in contexts] == ['train', 'validation', 'validation']
    assert contexts[1]['source_rows'][0] == rows[6]
    assert contexts[1]['source_record_ids']
    assert all('import_records' not in c for c in contexts)
    assert not (contexts[1].get('repair') or {}).get('previous_mapping')
    previous = contexts[2]['repair']['previous_mapping']
    assert previous['template']['id'] == {'field': ['content', 'id']}
    assert len(state['dataset']['train']) == len(state['dataset']['validation']) == 6
    assert any(e['kind'] == 'main_decision' and e['decision']['action'] == action for e in state['events'])


def test_fixed_validation_preserves_duplicates_and_does_not_absorb_pool():
    rows = fixture_questions(4)
    rows[1]['turns'] = deepcopy(rows[0]['turns'])
    rows[2]['turns'] = deepcopy(rows[0]['turns'])
    result, excluded = imports.assign(rows, {'q0': 'validation', 'q1': 'validation', 'q2': 'pool', 'q3': 'pool'},
                                      fraction=.5, seed='x')
    assert {q['id'] for q in result['validation']} == {'q0', 'q1'}
    assert {q['id'] for q in result['train']} == {'q3'}
    assert len({q['family'] for q in result['validation']}) == 1
    assert {q['id'] for q in excluded} == {'q2'}


@pytest.mark.parametrize('overlap', ['train_duplicate', 'pool_exact', 'pool_family'])
def test_import_publication_seals_validation_with_excluded_records(tmp_path, overlap):
    from test_domain_customization import complete_relations
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    rows = fixture_questions(5)
    purposes = {'q0': 'validation', 'q1': 'validation', 'q2': 'train', 'q3': 'train', 'q4': 'pool'}
    if overlap == 'train_duplicate':
        rows[3]['turns'] = deepcopy(rows[2]['turns'])
        excluded_id, training_ids = 'q3', {'q2', 'q4'}
    elif overlap == 'pool_exact':
        rows[4]['turns'] = deepcopy(rows[0]['turns'])
        excluded_id, training_ids = 'q4', {'q2', 'q3'}
    else:
        rows[4]['family'] = rows[0]['family']
        excluded_id, training_ids = 'q4', {'q2', 'q3'}
    state['config']['data']['questions'] = 0
    state.update(import_accepted=rows, import_purposes=purposes,
                 import_records=[{'purpose': purposes[row['id']]} for row in rows],
                 data_issues=[{'id': 'q1', 'status': 'retained_original_validation_with_flag'}])

    flow._publish_imports(state)
    complete_relations(flow, state)
    flow._publish_imports(state)

    assert state['stage'] == 'train'
    assert {row['id'] for row in state['dataset']['train']} == training_ids
    assert {row['id'] for row in state['dataset']['validation']} == {'q0', 'q1'}
    assert any(issue['id'] == excluded_id and 'reason' in issue for issue in state['data_issues'])
    version = state['validation_version']
    assert (version['count'], version['original_user_count'], version['flagged_original_count']) == (2, 2, 1)
    saved = json.loads((flow.store.root / 'validation-versions' / (version['sha256'] + '.json')).read_text())
    assert saved['questions'] == state['dataset']['validation']
    assert saved['version'] == version
    flow._check_validation_version(state)


def test_original_validation_reference_conflict_is_not_silent_filtering():
    rows = fixture_questions(2)
    rows[1]['turns'][0]['prompt'] = rows[0]['turns'][0]['prompt']
    result, excluded = imports.assign(rows, {'q0': 'validation', 'q1': 'validation'}, fraction=.5, seed='x')
    assert len(result['validation']) == 2 and not excluded
    assert result['validation'][0]['turns'][0]['scoring'] != result['validation'][1]['turns'][0]['scoring']


def test_import_solver_gets_public_documents_but_never_original_answer_records(tmp_path):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state.update(draft_origin='import', draft=fixture_questions(1),
                 sources=[{'id': 'guide', 'text': 'Public supporting knowledge'}],
                 import_records=[{'content': {'answer': 'private-original-answer'}}])
    assert flow._draft_sources(state) == state['sources']
    assert 'private-original-answer' not in json.dumps(flow._draft_sources(state))


def test_retry_instructions_do_not_replace_construction_objective(tmp_path, monkeypatch):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state.update(stage='plan', objective='Construct new validation questions.',
                 data_objective='Construct new validation questions.', data_purpose='validation',
                 error='malformed independent solution', failed_operation={'job': 'old-solve', 'awaiting': 'solve'})
    atomic(flow.store.root / 'jobs/old-solve/request.json',
           {'kind': 'agent', 'payload': {'role': 'solve', 'context': {}, 'timeout': 10}})
    submitted = {}
    monkeypatch.setattr(flow.store, 'submit', lambda state, kind, payload, **kw: submitted.update(payload))
    flow._decide(state, {'action': 'retry', 'reason': 'Repair this solution reply only.',
                        'objective': 'Return one JSON solutions object.', 'confidence': 1})
    assert submitted['context']['repair']['objective'] == 'Return one JSON solutions object.'
    assert state['objective'] == state['data_objective'] == 'Construct new validation questions.'
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda state, role, context, awaiting: captured.update(context))
    state['stage'] = 'build'
    flow._dispatch(state)
    assert captured['objective'] == 'Construct new validation questions.'
    assert captured['purpose'] == 'validation'
    assert 'solutions object' not in json.dumps(captured)


def test_import_completion_starts_generation_with_a_fresh_task_objective(tmp_path, monkeypatch):
    from test_domain_customization import complete_relations
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state.update(import_accepted=fixture_questions(2), import_purposes={'q0': 'train', 'q1': 'train'},
                 objective='Repair failed import JSON only.', data_repair={'objective': 'Repair old mapping.'})
    flow._publish_imports(state)
    complete_relations(flow, state)
    flow._publish_imports(state)
    assert state['stage'] == 'build' and state['data_purpose'] == 'validation'
    assert state['data_objective'].startswith('Construct independent validation questions')
    assert 'data_repair' not in state
    captured = {}
    monkeypatch.setattr(flow, '_agent', lambda state, role, context, awaiting: captured.update(context))
    flow._dispatch(state)
    assert 'Repair failed import' not in json.dumps(captured)


def test_failed_measurement_reports_persisted_partial_progress_to_main(tmp_path):
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    job = flow.store.root / 'jobs/partial-measurement'
    request = {'kind': 'measure', 'payload': {}}
    input_sha256 = digest(request)
    state.update(stage='train', awaiting='train',
                 pending={'id': job.name, 'input_sha256': input_sha256})
    atomic(job / 'request.json', request)
    atomic(job / 'progress.json',
           {'completed': 194, 'total': 210, 'measurement_id': 'opaque-measurement'})
    atomic(job / 'result.json', {'status': 'failed', 'error': 'actor exited',
                                 'elapsed_s': 1, 'input_sha256': input_sha256})
    flow.store.save(state)
    assert flow.step() == 'plan'
    context = flow._main_context(flow.store.read())
    assert context['workflow_progress']['active_failure']['operation']['progress'] == {
        'completed': 194, 'total': 210, 'measurement_id': 'opaque-measurement'}
    assert context['validation'] is None


@pytest.mark.parametrize('verdict', ['reject', 'uncertain'])
def test_fixed_disputed_command_still_requires_independent_scorer_checks(verdict):
    row = fixture_questions(1)[0]
    row['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer): return float(answer == "ok")',
        'cases': [{'answer': 'ok', 'score': 1}, {'answer': 'bad', 'score': 0}]}
    review = {'id': 'q0', 'verdict': verdict, 'reason': 'Disputed reference.', 'family': 'f0'}
    with pytest.raises(ValueError, match='scorer needs'):
        data.review_result([row], {'reviews': [review]}, retain_ids={'q0'})
    review['scorer_tests'] = {'0': [{'answer': 'ok', 'score': 1}, {'answer': 'different', 'score': 0}]}
    assert len(data.review_result([row], {'reviews': [review]}, retain_ids={'q0'})) == 1
