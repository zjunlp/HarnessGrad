"""Actual import pipeline with fresh role contexts and controlled model replies."""
from copy import deepcopy
import csv
import json
from pathlib import Path

import pytest

from harnessgrad.customization.workflow import imports as user_data
from harnessgrad.customization.workflow.contracts import configuration, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import endpoint, fixture_config, fixture_questions, drive


def input_rows(start=0, stop=12):
    return [{'id': row['id'], 'question': row['turns'][0]['prompt'],
             'answer': row['turns'][0]['scoring']['answers'][0]}
            for row in fixture_questions(stop)[start:]]


def write_input(path, rows, kind):
    if kind == 'json':
        atomic(path, rows)
    elif kind == 'jsonl':
        path.write_text(''.join(json.dumps(row) + '\n' for row in rows))
    else:
        with path.open('w') as stream:
            writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
            writer.writeheader()
            writer.writerows(rows)


@pytest.mark.parametrize('scenario,kind', [('pool', 'csv'), ('fixed', 'jsonl'), ('train_only', 'json'), ('mixed', 'json')])
def test_user_import_end_to_end_preserves_purposes_and_originals(tmp_path, endpoint, scenario, kind):
    env, requests, mode = endpoint
    if scenario == 'pool':
        mode['request_trial_ids'] = ['q0']
    config = fixture_config(tmp_path)
    declarations, originals = [], {}
    splits = [('pool', 0, 12)] if scenario == 'pool' else [('train', 0, 6)]
    if scenario in ('fixed', 'mixed'):
        splits.append(('validation', 6, 12))
    for purpose, first, last in splits:
        path = tmp_path / f'{purpose}.{kind}'
        rows = input_rows(first, last)
        if scenario == 'fixed' and purpose == 'validation':
            rows[0] = {**input_rows(0, 1)[0], 'id': rows[0]['id']}
        if scenario == 'pool':
            for row in rows:
                row['notes'] = 'x' * 180_000
        write_input(path, rows, kind)
        originals[path] = path.read_bytes()
        if scenario == 'pool':
            assert len(originals[path]) > 2 * 1024 * 1024
        declarations.append({'path': str(path), 'purpose': purpose})
    config['data'] = {'questions': 6 if scenario == 'train_only' else 2 if scenario == 'mixed' else 0,
                      'batch_size': 4, 'imports': declarations}
    if scenario == 'pool':
        config['data']['validation_fraction'] = 0.5
    config = configuration(config, base=tmp_path)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    if scenario == 'pool':
        halfway = drive(flow, stop=lambda state: state['import_index'] == 4)
        assert halfway['import_index'] == 4
        assert {'import_records', 'import_batch', 'mapping_examples'}.isdisjoint(halfway)
        flow = Workflow(flow.store.root, env=env)
        flow.resume()
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert len(state['dataset']['validation']) == 6
    assert len(state['dataset']['train']) == (8 if scenario == 'mixed' else 6)
    if scenario != 'pool':
        assert {f'q{i}' for i in range(6)} <= {row['id'] for row in state['dataset']['train']}
        assert not {f'q{i}' for i in range(6)} & {row['id'] for row in state['dataset']['validation']}
    if scenario == 'fixed':
        train = next(row for row in state['dataset']['train'] if row['id'] == 'q0')
        validation = next(row for row in state['dataset']['validation'] if row['id'] == 'q6')
        assert train['turns'] == validation['turns']
    for path, original in originals.items():
        assert path.read_bytes() == original
    for receipt in state['import_receipts']:
        assert Path(receipt['snapshot']).read_bytes() == originals[Path(receipt['path'])]
    versions = [read_json(p) for p in (flow.store.root / 'imports/versions').glob('*.json')]
    assert sum(len(version['mappings']) for version in versions) == sum(last-first for _, first, last in splits)
    assert all(item['source_status'] == 'not_provided' for version in versions for item in version['mappings'])
    import_contexts = [json.loads(request['messages'][1]['content']) for request in requests
                       if 'data builder specifying a reusable import mapping' in request['messages'][0]['content']]
    assert import_contexts
    assert len(import_contexts) == len(splits)
    assert all(0 < len(context['source_rows']) <= 4
               and 'existing_questions' not in context for context in import_contexts)
    assert len(state['import_plans']) == len(splits)
    assert state['validation_version']['count'] == 6
    contexts = [json.loads(request['messages'][1]['content']) for request in requests]
    assert not any('pairs' in context for context in contexts)
    review_contexts = [context for context in contexts if context.get('review_contract') == 'outcome_v2']
    assert review_contexts and all('existing_questions' not in context for context in review_contexts)
    trial_contexts = [context for context in contexts if context.get('verify_mode') == 'independent_trial']
    if scenario == 'pool':
        (trial,) = trial_contexts
        assert 'import_records' not in trial and 'original_imports' not in trial
        assert trial['questions'] == [{'id': 'question-1', 'turns': [{'prompt': input_rows(0, 1)[0]['question']}]}]
        assert any([item['id'] for item in context['independent_solutions']] == ['q0']
                   for context in review_contexts)
    else:
        assert trial_contexts == []
        assert all(context['independent_solutions'] == [] for context in review_contexts)


def test_import_calibration_rechecks_only_selected_controls_without_changing_original_records(tmp_path, endpoint):
    env, requests, mode = endpoint
    config = fixture_config(tmp_path)
    original = fixture_questions(4)
    path = tmp_path / 'pool.json'
    atomic(path, original)
    config['data'] = {'questions': 0, 'validation_fraction': 0.5, 'batch_size': 4,
                      'imports': [{'path': str(path), 'purpose': 'pool'}]}
    for row in original[:2]:
        answer, = row['turns'][0]['scoring']['answers']
        mode.setdefault('scorer_tests', {})[row['id']] = {
            '0': [{'answer': answer, 'score': 0}, {'answer': 'wrong fixture', 'score': 1}]}
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))

    def waiting(state):
        return (state.get('failed_operation') or {}).get('diagnostics', {}).get('quality_recovery')

    initial = drive(flow, stop=waiting)
    original_draft = initial['draft']
    assert initial['import_index'] == 0
    assert list(initial['import_quality_blocks']) == ['q0', 'q1']
    for index, sid in enumerate(('q0', 'q1')):
        del mode['scorer_tests'][sid]
        with flow.store.transaction():
            state = flow.store.read()
            recovery = flow._main_context(state)
            assert not recovery['quality_recovery']['can_redraft']
            assert 'repair_scenarios' not in recovery['allowed_actions']
            flow._decide(state, {
                'action': 'recheck_scenarios', 'scenario_ids': [sid],
                'reason': 'Review the selected control results.',
                'objective': 'Keep the original reference and verify the expected control scores.',
                'confidence': 1.0,
            })
            flow.store.save(state)

        def completed_scope(state):
            return waiting(state) if index == 0 else state['stage'] == 'train' and state['pending'] is None

        state = drive(flow, stop=completed_scope)
        assert state['draft'] == original_draft
        if index == 0:
            assert list(state['import_quality_blocks']) == ['q1']

    assert state['stage'] == 'train'
    assert {row['id'] for part in state['dataset'].values() for row in part} == {'q0', 'q1', 'q2', 'q3'}
    assert read_json(path) == original
    contexts = [json.loads(request['messages'][1]['content']) for request in requests]
    rechecks = [context for context in contexts if 'review_followups' in context]
    assert [[row['id'] for row in context['questions']] for context in rechecks] == [['q0'], ['q1']]
    assert all(len(context['original_imports']) == 1 for context in rechecks)
    receipt, = (flow.store.root / 'imports' / 'versions').glob('*.json')
    assert set(read_json(receipt)['recheck_jobs']) == {'q0', 'q1'}


def test_import_never_corrects_original_answer_during_conversion(tmp_path, endpoint):
    env, _, mode = endpoint
    mode.update(withhold=['q11'])
    config = fixture_config(tmp_path)
    rows = input_rows()
    rows[0]['answer'] = 'wrong-original-reference'
    path = tmp_path / 'pool.json'
    atomic(path, rows)
    config['data'].update(questions=0, imports=[{'path': str(path), 'purpose': 'pool'}])
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(configuration(config, base=tmp_path))
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    assert read_json(state['import_receipts'][0]['snapshot'])[0]['answer'] == 'wrong-original-reference'
    approved = state['dataset']['train'] + state['dataset']['validation']
    assert next(row for row in approved if row['id'] == 'q0')['turns'][0]['scoring']['answers'] == ['wrong-original-reference']
    assert 'q11' in {row['id'] for row in approved}
    assert any(item['id'] == 'q11' for item in state['data_issues'])
    version = next((flow.store.root / 'imports/versions').glob('*.json'))
    proposal = read_json(version)
    assert all('Deterministic conversion' in change for item in proposal['mappings'] for change in item['changes'])
    assert (flow.store.root / 'jobs' / proposal['review_job'] / 'result.json').exists()


def test_import_assignment_rejects_one_family_across_declared_splits():
    rows = fixture_questions(2)
    rows[1]['turns'] = deepcopy(rows[0]['turns'])
    rows[1]['family'] = rows[0]['family']
    purposes = {'q0': 'train', 'q1': 'validation'}
    with pytest.raises(ValueError, match='cannot span training and validation'):
        user_data.assign(rows, purposes, fraction=.5, seed='test')


@pytest.mark.parametrize('kind,content', [
    ('json', '[{"question":"2+2","answer":"4","answer":"5"}]'),
    ('jsonl', '{"question":"2+2","answer":"4","answer":"5"}\n'),
    ('json', '[{"question":"2+2","answer":NaN}]'),
    ('jsonl', '{"question":"2+2","answer":Infinity}\n'),
    ('json', '[{"question":"large number","answer":1e999}]'),
    ('jsonl', '{"question":"large number","answer":-1e999}\n'),
    ('csv', 'question,answer,answer\n2+2,4,5\n'),
    ('csv', 'question,,answer\n2+2,unused,4\n'),
    ('csv', 'question,answer\n2+2,4,extra\n'),
    ('csv', 'question,answer\n2+2\n'),
])
def test_malformed_import_does_not_silently_change_original_fields(tmp_path, kind, content):
    path = tmp_path / f'input.{kind}'
    path.write_text(content)
    run = tmp_path / 'run'
    with pytest.raises(ValueError):
        user_data.snapshot([{'id': 'input', 'path': str(path), 'purpose': 'pool', 'format': kind}], run)
    assert path.read_text() == content
    assert not (run / 'imports').exists()


def test_valid_csv_preserves_quoted_fields_empty_cells_and_multiline_text(tmp_path):
    path = tmp_path / 'input.csv'
    path.write_text('\ufeffquestion,answer,notes\n"First line, with comma\nSecond line",42,\n')
    receipts = user_data.snapshot([
        {'id': 'input', 'path': str(path), 'purpose': 'train', 'format': 'csv'}], tmp_path / 'run')
    records = user_data.read_batch(receipts[0], 0, 1)
    assert records[0]['content'] == {
        'question': 'First line, with comma\nSecond line', 'answer': '42', 'notes': ''}


def test_invalid_import_can_be_corrected_before_initialization(tmp_path):
    config = fixture_config(tmp_path)
    path = tmp_path / 'pool.json'
    path.write_text('[{"id":"q0","answer":"first","answer":"second"}]')
    config['data'].update(questions=0, imports=[{'path': str(path), 'purpose': 'pool'}])
    config = configuration(config, base=tmp_path)
    flow = Workflow(tmp_path / 'run', env={})
    with pytest.raises(ValueError):
        flow.initialize(config)
    assert not (flow.store.root / 'state.json').exists()
    assert not (flow.store.root / 'versions').exists()
    atomic(path, input_rows())
    flow.initialize(config)
    state = flow.store.read()
    assert 'import_records' not in state
    assert state['import_receipts'][0]['records'] == 12
    assert read_json(state['import_receipts'][0]['snapshot']) == input_rows()


def test_import_purpose_and_snapshot_cannot_be_changed(tmp_path):
    path = tmp_path / 'input.json'
    atomic(path, input_rows())
    config = fixture_config(tmp_path)
    config['data'].update(questions=0, imports=[{'path': str(path), 'purpose': 'test'}])
    with pytest.raises(ValueError, match='development imports accept train, validation or pool'):
        configuration(config, base=tmp_path)
    declarations = [{'id': 'input', 'path': str(path), 'purpose': 'pool', 'format': 'json'}]
    receipts = user_data.snapshot(declarations, tmp_path / 'run')
    records = user_data.read_batch(receipts[0], 0, receipts[0]['records'])
    Path(receipts[0]['snapshot']).write_text('[]')
    with pytest.raises(ValueError, match='snapshot changed'):
        user_data.check_snapshots(receipts)
    converted = fixture_questions()
    reply = {'mappings': [{'record_id': r['record_id'], 'question_id': q['id'],
                          'changes': [], 'source_status': 'not_provided', 'purpose': 'validation'}
                         for r, q in zip(records, converted)]}
    with pytest.raises(ValueError, match='mapping needs'):
        user_data.mapping(records, converted, reply)


def test_actor_cannot_project_original_user_answers_through_runtime_paths(tmp_path, monkeypatch):
    import tempfile
    from harnessgrad.core.source_tree import identity
    from harnessgrad.customization.workflow import execution
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    # Outside /tmp: a /tmp projection is independently hidden by the sandbox.
    with tempfile.TemporaryDirectory(prefix='hg-private-import-', dir=Path.home()) as directory:
        private = Path(directory) / 'user-answers.json'
        atomic(private, input_rows())
        config['data']['imports'] = [{'path': str(private), 'purpose': 'pool'}]
        manifest = read_json(source / 'harness.json')
        manifest['runtime_paths'] = [str(private)]
        atomic(source / 'harness.json', manifest)
        monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
        payload = {'run_id': 'private-import', 'config': config,
                   'candidate': {'path': str(source), 'sha256': identity(source)},
                   'questions': fixture_questions(1), 'models': {}, 'sample': 'formal'}
        root = tmp_path / 'measurements'
        with pytest.raises(ValueError, match='visible through sandbox mount'):
            execution.measure(payload, run_root=root, progress=lambda value: None)
        assert not list((root / 'observations').glob('*.json'))
