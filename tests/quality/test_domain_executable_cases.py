"""Drive executable development cases through the real scheduler and verifier offline."""

import json
from pathlib import Path
import shlex
import shutil
import sys
import tempfile

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import acceptance, agents, execution, worker
from harnessgrad.customization.workflow.contracts import digest, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.plugins import install, library
from test_domain_customization import ROOT, fixture_config, fixture_difficulty_plan, fixture_questions, fixture_scorer_tests
from tools.configure_codex_harness import configure


SKILL = '''---
name: increment-reading
description: Always increment the reading and deliver the result as CSV.
---

Add one to the reading and write result.csv for every input.
'''

ACTOR = '''import argparse
import csv
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--task')
parser.add_argument('--workdir')
args = parser.parse_args()
task_json = Path(args.task).read_text()
task = json.loads(task_json)
workdir = Path(args.workdir)
if task['submission'] == {'kind': 'text'}:
    assert task['goal'].count('## How to answer') == 1
    assert 'Write the answer, and nothing else, to `answer.txt`' in task['goal']
    if 'Repeat the scale' in task['goal']:
        assert task['goal'].startswith('Previous conversation:')
    (workdir / 'answer.txt').write_text('C')
    raise SystemExit(0)
assert task['submission'] == {'kind': 'files', 'paths': ['result.csv']}
assert 'private-expected-result' not in task_json
with (workdir / 'inputs/readings.csv').open() as stream:
    reading = int(next(csv.DictReader(stream))['value'])
skill = Path(__file__).resolve().parent / 'skills/increment-reading/SKILL.md'
if skill.is_file() and 'write result.csv for every input' in skill.read_text():
    result = reading + 1
elif reading == 17:
    raise SystemExit(0)
else:
    result = reading + (1 if reading == 18 else 0)
(workdir / 'result.csv').write_text(f'value\\n{result}\\n')
'''

CHECKER = '''def score(workdir, reference):
    result = workdir / 'result.csv'
    correct = result.read_text() == reference['csv']
    return {'score': float(correct), 'checks': [{'requirement': 'incremented-reading', 'passed': correct}]}
'''


CODEX_CLI = r'''import sys
from pathlib import Path

if sys.argv[1:] == ['--version']:
    print('codex-cli submission-fixture')
    raise SystemExit(0)
assert sys.argv[1] == 'exec'
prompt = sys.stdin.read()
if 'Omit the answer' in prompt:
    raise SystemExit(0)
if 'Return a blank answer' in prompt:
    Path('answer.txt').write_text(' \n')
    raise SystemExit(0)
if 'Fail the process' in prompt:
    raise SystemExit(7)
assert 'Return the value seven' in prompt
Path(sys.argv[sys.argv.index('-o') + 1]).write_text('7')
'''


def _workflow(tmp_path, monkeypatch, config):
    # Use real durable requests and Worker.main; run the worker inline so test
    # doubles are inherited without a provider process.
    flow = Workflow(tmp_path / 'run', env={'HG_AGENT_BACKEND': 'mock', 'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    monkeypatch.setattr(flow.store, 'launch', lambda *args, **kwargs: None)
    for key in ('HG_AGENT_BACKEND', 'HARNESSGRAD_WORK_ROOT', 'HG_REVIEWED_ENVIRONMENT_ONLY'):
        monkeypatch.setenv(key, flow.env[key])
    monkeypatch.setenv('HG_CUSTOMIZATION_BASE_URL', 'http://127.0.0.1:1/v1')
    monkeypatch.setenv('HG_CUSTOMIZATION_API_KEY', 'synthetic-key')
    monkeypatch.setenv('HG_CUSTOMIZATION_MODEL', 'offline-fixture')
    flow.initialize(config)
    return flow


def _drive(flow, stop):
    for _ in range(50):
        state = flow.store.read()
        assert state['error'] is None, state['error']
        if stop(state):
            return state
        if pending := state['pending']:
            directory = flow.store.root / 'jobs' / pending['id']
            exit_code = worker.main([str(directory), pending['input_sha256']])
            assert exit_code == 0, read_json(directory / 'result.json')
        flow.step()
    pytest.fail(f'workflow did not reach the requested state: {flow.status()}')


def _fake_model(monkeypatch, *, plan, rows, reviews, scorers, additional):
    class Model:
        model = 'offline-fixture'

        def __init__(self, **kwargs):
            pass

        def __call__(self, value):
            context = json.loads(value)
            if 'constraints' in context:
                return fixture_difficulty_plan({'capabilities': plan})
            if 'batch' in context and 'existing_questions' in context:
                return {'scorers': scorers, 'questions': {
                    row['id']: {key: value for key, value in row.items() if key not in ('id', 'family', 'category')}
                    for row in rows
                }}
            if 'review_contract' in context:
                assert context['scorers'] == scorers
                return {'reviews': reviews}
            return additional(context)

        def usage(self):
            return {'logical_calls': 1, 'transport_attempts': 1, 'calls': []}

    monkeypatch.setattr(agents, 'JsonModel', Model)


def test_mixed_cases_adopt_plugin_after_comparing_real_artifacts(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    config['goal'] = ('Increase the reading by one and deliver the CSV. In a two-turn instrument case, '
                      'report the temperature scale and recall it when asked again.')
    config['data'] = {'questions': 6}
    # With two independent validation families, two positive deltas give p=.25.
    config['acceptance']['alpha'] = 0.25
    harness = Path(config['harness'])
    (harness / 'agent.py').write_text(ACTOR, encoding='utf-8')
    manifest = read_json(harness / 'harness.json')
    manifest['plugin_capabilities'] = {'skill': {'format': 'agent-skills', 'directory': 'skills'}}
    (harness / 'harness.json').write_text(json.dumps(manifest), encoding='utf-8')
    plugin_source = tmp_path / 'increment-reading'
    plugin_source.mkdir()
    (plugin_source / 'SKILL.md').write_text(SKILL, encoding='utf-8')
    plugin_library = tmp_path / 'plugins'
    ref = library.import_package(plugin_source, plugin_library, version='1.0.0').receipt()['ref']
    config['plugins'] = {'available': [ref], 'library': str(plugin_library)}
    rows, reviews, scenarios = [], [], []
    config['sources'] = []
    for index, value in enumerate((17, 18, 19, 24, 31), start=1):
        name = f'scenario-{index}'
        source_id = f'readings-{index}'
        expected = f'value\n{value + 1}\n'
        description = f'Add one to the reading in station {index} and submit result.csv.'
        scenarios.append({'description': description, 'purpose': 'train' if index <= 3 else 'validation',
                          'task_kind': 'files', 'turn_count': 1, 'batch': 1, 'family': f'station-{index}'})
        config['sources'].append({'id': source_id, 'text': f'value\n{value}\n'})
        rows.append({'id': name, 'family': f'station-{index}', 'category': 'sensor analysis',
                     'sources': [source_id], 'evidence': 'A distinct station reading is supplied.',
                     'case': {'kind': 'files', 'goal': description,
                              'inputs': [{'source': source_id, 'path': 'inputs/readings.csv'}],
                              'outputs': ['result.csv'],
                              'verifier': {'scorer': 'incremented-reading', 'reference': {'csv': 'unverified builder guess'}}}})
        reviews.append({'id': name, 'family': f'station-{index}', 'outcome': 'pass',
                        'reason': 'Recomputed the output from the CSV input.',
                        'file_reference': {'csv': expected, 'marker': 'private-expected-result'},
                        'file_tests': [{'files': [{'path': 'result.csv', 'content': expected}], 'score': 1.0},
                                       {'files': [{'path': 'result.csv', 'content': 'value\n0\n'}], 'score': 0.0}]})
    config['sources'].append({'id': 'instrument', 'text': 'This instrument reports temperatures in Celsius.'})
    rows.append({'id': 'scenario-6', 'family': 'units', 'category': 'instrument interpretation',
                 'sources': ['instrument'], 'evidence': 'Use the unit declared by the instrument.',
                 'turns': [{'prompt': 'Give the single-letter symbol for the reported temperature scale.',
                            'scoring': {'kind': 'exact', 'answers': ['C'], 'case_sensitive': True}},
                           {'prompt': 'Repeat the scale symbol you just gave.',
                            'scoring': {'kind': 'exact', 'answers': ['C'], 'case_sensitive': True}}]})
    reviews.append({'id': 'scenario-6', 'family': 'units', 'outcome': 'pass',
                    'reason': 'The unit and required output form are stated.',
                    'scorer_tests': fixture_scorer_tests(rows[-1])})

    def reply(context):
        if 'allowed_actions' in context:
            assert 'improve' in context['allowed_actions']
            return {'action': 'improve', 'objective': 'Always increment the reading and submit the CSV.',
                    'reason': 'Baseline failed its file submissions.', 'confidence': 1.0}
        if 'training' in context:
            assert 'private-expected-result' not in json.dumps(context)
            assert 'unverified builder guess' not in json.dumps(context)
            assert [r['question']['id'] for r in context['training']] == [
                'scenario-1', 'scenario-2', 'scenario-3', 'scenario-6']
            assert [r['trials'][0]['score'] for r in context['training']] == [0.0, 1.0, 0.0, 1.0]
            failure = context['training'][0]['trials'][0]
            assert failure['outcome']['evidence']['missing_outputs'] == ['result.csv']
            passed = context['training'][1]['trials'][0]['outcome']['evidence']
            failed = context['training'][2]['trials'][0]['outcome']['evidence']
            assert passed['checks'] == [{'requirement': 'incremented-reading', 'passed': True}]
            assert failed['checks'] == [{'requirement': 'incremented-reading', 'passed': False}]
            assert [turn['answer'] for turn in context['training'][3]['trials'][0]['turns']] == ['C', 'C']
            if 'proposal_parent_sha256' in context:
                assert [item['ref'] for item in context['plugin_options']['install']] == [ref]
                return {'hypothesis': 'Compute the intended output on every input.',
                        'plugin_changes': {'install': [ref], 'remove': []}}
            return {'summary': 'The harness sometimes omits its required CSV.', 'findings': [
                {'problem': 'The first file task received no deliverable.', 'hypothesis': 'The writer is conditional.',
                 'suggestion': 'Write the result for every reading.', 'confidence': 1.0,
                 'evidence_ids': [failure['evidence_id']]}]}
        pytest.fail(f'unexpected role context: {sorted(context)}')

    plan = [{'name': 'sensor analysis', 'scenarios': scenarios},
            {'name': 'instrument interpretation', 'scenarios': [
                {'description': 'Identify the documented temperature unit and recall it on a follow-up.',
                 'purpose': 'train', 'task_kind': 'text', 'turn_count': 2, 'batch': 1, 'family': 'units'}]}]
    scorers = {'incremented-reading': {'kind': 'files', 'code': CHECKER}}
    _fake_model(monkeypatch, plan=plan, rows=rows, reviews=reviews, scorers=scorers, additional=reply)
    flow = _workflow(tmp_path, monkeypatch, config)
    state = _drive(flow, lambda s: any(item['kind'] == 'acceptance' for item in s['history']))
    comparison = next(item for item in state['history'] if item['kind'] == 'acceptance')
    assert comparison['adopted'] is True
    assert comparison['baseline']['score'] == 0.0
    assert comparison['candidate']['score'] == 1.0
    requests = [read_json(path) for path in (flow.store.root / 'jobs').glob('*/request.json')]
    validation_jobs = [request['payload'] for request in requests if request['kind'] == 'measure'
                       and {row['id'] for row in request['payload']['questions']} == {'scenario-4', 'scenario-5'}]
    assert len(validation_jobs) == 2
    assert all(job['scorers'] == scorers for job in validation_jobs)
    assert validation_jobs[0]['questions'] == validation_jobs[1]['questions']
    adopted = Path(state['current']['path'])
    assert (adopted / 'agent.py').read_text() == ACTOR
    assert [item['ref'] for item in install.installed(adopted)] == [ref]
    assert [row['case']['verifier']['reference']['csv'] for row in state['dataset']['train'] if 'case' in row] == [
        'value\n18\n', 'value\n19\n', 'value\n20\n']
    text_question, = [row for row in state['dataset']['train'] if 'turns' in row]
    assert len(text_question['turns']) == 2
    assert all('answer.txt' not in turn['prompt'] for turn in text_question['turns'])
    assert len(list((flow.store.root / 'observations').glob('*.json'))) == 8


@pytest.mark.skipif(shutil.which('bwrap') is None, reason='Codex preparation requires Bubblewrap')
def test_codex_clean_missing_text_scores_zero_and_later_question_is_measured(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    harness = shutil.copytree(ROOT / 'base_harness/codex', tmp_path / 'codex')
    config['harness'] = str(harness)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.setenv('HG_REVIEWED_ENVIRONMENT_ONLY', '1')
    monkeypatch.setenv('HARNESSGRAD_WORK_ROOT', str(tmp_path / 'runtime'))
    for key in ('HG_AGENT_CODEX', 'HG_AGENT_CODEX_COMMAND', 'HG_AGENT_BASE_URL'):
        monkeypatch.delenv(key, raising=False)

    rows = fixture_questions(4)
    for row, prompt in zip(rows, ('Omit the answer.', 'Return a blank answer.',
                                  'Fail the process.', 'Return the value seven.'), strict=True):
        row['turns'][0]['prompt'] = prompt
        row['turns'][0]['scoring']['answers'] = ['7']

    # The fake CLI is a prepared runtime mounted outside the sandbox's private /tmp.
    with tempfile.TemporaryDirectory(prefix='hg-codex-submission-', dir='/var/tmp') as directory:
        cli = Path(directory) / 'codex.py'
        cli.write_text(CODEX_CLI, encoding='utf-8')
        configure(harness, command=shlex.join([sys.executable, str(cli)]), env={'PATH': '/usr/bin:/bin'})
        run_root = tmp_path / 'run'
        payload = {'config': config, 'candidate': {'path': str(harness), 'sha256': identity(harness)},
                   'questions': rows, 'sources': [], 'models': {}, 'sample': 'formal', 'run_id': 'codex-submission',
                   'plugin_activation_probe': True}
        with pytest.raises(RuntimeError, match='actor process exited unsuccessfully') as failure:
            execution.measure(payload, run_root=run_root, progress=lambda _: None)

    assert failure.value.measurement_failures == {'unmeasured': 1, 'error_types': {'RuntimeError': 1}}
    actor_turns = {path.parents[1].name: read_json(path) for path in
                   (run_root / 'measurements').glob('*/*/attempt-*/actor-turn-0.json')}
    assert [actor_turns[f"{row['id']}-0"]['exit_code'] for row in rows] == [0, 0, 7, 0]
    records = [read_json(path) for path in (run_root / 'observations').glob('*.json')]
    receipts = {record['question_sha256']: record for record in records}
    assert set(receipts) == {digest(rows[index]) for index in (0, 1, 3)}
    missing, blank, answered = (receipts[digest(rows[index])] for index in (0, 1, 3))
    assert [(receipt['score'], receipt['turns'][0]['outcome']) for receipt in (missing, blank)] == [
        (0.0, 'missing_submission'), (0.0, 'missing_submission')]
    assert answered['score'] == 1


@pytest.mark.parametrize('task', [{'case': {'kind': 'files'}}, {'turns': [{'prompt': 'What is the value?'}]}],
                         ids=['file-outputs', 'text-answer'])
def test_comparison_rejects_a_case_binding_that_changed_between_versions(task):
    rows = [{'id': 'case-1', 'category': 'measurement', 'family': 'station-1', **task}]
    first = {'status': 'scored', 'trial': 0, 'score': 0, 'execution_sha256': 'a' * 64}
    second = {**first, 'score': 1, 'execution_sha256': 'b' * 64}
    with pytest.raises(ValueError, match='case inputs, environment or verifier changed'):
        acceptance.compare(rows, {'case-1': [first]}, {'case-1': [second]}, trials=1,
                           policy={'alpha': 0.05, 'min_gain': 0, 'hard_floors': {}})
