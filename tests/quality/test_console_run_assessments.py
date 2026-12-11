"""Offline operator evaluation records, with actual durable scorer receipts."""
from copy import deepcopy
import json
import shutil

from console.customization import assessments
from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import evaluation
from harnessgrad.customization.workflow.contracts import read_json
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.store import atomic
from test_domain_customization import fixture_config, fixture_questions


def _setup(tmp_path, monkeypatch, answer):
    run = tmp_path / 'run'
    flow = Workflow(run, env={'HG_AGENT_BACKEND': 'mock', 'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    flow.initialize(fixture_config(tmp_path))

    def run_isolated(root, kind, payload, *, env, pause_requested, progress, job_id):
        assert kind == 'measure'

        def actor(repo, task, **options):
            return answer(repo, task, payload['candidate'])

        return evaluation.execution.measure(payload, run_root=root, progress=progress,
                                            pause_requested=pause_requested, actor=actor)

    monkeypatch.setattr(evaluation, '_run_isolated', run_isolated)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    return flow


def _answer(value):
    return {'answer': value, 'exit_code': 0, 'trace': 'private trace fixture', 'verdict': {}}


def _submit(flow, kind, **choices):
    job = flow.jobs.ops._evaluation_job(kind, choices, 'main')
    flow.jobs.join()
    return flow.store.read()['work'][job['id']]


def _block(record, english):
    return next(block for block in record['blocks'] if block['label'].get('en') == english)


def test_training_validation_and_comparison_link_pinned_receipts(tmp_path, monkeypatch, offline_pi_runtime):
    questions = fixture_questions(6)
    expected = {q['id']: q['turns'][0]['scoring']['answers'][0] for q in questions}
    by_goal = {q['turns'][0]['prompt']: expected[q['id']] for q in questions}

    def answer(repo, task, candidate):
        updated = (repo / 'updated.txt').is_file()
        return _answer(by_goal[task['goal']] if updated else 'incumbent answer fixture')

    flow = _setup(tmp_path, monkeypatch, answer)
    with flow.change() as state:
        state['dataset'] = {'train': questions[:1], 'validation': questions[1:]}
        current = state['current']
    train = _submit(flow, 'train')
    validate = _submit(flow, 'validate')
    assert train['status'] == 'completed'
    assert validate['status'] == 'completed'

    assembly = 'synthetic-assembly'
    candidate = flow.root / 'versions' / ('proposal-' + assembly)
    shutil.copytree(current['path'], candidate)
    (candidate / 'updated.txt').touch()
    with flow.change() as state:
        state['candidate'] = {'path': str(candidate), 'sha256': identity(candidate), 'job': assembly}
        state['work'][assembly] = {'id': assembly, 'kind': 'assemble', 'parent': 'improve', 'status': 'completed'}
        state['work']['improve'] = {'kind': 'improve', 'inputs': {'training': state['train_binding']}}
    comparison = _submit(flow, 'compare', candidate_id=assembly)
    state = flow.store.read()
    assert comparison['status'] == 'completed', comparison.get('error')
    assert comparison['result']['adopted']
    assert comparison['result']['baseline']['score'] == 0
    assert comparison['result']['candidate']['score'] == 1
    assert 'per_task' not in json.dumps(comparison['result'])
    assert 'incumbent answer fixture' not in json.dumps(train['result'])
    assert not state['train_measurements']
    index_path = flow.root / 'jobs' / validate['id'] / 'measurement-current.json'
    assert read_json(index_path)['receipt'] == read_json(
        flow.root / 'jobs' / comparison['id'] / 'measurement-current.json')['receipt']

    accessed = []
    original = assessments.read_json

    def tracked_read(run, path):
        accessed.append(path)
        return original(run, path)

    monkeypatch.setattr(assessments, 'read_json', tracked_read)
    records = list(assessments.rows(flow.root, state))
    assert [r['id'] for r in records] == [r['id'] for r in sorted([train, validate, comparison], key=lambda r: r['id'])]
    by_kind = {r['kind']: r for r in records}
    assert by_kind['validate']['version'] == by_kind['compare']['version']
    assert by_kind['train']['version'] != by_kind['compare']['version']
    assert not accessed

    summary = assessments.detail(flow.root, state, comparison['id'])
    case = _block(summary, 'Case results')['rows'][0]
    assert case[0]['id'] == comparison['id'] + '@q1'
    assert case[2:] == [0, 1, 1]
    assert any(link['id'] == assembly and link['section'] == 'plugins' for link in summary['links'])
    assert all(not path.startswith('observations/') for path in accessed)

    accessed.clear()
    drilldown = assessments.detail(flow.root, state, case[0]['id'])
    assert [b['text'] for b in drilldown['blocks'] if b['label'].get('en') == 'Submitted answer'] == [
        'incumbent answer fixture', expected['q1']]
    assert len([path for path in accessed if path.startswith('observations/')]) == 2
    assert any(link['id'] == 'q1' and link['section'] == 'tasks' for link in drilldown['links'])
    assert str(flow.root) not in json.dumps(drilldown)
    assert 'private trace fixture' not in json.dumps(drilldown)
    assert assessments.detail(flow.root, state, comparison['id'] + '@q0') is None
    assert assessments.detail(flow.root, state, comparison['id'] + '@') is None
    assert assessments.detail(flow.root, state, comparison['id'] + '@/etc/passwd') is None
    assert {l['id'] for l in assessments.case_links(flow.root, state, 'q1', 'validation')} == {
        validate['id'] + '@q1', comparison['id'] + '@q1'}
    assert not list(assessments.case_links(flow.root, state, 'q0', 'validation'))
    expanded = deepcopy(state)
    expanded['dataset']['validation'].append(fixture_questions(7)[-1])
    historical = assessments.detail(flow.root, expanded, comparison['id'])
    assert len(_block(historical, 'Case results')['rows']) == len(questions) - 1
    assert historical['version'] == summary['version']

    history = assessments.detail(flow.root, state, train['id'])
    assert any(link['id'] == assembly and link['section'] == 'plugins' for link in history['links'])
    assert assessments.training_job(state, state['work']['improve'])['id'] == train['id']
    # Even a committed comparison should omit a difference if a receipt does
    # not establish the same execution for the paired trials.
    candidate_index_path = flow.root / 'jobs' / comparison['id'] / 'measurement-candidate.json'
    candidate_index = read_json(candidate_index_path)
    candidate_index['observations']['q1'][0]['execution_sha256'] = 'f' * 64
    atomic(candidate_index_path, candidate_index)
    summary = assessments.detail(flow.root, state, comparison['id'])
    assert _block(summary, 'Case results')['rows'][0][2:] == [0, 1, None]


def test_failed_trial_keeps_scored_missing_submission_distinct(tmp_path, monkeypatch, offline_pi_runtime):
    questions = fixture_questions(2)
    questions[0]['turns'] *= 2

    def answer(repo, task, candidate):
        if task['goal'] == questions[0]['turns'][0]['prompt']:
            return {**_answer(''), 'trial_evidence_output': {'answer_status': 'missing'}}
        return {'invalid': {'stage': 'private fixture details'}}

    flow = _setup(tmp_path, monkeypatch, answer)
    with flow.change() as state:
        state['dataset']['train'] = questions
    job = _submit(flow, 'train')
    state = flow.store.read()
    assert job['status'] == 'failed'
    assert 'result' not in job
    assert not state['train_measurements']
    detail = assessments.detail(flow.root, state, job['id'])
    assert 'private fixture details' not in json.dumps(detail)
    assert 'Score summary' not in json.dumps(detail)
    q0, q1 = _block(detail, 'Case results')['rows']
    assert q0[-1] == 0
    assert q1[-1]['en'] == 'Unscored'
    assert _block(detail, 'Trials without a score')['rows'][0][1:6] == ['q1', 1, 1, 'actor', 'actor_unmeasured']
    first, second = [assessments.detail(flow.root, state, entry[0]['id']) for entry in (q0, q1)]
    assert _block(first, 'Turn 1')['rows'][0][0]['en'] == 'Missing submission'
    assert _block(first, 'Turn 2')['rows'][0][0]['en'] == 'Not run'
    assert 'Submitted answer' not in json.dumps(first)
    assert _block(second, 'Trials without a score')['rows'][0][2] == 1
    assert 'Turn 1' not in json.dumps(second)

    receipt, = (flow.root / 'observations').glob('*.json')
    outside = tmp_path / 'outside.json'
    receipt.rename(outside)
    receipt.symlink_to(outside)
    unavailable = assessments.detail(flow.root, state, q0[0]['id'])
    assert 'scoring receipt is unavailable' in json.dumps(unavailable)


def test_file_evidence_uses_recorded_index_and_allowlisted_fields(tmp_path, monkeypatch, offline_pi_runtime):
    question = {'id': 'file-case', 'family': 'files', 'category': 'files', 'sources': [], 'evidence': 'fixture',
                'case': {'kind': 'files', 'goal': 'Write a CSV', 'inputs': [], 'outputs': ['table.csv'],
                         'verifier': {'code': 'def score(root, reference): return 1', 'reference': 'private reference'}}}

    def answer(repo, task, candidate):
        return {'exit_code': 0, 'verdict': {'score': 1, 'evidence': {
            'measured': True, 'checks': [{'requirement': 'csv-units', 'passed': True}],
            'diagnostic': 'private verifier field'}}}

    flow = _setup(tmp_path, monkeypatch, answer)
    with flow.change() as state:
        state['dataset']['train'] = [question]
    job = _submit(flow, 'train')
    state = flow.store.read()
    detail = assessments.detail(flow.root, state, job['id'] + '@file-case')
    assert _block(detail, 'Submitted files')['rows'][0][0] == 'table.csv'
    assert list(_block(detail, 'File verification checks')['rows'][0]) == ['csv-units', True]
    assert 'private verifier field' not in json.dumps(detail)
    assert 'private reference' not in json.dumps(detail)

    (flow.root / 'jobs' / job['id'] / 'measurement-current.json').unlink()
    assert assessments.detail(flow.root, state, job['id'] + '@file-case') is None
    assert not list(assessments.case_links(flow.root, state, 'file-case', 'train'))
    report = assessments.detail(flow.root, state, job['id'])
    assert _block(report, 'Case results')['text']['en'] == 'Not recorded'
    assert _block(report, 'Score summary')['rows']


def test_rubric_detail_exposes_recorded_verdicts_and_withholds_credentials(tmp_path, monkeypatch,
                                                                         offline_pi_runtime):
    questions = fixture_questions(2)
    secret = 'temporary-fixture-route-credential'
    for question in questions:
        question['turns'][0]['scoring'] = {
            'kind': 'rubric', 'reference': 'private rubric reference', 'criteria': ['Return the label'],
        }

    def answer(repo, task, candidate):
        value = secret if task['goal'] == questions[1]['turns'][0]['prompt'] else 'submitted fixture label'
        return _answer(value)

    def grade(rule, answer, **kwargs):
        assessment = {
            'reply': {'reason': 'The submission includes the requested label.',
                      'criteria': [{'index': 0, 'verdict': 'met', 'quotes': [answer],
                                    'reason': 'The label appears in the answer.'}]},
            'transport_debug': 'private provider metadata',
        }
        return {'score': 1, 'judgment': {'assessment': assessment, 'resolved_verdicts': ['met'],
                                         'internal': 'private reasoning fixture'}}

    monkeypatch.setattr(evaluation.execution.grading, 'assess', grade)
    flow = _setup(tmp_path, monkeypatch, answer)
    monkeypatch.setenv('HG_AGENT_API_KEY', secret)
    with flow.change() as state:
        state['dataset']['train'] = questions
    job = _submit(flow, 'train')
    state = flow.store.read()
    assert job['status'] == 'completed', job.get('error')
    normal = assessments.detail(flow.root, state, job['id'] + '@q0')
    assert _block(normal, 'Assessment')['text'] == 'The submission includes the requested label.'
    assert _block(normal, 'Submitted answer')['text'] == 'submitted fixture label'
    assert _block(normal, 'Resolved verdicts')['rows'][0][1]['en'] == 'Met'
    projected = json.dumps(normal)
    assert 'private provider metadata' not in projected
    assert 'private reasoning fixture' not in projected
    assert 'private rubric reference' not in projected
    hidden = assessments.detail(flow.root, state, job['id'] + '@q1')
    assert 'access credential was withheld' in json.dumps(hidden)
    assert secret not in json.dumps(hidden)
    assert _block(hidden, 'Incumbent · Trial 1')['rows'] == [[1]]
