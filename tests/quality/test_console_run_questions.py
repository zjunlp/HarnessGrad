"""Offline coverage of retained drafts and the operator's case receipts."""
from __future__ import annotations

from copy import deepcopy
import os
import time
from types import SimpleNamespace

from console.customization import questions
from harnessgrad.customization.workflow.public_summary import work_summary
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.runs.case_ops import CaseOperations
from harnessgrad.customization.workflow.runs.operations import Operations
from harnessgrad.customization.workflow.store import Store, atomic
from harnessgrad.customization.workflow.timeline import page


def _flow(tmp_path):
    root = tmp_path / 'run'
    state = {
        'config': {'goal': 'Check unit conversions.', 'protocol': {},
                   'execution': {'verify_timeout_s': 10, 'request_timeout_s': 10}},
        'implementation_sha256': 'a' * 64, 'stage': 'plan', 'phase': 1,
        'models': {}, 'events': [], 'sources': [], 'work': {},
        'dataset': {'train': [], 'validation': []},
    }
    flow = SimpleNamespace(root=root, store=Store(root), paused=lambda: False,
                           env={'PATH': os.environ['PATH'], 'HOME': str(tmp_path)})
    return flow, CaseOperations(flow), state


def _question(prompt, rule, **extra):
    return {'id': 'depth', 'category': 'Conversion', 'family': 'depth', 'sources': [],
            'evidence': 'The inputs appear in the prompt.', 'turns': [{'prompt': prompt, 'scoring': rule}], **extra}


def _submit(ops, state, workspace, question, **kwargs):
    atomic(workspace / 'draft.json', question)
    return ops.submit_case(state, workspace, 'draft.json', 'train', **kwargs)


def _block(record, title):
    return next(part for part in record['blocks'] if part['label']['en'] == title)


def test_pinned_case_revision_keeps_actual_checks_and_submission(tmp_path):
    flow, ops, state = _flow(tmp_path)
    workspace = tmp_path / 'workspace'
    row = _question('Convert 1.8 km to metres.', {'kind': 'exact', 'answers': ['1800'], 'case_sensitive': True})
    draft = _submit(ops, state, workspace, row, difficulty='Choose the conversion factor.')
    created = time.time()
    state['work']['verify'] = {'id': 'verify', 'kind': 'verify', 'inputs': {'cases': {'depth': draft['version']}},
                               'status': 'running', 'created_at': created}
    assert questions.rows(flow.root, state)[0]['status'] == 'reviewing'
    assert work_summary(state)['drafts'] == {'reviewing': 1}
    assert work_summary(state)['active_jobs'][0]['case_ids'] == ['depth']

    review = {'outcome': 'pass', 'reason': 'Equivalent precision should pass.', 'scorer_tests': {'0': [
        {'answer': '1800', 'score': 1}, {'answer': '1800.00', 'score': 1},
        {'answer': '2000', 'score': 0}]}}
    atomic(workspace / 'review.json', review)
    request = ops.review(state, workspace, 'depth', draft['version'], 'review.json')
    state['work']['review'] = {'kind': 'review', 'status': 'completed', 'created_at': created,
                               'inputs': request, 'parent': 'verify'}
    checked = ops.check_review(state, request, 'review')
    assert [(item['control'], item['actual']) for item in checked['control_results']] == [(1, 1.0), (2, 0.0)]
    replay = ops.check_review(state, request, 'review')
    assert replay == checked
    receipt = ops.commit_review(state, request, checked, job_id='review')
    state['work']['review']['result'] = receipt
    assert questions.rows(flow.root, state)[0]['status'] == 'needs_revision'
    state['work']['verify']['status'] = 'completed'
    assert receipt['state'] == 'needs_revision'
    assert 'control_results' not in receipt
    assert 'control_results' not in ops.read_draft(state, 'depth')
    state['work']['solve'] = {'kind': 'solve', 'status': 'completed', 'created_at': created,
                              'inputs': {'case_id': 'depth', 'version': draft['version']}, 'result': '1800.00'}

    fixed = deepcopy(row)
    fixed['turns'][0]['scoring'] = {'kind': 'numeric', 'value': 1800,
                                     'absolute_tolerance': 0, 'relative_tolerance': 0}
    _submit(ops, state, workspace, fixed, reason='Permit equivalent decimals.')
    assert questions.rows(flow.root, state)[0]['version'] == 2
    old = questions.detail(flow.root, state, 'depth@1')
    assert old['version'] == 1 and old['status'] == 'needs_revision'
    assert {item['group'] for item in old['blocks']} >= {'question', 'review', 'revisions'}
    controls = _block(old, 'Scoring checks')['rows']
    assert [control[2:5] for control in controls] == [
        ['1800', 1, 1.0], ['1800.00', 1, 0.0], ['2000', 0, None],
    ]
    assert _block(old, 'Independent trial')['rows'][0][2] == '1800.00'
    assert _block(old, 'Difficulty rationale')['text'] == 'Choose the conversion factor.'
    assert _block(old, 'Independent review')['rows'][0][2] == review['reason']
    newest = questions.detail(flow.root, state, 'depth@2')
    assert newest['status'] == 'draft'
    assert '-        "kind": "exact"' in _block(newest, 'Changes from previous revision')['text']
    assert _block(newest, 'Revision reason')['text'] == 'Permit equivalent decimals.'
    assert [line[0]['id'] for line in _block(newest, 'Revision history')['rows']] == ['depth@2', 'depth@1']
    assert not any(part['label']['en'] == 'Independent trial' for part in newest['blocks'])
    assert any(event['fields'].get('artifact_id') == 'depth@1' for event in page(flow.root)['events'])


def test_old_draft_and_same_content_resubmission_have_stable_ids(tmp_path):
    flow, ops, state = _flow(tmp_path)
    work = tmp_path / 'workspace'
    row = _question('Question A', {'kind': 'exact', 'answers': ['a'], 'case_sensitive': True})
    one = _submit(ops, state, work, row)
    draft = state['drafts']['depth']
    # Pre-upgrade runs have a current draft but no revision index.
    for key in ('revision', 'submitted_at', 'job', 'difficulty', 'reason'):
        draft.pop(key)
    assert questions.detail(flow.root, state, 'depth@1')['title'] == 'Question A'
    assert state.get('draft_history') is None
    _submit(ops, state, work, _question('Question B', row['turns'][0]['scoring']))
    repeated = _submit(ops, state, work, row)
    assert one['version'] == repeated['version']
    assert questions.detail(flow.root, state, 'depth@1')['title'] == 'Question A'
    assert questions.detail(flow.root, state, 'depth@2')['title'] == 'Question B'
    assert questions.detail(flow.root, state, 'depth@3')['title'] == 'Question A'
    assert questions.detail(flow.root, state, 'depth@4') is None
    assert questions.detail(flow.root, state, '../run/state.json') is None

    saved = flow.root / 'case-revisions' / 'depth' / '1.json'
    target = tmp_path / 'private.json'
    atomic(target, read_json(saved))
    saved.unlink()
    saved.symlink_to(target)
    assert questions.detail(flow.root, state, 'depth@1') is None
    assert questions.rows(flow.root, state)[0]['version'] == 3


def test_plan_records_coverage_separately_from_difficulty_and_training_results(tmp_path):
    flow, ops, state = _flow(tmp_path)
    workspace = tmp_path / 'workspace'
    assert _block(questions.plan(flow.root, state), 'Plan')['text']['en'] == 'Not recorded'
    assert ops.record_plan(state, 'builder', ['Conversion'], 'Convert one value.') == {'revision': 1}
    assert ops.record_plan(state, 'builder', ['Conversion'], 'Convert one value.') == {'revision': 1}
    ops.record_plan(state, 'builder', ['Conversion', 'Reading'], 'Resolve source units and uncertainty.',
                    'The example does not exercise missing units.')
    _submit(ops, state, workspace, _question('Convert the recorded value.', {
        'kind': 'exact', 'answers': ['yes'], 'case_sensitive': False}))
    state['work']['training'] = {'kind': 'train', 'status': 'completed', 'result': {
        'categories': {'Conversion': 0.75}}}
    state['dataset']['validation'].append({'id': 'published', 'category': 'Reading', 'case': {'goal': 'Read data.'}})
    current = questions.plan(flow.root, state)
    assert current['version'] == 2
    assert _block(current, 'Intended difficulty')['text'] == 'Resolve source units and uncertainty.'
    assert _block(current, 'Coverage and current question bank')['rows'] == [
        ['Conversion', True, 1, 0, 0, 0], ['Reading', True, 0, 0, 1, 1],
    ]
    assert _block(current, 'Training run results')['rows'][0][2] == 0.75
    assert questions.plan(flow.root, state, 1)['id'] == 'plan-1'
    assert questions.plan(flow.root, state, 3) is None
    assert questions.detail(flow.root, state, 'published')['status'] == 'published'
    assert 'version' not in questions.detail(flow.root, state, 'published')

    operations = Operations(flow, None)
    assert operations._record_decision(state, {'decision': 'Retain the original plan.', 'case_ids': ['depth']})
    last = state['events'][-1]
    assert last['kind'] == 'decision_recorded'
    assert 'basis' not in last
    assert any(event['fields'].get('artifact_id') == f"decision-{last['sequence']}"
               for event in page(flow.root)['events'])


def test_file_case_shows_inputs_and_citations_without_opening_host_paths(tmp_path):
    flow, ops, state = _flow(tmp_path)
    private = tmp_path / 'private.txt'
    private.write_text('must never appear', encoding='utf-8')
    state['sources'] = [{'id': 'survey', 'title': 'Survey', 'path': str(private), 'sha256': 'c' * 64}]
    row = {'id': 'depth', 'category': 'Reading', 'family': 'depth', 'sources': ['survey'],
           'source_locations': {'survey': [{'locator': 'line 6', 'quote': 'Datum: A'}]},
           'case': {'goal': 'Write the result.', 'inputs': [{'source': 'survey', 'path': 'input.csv'}],
                    'outputs': ['result.txt'], 'verifier': {'reference': {'datum': 'A', 'apiKey': 'test-secret'},
                                                          'code': 'def score(*args): return 0'}}}
    state['drafts'] = {'depth': {'row': row, 'version': 'a' * 64, 'state': 'draft', 'purpose': 'train',
                                 'source_versions': {'survey': 'c' * 64}}}
    detail = questions.detail(flow.root, state, 'depth')
    assert _block(detail, 'Input files')['rows'][0][0] == 'input.csv'
    assert _block(detail, 'Source citations')['rows'][0][4] == 'Datum: A'
    assert any(ref['id'] == 'survey' for ref in detail['links'])
    assert 'test-secret' not in str(detail)
    state['sources'][0]['sha256'] = 'd' * 64
    replaced = questions.detail(flow.root, state, 'depth')
    assert all(ref['id'] != 'survey' for ref in replaced['links'])
    assert 'Cited source version has changed' in str(replaced)
    assert 'must never appear' not in str(detail) and str(private) not in str(detail)
