"""Executable development cases reuse the trial journal across retries."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from harnessgrad.core.source_tree import identity
from eval.observe import progress as actor_progress
from harnessgrad.customization.workflow import case_files, execution, grading, runtime_contract, timeline
from harnessgrad.customization.workflow.contracts import WorkflowPaused, digest, read_json
from test_domain_customization import fixture_config, fixture_questions, fixture_scorer_tests


def _payload(tmp_path, rows, *, sources=()):
    config = fixture_config(tmp_path)
    return {'config': config, 'candidate': {'path': config['harness'],
            'sha256': identity(Path(config['harness']))},
            'questions': rows, 'sources': list(sources), 'models': {}, 'sample': 'formal', 'run_id': 'case-measure'}


def _file_case(index):
    return {'id': f'case-{index}', 'family': f'family-{index}', 'category': 'files',
            'sources': [f'input-{index}'], 'evidence': 'case fixture', 'case': {
                'kind': 'files', 'goal': 'Copy the value into a CSV.',
                'inputs': [{'source': f'input-{index}', 'path': 'input.csv'}], 'outputs': ['output.csv'],
                'verifier': {'code': 'def score(workdir, reference): return 1', 'reference': {'n': 4}},
            }}


def _measure(payload, root, actor):
    return execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)


def _timeline(root, event):
    return [record for line in (root / timeline.FILENAME).read_text().splitlines()
            if (record := json.loads(line))['event'] == event]


@pytest.mark.parametrize('delivery', [
    {'answer': '', 'trial_evidence_output': {'answer_status': 'missing'}},
    {'answer': ' \n\t', 'trial_evidence_output': {'answer_status': 'captured'}},
    {'answer': '', 'verdict': {'submission': {'answer_file': 'empty'}}},
])
def test_clean_missing_answer_fails_that_trial_and_continues(tmp_path, monkeypatch, delivery):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(2)
    rows[0]['turns'] *= 2
    payload = _payload(tmp_path, rows)
    root = tmp_path / 'run'
    root.mkdir()
    calls = []

    def actor(repo, task, **options):
        with actor_progress.phases_for(actor_progress.task_of())('agent'):
            calls.append(task)
            if len(calls) == 1:
                return {'exit_code': 0, 'verdict': {}, **delivery}
            return {'answer': rows[1]['turns'][0]['scoring']['answers'][0], 'exit_code': 0, 'verdict': {}}

    with timeline.bind(root / 'jobs' / 'measurement-mock'):
        result = _measure(payload, root, actor)['measurements']
    assert len(calls) == 2
    assert result[rows[0]['id']][0]['score'] == 0
    assert [item['outcome'] for item in result[rows[0]['id']][0]['turns']] == ['missing_submission', 'not_run']
    assert result[rows[1]['id']][0]['score'] == 1
    terminals = [event for event in _timeline(root, 'trial_turn') if event['status'] != 'started']
    assert [(event['status'], event['fields']['turn'], event['fields'].get('code'), event['fields'].get('score'))
            for event in terminals] == [('completed', 1, 'missing_submission', 0),
                                        ('skipped', 2, 'prior_turn_missing_submission', None),
                                        ('completed', 1, None, 1)]
    phases = _timeline(root, 'actor_phase')
    assert [event['status'] for event in phases] == ['started', 'completed'] * 2
    assert all(event['job'] == 'measurement-mock' and event['fields']['operation'] == 'agent' for event in phases)


def test_later_missing_answer_preserves_points_from_completed_turns(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(1)
    rows[0]['turns'] *= 3
    payload = _payload(tmp_path, rows)
    answer = rows[0]['turns'][0]['scoring']['answers'][0]
    submissions = iter([{'answer': answer, 'verdict': {}},
                        {'answer': '', 'trial_evidence_output': {'answer_status': 'missing'}, 'verdict': {}}])

    def actor(repo, task, **options):
        return {'exit_code': 0, **next(submissions)}

    trial, = _measure(payload, tmp_path / 'run', actor)['measurements'][rows[0]['id']]
    assert trial['status'] == 'scored'
    assert trial['score'] == pytest.approx(1 / 3)
    assert [turn['score'] for turn in trial['turns']] == [1, 0, 0]
    assert [turn['outcome'] for turn in trial['turns'][1:]] == ['missing_submission', 'not_run']


@pytest.mark.parametrize(('fault', 'message'), [
    ({'exit_code': 1}, 'actor process exited unsuccessfully'),
    ({'exit_code': 124}, 'terminated before normal completion'),
    ({'trial_evidence_output': {'answer_status': 'unreadable'}}, 'did not produce a readable answer'),
    ({'invalid': {'stage': 'model route'}}, 'actor execution did not produce a valid measurement'),
])
def test_failed_text_execution_cannot_count_as_missing_submission(fault, message):
    raw = {'answer': '', 'exit_code': 0, 'verdict': {'submission': {'answer_file': 'empty'}}, **fault}
    with pytest.raises(RuntimeError, match=message):
        execution._verify_delivery(raw, ['answer.txt'], text_answer=True)


def test_native_file_trials_continue_and_bind_only_their_inputs(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = [_file_case(0), _file_case(1)]
    sources = [{'id': f'input-{index}', 'text': str(index), 'sha256': digest(str(index))} for index in range(2)]
    payload = _payload(tmp_path, rows, sources=sources)
    root = tmp_path / 'run'
    root.mkdir()
    calls = []

    def actor(repo, task, **options):
        calls.append(task['task_id'])
        assert task['submission'] == {'kind': 'files', 'paths': ['output.csv']}
        assert 'reference' not in task
        assert options['setup']['files'][0]['path'] == 'input.csv'
        assert options['verifier']['kind'] == 'command'
        assert options['env']['network'] == 'none'
        if len(calls) == 1:
            return {'invalid': {'stage': 'fixture mount'}}
        if task['task_id'] == 'case-0':
            trace = '\n'.join(map(json.dumps, [
                {'codex_event': {'type': 'turn.failed', 'error': {'message': 'unexpected status 503 fixture'}}},
                {'codex_event': {'type': 'turn.completed'}},
                {'error': 'Missing or unsafe submission files: output.csv', 'exit_code': 0},
            ]))
            return {'exit_code': 1, 'trace': trace, 'verdict': {'score': 0, 'evidence': {
                'measured': True, 'missing_outputs': ['output.csv']}}}
        return {'exit_code': 0, 'verdict': {'score': 1, 'evidence': {
            'measured': True, 'checks': [{'requirement': 'csv-value', 'passed': True}]}}}

    with (timeline.bind(root / 'jobs' / 'first'),
          pytest.raises(RuntimeError, match='fixture mount') as failure):
        _measure(payload, root, actor)
    assert failure.value.measurement_failures == {'unmeasured': 1, 'error_types': {'RuntimeError': 1}}
    assert failure.value.measurement_issues == [{'task_id': 'case-0', 'trial': 1, 'turn': 1,
        'phase': 'actor', 'code': 'actor_unmeasured', 'error_type': 'RuntimeError'}]
    assert failure.value.measurement_partial['completed'] == 1
    assert failure.value.measurement_partial['total'] == 2
    saved, = (root / 'observations').glob('*.json')
    unaffected = read_json(saved)
    assert calls == ['case-0', 'case-1']
    with timeline.bind(root / 'jobs' / 'retry'):
        measurements = _measure(payload, root, actor)['measurements']
    terminals = [event for event in _timeline(root, 'trial') if event['status'] != 'started']
    assert [(event['job'], event['fields']['task_id'], event['status'], event['fields']['code'])
            for event in terminals] == [('first', 'case-0', 'failed', 'unmeasured'),
                                        ('first', 'case-1', 'completed', 'scored'),
                                        ('retry', 'case-0', 'completed', 'scored'),
                                        ('retry', 'case-1', 'reused', 'scored')]
    assert 'fixture mount' not in (root / timeline.FILENAME).read_text()
    missing = measurements['case-0'][0]
    assert missing['score'] == 0 and missing['outcome']['evidence']['reason'] == 'missing_outputs'
    assert missing['outcome']['evidence']['missing_outputs'] == ['output.csv']
    assert measurements['case-1'] == [unaffected]
    assert unaffected['outcome']['evidence']['checks'] == [{'requirement': 'csv-value', 'passed': True}]
    assert calls == ['case-0', 'case-1', 'case-0']
    assert _measure(payload, root, actor)['measurements'] == measurements
    changed_payload = deepcopy(payload)
    changed_payload['sources'][0].update(text='replacement', sha256=digest('replacement'))
    changed = _measure(changed_payload, root, actor)['measurements']
    assert changed['case-0'][0]['execution_sha256'] != missing['execution_sha256']
    assert changed['case-1'] == [unaffected]
    assert calls == ['case-0', 'case-1', 'case-0', 'case-0']


@pytest.mark.parametrize('exit_code', [0, 1])
def test_native_responses_failure_cannot_create_a_reusable_file_score(tmp_path, monkeypatch, exit_code):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = [_file_case(0), _file_case(1)]
    sources = [{'id': f'input-{index}', 'text': str(index)} for index in range(2)]
    payload = _payload(tmp_path, rows, sources=sources)
    root = tmp_path / 'run'
    root.mkdir()
    calls = []

    def actor(repo, task, **kwargs):
        calls.append(task['task_id'])
        if len(calls) == 1:
            trace = json.dumps({'codex_event': {'type': 'turn.failed',
                                'error': {'message': 'unexpected status 503 private incident message'}}})
            return {'exit_code': exit_code, 'trace': trace, 'verdict': {'score': 0, 'evidence': {
                'measured': True, 'missing_outputs': ['output.csv']}}}
        return {'exit_code': 0, 'verdict': {'score': 1, 'evidence': {'measured': True}}}

    with (timeline.bind(root / 'jobs' / 'first'),
          pytest.raises(RuntimeError, match='HTTP 503') as failed):
        _measure(payload, root, actor)
    assert failed.value.measurement_issues == [{
        'task_id': 'case-0', 'trial': 1, 'phase': 'actor', 'code': 'actor_model_http_error',
        'error_type': 'RuntimeError', 'turn': 1, 'http_status': 503}]
    unmeasured, = (root / 'measurements').glob('*/case-0-0/unmeasured.json')
    assert read_json(unmeasured)['http_status'] == 503
    saved, = (root / 'observations').glob('*.json')
    assert 'private incident message' not in (root / timeline.FILENAME).read_text()
    measurements = _measure(payload, root, actor)['measurements']
    assert measurements['case-0'][0]['score'] == 1
    assert measurements['case-1'] == [read_json(saved)]
    assert calls == ['case-0', 'case-1', 'case-0']


def test_failed_actor_exit_needs_explicit_delivery_outcome_to_score_zero():
    raw = {'exit_code': 1, 'verdict': {'score': 0, 'evidence': {
        'measured': True, 'missing_outputs': ['output.csv']}}}
    with pytest.raises(RuntimeError, match='actor process exited unsuccessfully'):
        execution._verify_delivery(raw, ['output.csv'], text_answer=False)
    raw['trace'] = json.dumps({'error': 'codex timed out', 'timeout_s': 60})
    assert execution._actor_outcome(raw)['status'] == 'timeout'
    with pytest.raises(TimeoutError, match='exceeded its deadline'):
        execution._verify_delivery(raw, ['output.csv'], text_answer=False)


def test_file_control_must_exercise_the_declared_scorer_with_wrong_content(tmp_path):
    row = _file_case(0)
    sources = {'input-0': {'id': 'input-0', 'text': '4'}}
    positive = {'files': [{'path': 'output.csv', 'content': '4'}], 'score': 1}
    missing = {'files': [], 'score': 0}
    wrong = {'files': [{'path': 'output.csv', 'content': '17'}], 'score': 0}
    with pytest.raises(grading.CalibrationControlIssue, match='all output files present') as rejected:
        case_files.check_controls(row, [positive, missing], root=tmp_path, sources=sources, timeout=10)
    assert rejected.value.code == 'control_invalid'
    with pytest.raises(grading.CalibrationControlIssue, match='failed its independently reviewed controls'):
        case_files.check_controls(row, [positive, missing, wrong], root=tmp_path, sources=sources, timeout=10)


def test_mixed_batch_recovers_scored_file_steps_before_trial_receipts(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    question, = fixture_questions(1)
    answer, = question['turns'][0]['scoring']['answers']
    file_case = _file_case(0)
    rows = [question, file_case]
    payload = _payload(tmp_path, rows, sources=[{'id': 'input-0', 'text': '4'}])
    root = tmp_path / 'run'
    submissions = []

    def actor(repo, task, **options):
        submission = task['submission']
        submissions.append(submission)
        if submission == {'kind': 'text'}:
            return {'answer': answer, 'exit_code': 0, 'trial_evidence_output': {'answer_status': 'captured'},
                    'verdict': {}}
        return {'exit_code': 0, 'verdict': {'score': 1, 'evidence': {'measured': True}}}

    atomic = execution.atomic

    def fail_trial_write(path, record):
        if Path(path).parent.name == 'observations':
            raise OSError('interrupted while publishing the trial receipt')
        atomic(path, record)

    with monkeypatch.context() as interrupted:
        interrupted.setattr(execution, 'atomic', fail_trial_write)
        with pytest.raises(OSError, match='publishing the trial receipt') as failure:
            _measure(payload, root, actor)

    assert failure.value.measurement_failures['unmeasured'] == 2
    assert not list((root / 'observations').glob('*.json'))
    checkpoints = [read_json(path) for path in (root / 'checkpoints').glob('*/0/turn.json')]
    assert len(checkpoints) == 2
    assert all(checkpoint['scored']['score'] == 1 for checkpoint in checkpoints)
    assert submissions == [{'kind': 'text'}, {'kind': 'files', 'paths': ['output.csv']}]

    measured = _measure(payload, root, actor)['measurements']
    assert len(submissions) == 2
    for row in rows:
        trial, = measured[row['id']]
        assert trial['status'] == 'scored' and trial['score'] == 1


def test_pause_keeps_completed_actor_checkpoint_before_starting_new_work(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    first, second = fixture_questions(2)
    answers = {row['id']: row['turns'][0]['scoring']['answers'][0] for row in (first, second)}
    payload = _payload(tmp_path, [first, second])
    root = tmp_path / 'run'
    calls = []
    paused = False

    def actor(repo, task, **options):
        nonlocal paused
        # Runtime contracts create a task_id for public dialogue. Retain the
        # dispatch order, without depending on that synthetic identifier.
        calls.append(task['goal'])
        paused = len(calls) == 1
        return {'answer': answers[first['id'] if len(calls) == 1 else second['id']], 'exit_code': 0}

    with pytest.raises(WorkflowPaused) as stopped:
        execution.measure(payload, run_root=root, actor=actor, progress=lambda _: None,
                          pause_requested=lambda: paused)
    assert len(calls) == 1 and stopped.value.measurement_partial['completed'] == 0
    assert not list((root / 'observations').glob('*.json'))
    checkpoint, = (root / 'checkpoints').glob('*/0/turn.json')
    assert 'actor' in read_json(checkpoint) and 'scored' not in read_json(checkpoint)

    paused = False
    results = execution.measure(payload, run_root=root, actor=actor, progress=lambda _: None,
                                pause_requested=lambda: paused)['measurements']
    assert len(calls) == 2
    assert [results[row['id']][0]['score'] for row in (first, second)] == [1, 1]


def test_scorer_control_pause_reuses_only_a_matching_checkpoint(tmp_path, monkeypatch):
    row, = fixture_questions(1)
    controls = {row['id']: fixture_scorer_tests(row)}
    original = execution.score_answer
    calls = []
    paused = False

    def score(rule, answer, **options):
        nonlocal paused
        calls.append(answer)
        paused = len(calls) == 1
        return original(rule, answer, **options)

    monkeypatch.setattr(execution, 'score_answer', score)
    options = {'execution': {}, 'scratch': tmp_path, 'scorer_checks': controls,
               'implementation': 'evaluation-fixture-v1', 'pause_requested': lambda: paused}
    with pytest.raises(WorkflowPaused):
        execution.check_scorers([row], **options)
    assert len(calls) == len(list((tmp_path / 'controls').glob('*.json'))) == 1

    paused = False
    assert execution.check_scorers([row], **options)[0]['cases'] == 2
    assert len(calls) == len(list((tmp_path / 'controls').glob('*.json'))) == 2
    assert execution.check_scorers([row], **{**options, 'implementation': 'fixture-v2'})[0]['cases'] == 2
    assert len(calls) == 4


def test_common_plugin_activation_failure_skips_formal_trials(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    payload = _payload(tmp_path, fixture_questions(2))
    candidate = Path(payload['candidate']['path'])
    path = candidate / 'harness.json'
    path.write_text(json.dumps({**read_json(path), 'plugin_activation_probe': True}))
    payload['candidate']['sha256'] = identity(candidate)
    payload['plugin_activation_probe'] = True
    calls = []

    def actor(repo, task, **options):
        calls.append(task)
        assert options['setup']['files'] == [] and options['sandbox'] is True
        assert options['_plugin_activation_probe'] is True and 'plugin_activation_probe' not in task
        return {'exit_code': 1, 'trace': json.dumps({'codex_plugin_activation': {
            'status': 'failed', 'code': 'plugin_preparation_failed'}})}

    with pytest.raises(execution.CandidateActivationError) as failure:
        _measure(payload, tmp_path / 'run', actor)
    assert [task['task_id'] for task in calls] == ['plugin-activation-probe']
    assert failure.value.candidate_activation == {'code': 'plugin_preparation_failed', 'proven': True}


def test_public_decoder_handles_nested_json_and_marker_inside_previous_content():
    facts = {'a': 10, 'b': 5, 'q': False, 'note': '\nCurrent question:\n'}
    first = 'Facts: ' + json.dumps(facts)
    dialogue = [{'role': 'user', 'content': first}, {'role': 'assistant', 'content': 'REORDER'}]
    task = runtime_contract.public_task([first, 'How many?'], dialogue)
    decoded, current = runtime_contract.decode_goal(task['goal'])
    assert decoded == dialogue and current == 'How many?'
    assert json.loads(decoded[0]['content'][7:]) == facts
    assert runtime_contract.decode_goal(first) == ([], first)
    assert runtime_contract.public_task([first], [])['task_id'] != task['task_id']
    assert set(task) == {'task_id', 'goal', 'submission'}


def test_actual_sandbox_uses_history_across_fresh_turns_and_private_tmp(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.setenv('HARNESSGRAD_WORK_ROOT', str(tmp_path / 'runtime'))
    code = r'''
import argparse
import json
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument('--task')
parser.add_argument('--workdir')
args = parser.parse_args()
workdir = Path(args.workdir)
goal = json.loads(Path(args.task).read_text())['goal']
assert not (workdir / 'turn-cache').exists()
assert not Path('/tmp/domain-turn-cache').exists()
(workdir / 'turn-cache').write_text('not persistent')
Path('/tmp/domain-turn-cache').write_text('not persistent')
try:
    Path(__file__).with_name('source-cache').write_text('must fail')
except OSError:
    pass
else:
    raise AssertionError('candidate source must be read-only')
if goal.startswith('Previous conversation:\n'):
    history, _ = json.JSONDecoder().raw_decode(goal.removeprefix('Previous conversation:\n'))
    assert history[1] == {'role': 'assistant', 'content': '7'}
    goal = history[0]['content']
value = json.JSONDecoder().raw_decode(goal)[0]['quantity']
(workdir / 'answer.txt').write_text(str(value))
(workdir / 'trace.jsonl').write_text('{}\n')
'''
    (source / 'agent.py').write_text(code)
    row = fixture_questions(1)[0]
    row['turns'] = [{'prompt': '{"quantity":7}', 'scoring': {'kind': 'exact', 'answers': ['7'], 'case_sensitive': True}},
                    {'prompt': 'Return the original quantity again.', 'scoring': {'kind': 'numeric', 'value': 7,
                     'absolute_tolerance': 0, 'relative_tolerance': 0}}]
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
               'questions': [row], 'models': {}, 'sample': 'formal', 'run_id': 'history-contract'}
    result = execution.measure(payload, run_root=tmp_path / 'receipts', progress=lambda _: None)
    assert result['measurements']['q0'][0]['score'] == 1
    assert [x['answer'] for x in result['measurements']['q0'][0]['turns']] == ['7', '7']
