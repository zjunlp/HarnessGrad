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
    config = fixture_config(tmp_path)
    declarations, originals = [], {}
    splits = [('pool', 0, 12)] if scenario == 'pool' else [('train', 0, 6)]
    if scenario in ('fixed', 'mixed'):
        splits.append(('validation', 6, 12))
    for purpose, first, last in splits:
        path = tmp_path / f'{purpose}.{kind}'
        write_input(path, input_rows(first, last), kind)
        originals[path] = path.read_bytes()
        declarations.append({'path': str(path), 'purpose': purpose})
    config['data'] = {'questions': 6 if scenario == 'train_only' else 2 if scenario == 'mixed' else 0,
                      'validation_fraction': 0.5, 'batch_size': 4, 'imports': declarations}
    config = configuration(config, base=tmp_path)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert len(state['dataset']['validation']) == 6
    assert len(state['dataset']['train']) == (8 if scenario == 'mixed' else 6)
    if scenario != 'pool':
        assert {f'q{i}' for i in range(6)} <= {row['id'] for row in state['dataset']['train']}
        assert not {f'q{i}' for i in range(6)} & {row['id'] for row in state['dataset']['validation']}
    for path, original in originals.items():
        assert path.read_bytes() == original
    for receipt in state['import_receipts']:
        assert Path(receipt['snapshot']).read_bytes() == originals[Path(receipt['path'])]
    versions = [read_json(p) for p in (flow.store.root / 'imports/versions').glob('*.json')]
    assert sum(len(version['mappings']) for version in versions) == sum(last-first for _, first, last in splits)
    assert all(item['source_status'] == 'not_provided' for version in versions for item in version['mappings'])
    for request in requests:
        if 'Solve each public question' in request['messages'][0]['content']:
            context = json.loads(request['messages'][1]['content'])
            assert 'import_records' not in context and 'original_imports' not in context
            assert all('scoring' not in turn for row in context['questions'] for turn in row['turns'])


def test_import_correction_is_proposed_reviewed_and_original_answer_retained(tmp_path, endpoint):
    env, _, mode = endpoint
    mode.update(correct_import=True, withhold=['q11'])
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
    assert next(row for row in approved if row['id'] == 'q0')['turns'][0]['scoring']['answers'] != ['wrong-original-reference']
    assert 'q11' not in {row['id'] for row in approved}
    assert any(item['id'] == 'q11' for item in state['data_issues'])
    version = next((flow.store.root / 'imports/versions').glob('*.json'))
    proposal = read_json(version)
    assert any('correction' in change for item in proposal['mappings'] for change in item['changes'])
    assert (flow.store.root / 'jobs' / proposal['review_job'] / 'result.json').exists()


def test_import_cross_split_conflicts_and_duplicates_are_explicit():
    rows = fixture_questions(2)
    rows[1]['turns'] = deepcopy(rows[0]['turns'])
    with pytest.raises(ValueError, match='crosses declared'):
        user_data.assign(rows, {'q0': 'train', 'q1': 'validation'}, fraction=.5, seed='test')
    result, excluded = user_data.assign(rows, {'q0': 'train', 'q1': 'train'}, fraction=.5, seed='test')
    assert len(result['train']) == 1 and excluded == [{'id': 'q1', 'reason': 'exact duplicate', 'retained': 'q0'}]
    rows[1]['turns'][0]['scoring']['answers'] = ['contradiction']
    with pytest.raises(ValueError, match='conflicting scoring'):
        user_data.assign(rows, {}, fraction=.5, seed='test')


def test_import_purpose_and_snapshot_cannot_be_changed(tmp_path):
    path = tmp_path / 'input.json'
    atomic(path, input_rows())
    config = fixture_config(tmp_path)
    config['data'].update(questions=0, imports=[{'path': str(path), 'purpose': 'test'}])
    with pytest.raises(ValueError, match='tests are separate'):
        configuration(config, base=tmp_path)
    declarations = [{'id': 'input', 'path': str(path), 'purpose': 'pool', 'format': 'json'}]
    receipts, records = user_data.snapshot(declarations, tmp_path / 'run')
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
    from harnessgrad.customization.workflow import artifacts, execution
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
                   'candidate': {'path': str(source), 'sha256': artifacts.identity(source)},
                   'questions': fixture_questions(1), 'models': {}, 'sample': 'formal'}
        root = tmp_path / 'measurements'
        with pytest.raises(ValueError, match='visible through sandbox mount'):
            execution.measure(payload, run_root=root, progress=lambda value: None)
        assert not list((root / 'observations').glob('*.json'))
