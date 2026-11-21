"""Domain workflow: real local workers/sandbox, synthetic data, no external models."""
from __future__ import annotations

from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import threading
import time

import pytest

from harnessgrad.customization.workflow import acceptance, agents, artifacts, data, execution, final_test
from harnessgrad.customization.workflow.contracts import SCHEMA, configuration, digest, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import atomic, Store

ROOT = Path(__file__).resolve().parents[2]


def fixture_questions(n=12):
    rows = []
    for index in range(n):
        label = digest(['authored-label', index])[:24]
        rows.append({'id': f'q{index}', 'family': f'f{index}', 'category': 'reverse',
                     'sources': ['provided'], 'evidence': 'Reverse labels character by character.',
                     'turns': [{'prompt': 'Reverse this observation label: ' + label,
                                'scoring': {'kind': 'exact', 'answers': [label[::-1]],
                                            'case_sensitive': True}}]})
    return rows


def actor_source(correct=False, private=None):
    return '''import argparse,json,re
from pathlib import Path
p=argparse.ArgumentParser();p.add_argument('--task');p.add_argument('--workdir');a=p.parse_args()
w=Path(a.workdir);task=json.loads(Path(a.task).read_text())
assert set(task) == {'task_id','goal','submission','cli_task'}
assert not (set(task) & {'scoring','expected','reference','evidence','sources'})
assert not (w/'gold.json').exists()
label=re.search(r'label: ([0-9a-f]+)',task['goal']).group(1)
ANSWER
(w/'trace.jsonl').write_text(json.dumps({'usage':{'calls':0,'input_tokens':0,'output_tokens':0}})+'\\n')
'''.replace('ANSWER',
    (f'assert not Path({str(private)!r}).exists()\n' if private else '') +
    "(w/'answer.txt').write_text(label" + ('[::-1]' if correct else '') + ')')


def fixture_config(tmp_path):
    source = tmp_path / 'user-harness'
    source.mkdir()
    (source / 'harness.json').write_text(json.dumps({'name': 'authored-reversal', 'version': '1',
                                                   'entrypoint': 'agent.py', 'env_kinds': ['files']}))
    (source / 'agent.py').write_text(actor_source())
    return configuration({'schema': SCHEMA, 'goal': 'Reverse synthetic observation labels.',
        'harness': str(source), 'sources': [{'id': 'provided', 'text': 'Reverse labels character by character.'}],
        'protocol': {'description': 'Return the reversed hexadecimal label, exactly.',
                     'external_knowledge': False, 'network': 'none',
                     'aggregation': 'mean_task_score', 'turn_aggregation': 'mean'},
        'data': {'questions': 12, 'validation_fraction': 0.5},
        'execution': {'request_timeout_s': 20, 'actor_timeout_s': 15, 'verify_timeout_s': 10, 'trials': 1},
        'acceptance': {'alpha': 0.05, 'min_gain': 0.0, 'hard_floors': {}},
        'target': 1.0}, base=tmp_path)


@pytest.fixture
def endpoint():
    requests = []
    mode = {'reject': False, 'broken_once': False, 'edits': 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append(request)
            system = request['messages'][0]['content']
            context = json.loads(request['messages'][1]['content'])
            if 'You are the data builder.' in system:
                start = len(context['existing_questions'])
                reply = {'questions': fixture_questions(start + context['count'])[start:]}
            elif 'same data builder, now converting' in system:
                rows, mappings = [], []
                for record in context['import_records']:
                    raw = record['content']
                    changes = ['Convert original fields to the declared QA schema.']
                    if 'turns' in raw:
                        turns = raw['turns']
                    else:
                        answer = raw['answer']
                        if mode.get('correct_import'):
                            answer = raw['question'].split()[-1][::-1]
                            changes.append('Proposed reference correction using the character reversal rule.')
                        turns = [{'prompt': raw['question'], 'scoring': {
                            'kind': 'exact', 'answers': [answer], 'case_sensitive': True}}]
                    qid = raw['id']
                    rows.append({'id': qid, 'family': raw.get('family', 'family-' + qid),
                        'category': raw.get('category', 'reverse'), 'sources': [record['source_id']],
                        'evidence': 'User-provided exercise; external literature not supplied.', 'turns': turns})
                    mappings.append({'record_id': record['record_id'], 'question_id': qid,
                                     'changes': changes, 'source_status': 'not_provided'})
                reply = {'questions': rows, 'mappings': mappings}
            elif 'Solve each public question' in system:
                assert all('scoring' not in turn for row in context['questions'] for turn in row['turns'])
                reply = {'solutions': [{'id': row['id'], 'answers': [row['turns'][0]['prompt'].split()[-1][::-1]],
                                        'evidence': 'Source reversal rule', 'ambiguities': []}
                                       for row in context['questions']]}
            elif 'independently audit' in system:
                reply = {'reviews': [{'id': row['id'], 'verdict': 'uncertain' if row['id'] in mode.get('withhold', []) else 'pass',
                                      'family': row['family'], 'reason': 'Independent solution agrees.'}
                                     for row in context['questions']]}
            elif 'failure analyst' in system:
                reply = {'findings': [{'problem': 'Returns the label unchanged.', 'evidence_ids': ['q0'],
                                      'hypothesis': 'Missing reversal.', 'confidence': 1.0,
                                      'suggestion': 'Reverse before submitting.'}], 'summary': 'Reversal missing.'}
            elif 'global main agent' in system:
                assert 'Never direct Improve to edit fixed training/validation question text' in system
                assert 'does not forbid changing Harness internal prompts' in system
                if context['error']:
                    reply = {'action': 'retry' if mode['broken_once'] or mode.get('retry_errors') else 'incomplete',
                             'reason': 'Repair the reported operation.', 'objective': 'Return valid Python.',
                             'confidence': 1.0, 'attempted': [], 'unresolved': [context['error']]}
                elif any(item['kind'] == 'acceptance' for item in context['history']):
                    reply = {'action': 'finish', 'reason': 'Improvement checked; no further supported plan.',
                             'confidence': 1.0, 'attempted': ['reversal'], 'unresolved': []}
                else:
                    reply = {'action': 'improve', 'reason': 'Training shows unchanged labels.',
                             'objective': 'Implement label reversal.', 'confidence': 1.0}
                if mode.get('main_invalid'):
                    reply = 'not a decision object'
            elif 'implement a single candidate' in system:
                mode['edits'] += 1
                body = ('this is invalid Python !' if mode['broken_once'] and mode['edits'] == 1 else
                        actor_source(not mode['reject']) + '\n# candidate\n')
                edit = ({'path': 'agent.py', 'old': actor_source(), 'new': body}
                        if mode.get('edit_style') == 'old_new' else
                        {'path': 'agent.py', 'content': body})
                if mode.get('missing_once') and mode['edits'] == 1:
                    edit = {'path': 'agent.py', 'old': 'nonexistent source span', 'new': body}
                reply = {'hypothesis': 'Fix reversal.', 'files': [edit]}
            elif 'You adapt a user-provided Harness' in system:
                assert 'never "python entrypoint.py"' in system
                reply = {'hypothesis': 'Expose the existing CLI without behavior changes.', 'files': [
                    {'path': 'harness.json', 'content': json.dumps({'name': 'user-harness', 'version': '0.1.0',
                        'entrypoint': 'agent.py', 'backend': 'cli', 'env_kinds': ['files']})}]}
            else:
                reply = {'summary': 'Scoped result.', 'evidence': [], 'missing': [], 'suggestions': []}
            payload = json.dumps({'choices': [{'message': {'content': json.dumps(reply)}}],
                                  'model': 'scripted', 'usage': {'prompt_tokens': 1, 'completion_tokens': 1}}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    env = {key: value for key, value in os.environ.items() if not key.startswith(('HG_', 'HARNESSGRAD_'))}
    env.update(HG_AGENT_BACKEND='mock', HG_AGENT_MODEL='scripted-actor',
               HG_METHOD_MODEL='scripted', HG_METHOD_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1',
               HG_METHOD_API_KEY='fixture-secret', HG_JUDGE_MODEL='scripted',
               HG_JUDGE_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1', HG_JUDGE_API_KEY='fixture-secret')
    try:
        yield env, requests, mode
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def drive(flow, *, stop=None, timeout=80):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        status = flow.step()
        state = flow.store.read()
        if stop and stop(state):
            return state
        if status in ('frozen', 'incomplete'):
            return state
        time.sleep(0.03)
    pytest.fail('fixture workflow did not terminate; state=' + json.dumps(flow.status()))


@pytest.mark.parametrize('reject', [False, True])
@pytest.mark.parametrize('edit_style', ['content', 'old_new'])
def test_full_workflow_real_workers_sandbox_and_independent_adoption(tmp_path, endpoint, reject, edit_style):
    env, requests, mode = endpoint
    mode['reject'] = reject
    mode['edit_style'] = edit_style
    config = fixture_config(tmp_path)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    initial = flow.store.read()['current']
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    decisions = [event for event in state['events'] if event['kind'] == 'acceptance']
    assert len(decisions) == 1
    assert decisions[0]['decision']['adopted'] is (not reject)
    assert (state['current'] != initial) is (not reject)
    assert flow.status()['validation']['score'] == (0.0 if reject else 1.0)
    assert state['train_measurements'] and len(state['train_measurements']) == 6
    progress = flow._main_context(state)['workflow_progress']
    assert progress['completed_comparisons'] == 1
    assert progress['prepared_candidates'] == 1
    assert progress['latest_completed_comparison']['adopted'] is (not reject)
    assert progress['active_failure'] is None
    train_ids = {row['id'] for row in state['dataset']['train']}
    for request in requests:
        system = request['messages'][0]['content']
        context = json.loads(request['messages'][1]['content'])
        if 'implement a single candidate' in system or 'failure analyst' in system:
            assert context['actor_contract']['task_fields'] == ['task_id', 'goal', 'submission', 'cli_task']
            assert 'NOT fields of the runtime task' in context['actor_contract']['metadata']
            assert {entry['question']['id'] for entry in context['training']} == train_ids
            if 'validation' in context:
                assert 'per_task' not in context['validation']
    assert 'fixture-secret' not in (tmp_path / 'run' / 'state.json').read_text()
    assert read_json(tmp_path / 'run' / 'delivery.json')['final_test'] == 'not_run'
    assert (Path(config['harness']) / 'agent.py').read_text() == actor_source()


@pytest.mark.parametrize('fields', [
    {'old': 'label'},
    {'old': 'label', 'new': 'value', 'find': 'label', 'replace': 'other'},
    {'old': 'label', 'new': 'value', 'content': 'overwrite'},
    {'old': 'label', 'new': 'value', 'delete': True},
])
def test_replacement_alias_rejects_missing_or_competing_edit_modes(tmp_path, fields):
    source = Path(fixture_config(tmp_path)['harness'])
    original = artifacts.identity(source)
    destination = tmp_path / 'candidate'
    with pytest.raises(ValueError, match='old/new'):
        artifacts.apply_proposal(source, destination, {'files': [{'path': 'agent.py', **fields}]})
    assert artifacts.identity(source) == original
    assert not destination.exists()


@pytest.mark.parametrize('keys', [('old', 'new'), ('find', 'replace')])
def test_replacement_alias_preserves_shared_editor_unique_match_guard(tmp_path, keys):
    source = Path(fixture_config(tmp_path)['harness'])
    original = artifacts.identity(source)
    proposal = {'files': [{'path': 'agent.py', keys[0]: 'label', keys[1]: 'replacement'}]}
    result = artifacts.apply_proposal(source, tmp_path / 'candidate', proposal)
    assert any('appears' in problem and 'unique' in problem for problem in result['problems'])
    assert artifacts.identity(source) == original
    assert (tmp_path / 'candidate/agent.py').read_text() == (source / 'agent.py').read_text()


def test_static_failure_is_repaired_without_candidate_preflight(tmp_path, endpoint):
    env, _, mode = endpoint
    mode['broken_once'] = True
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    assert mode['edits'] == 2
    checks = [event for event in state['events'] if event['kind'] == 'candidate_checked']
    assert checks[0]['proposal']['problems']
    assert state['attempt'] == 1
    assert any(event['kind'] == 'execution_failed' for event in state['events'])
    assert not any(item['kind'] == 'diagnostic' for item in state['history'])


def test_reconnect_and_acceptance_restart_are_idempotent(tmp_path, endpoint):
    env, _, _ = endpoint
    root = tmp_path / 'run'
    flow = Workflow(root, env=env)
    flow.initialize(fixture_config(tmp_path))
    flow.step()
    pending = flow.store.read()['pending']['id']
    fresh = Workflow(root, env=env)
    assert fresh.store.read()['pending']['id'] == pending
    state = drive(fresh, stop=lambda state: state['stage'] == 'accept')
    assert state['candidate_measurements']
    assert not any(event['kind'] == 'acceptance' for event in state['events'])
    restarted = Workflow(root, env=env)
    assert restarted.step() == 'train'
    finished = drive(Workflow(root, env=env))
    assert finished['stage'] == 'frozen'
    assert sum(event['kind'] == 'acceptance' for event in finished['events']) == 1


def test_final_test_has_separate_state_and_no_feedback_path(tmp_path, endpoint):
    env, requests, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    before = (flow.store.root / 'state.json').read_bytes()
    calls = len(requests)
    fixture = tmp_path / 'explicit-final.json'
    atomic(fixture, {'questions': fixture_questions(2)})
    assert final_test.launch(flow, fixture)['status'] == 'running'
    assert flow.status()['final_test'] == 'running'
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        report = final_test.poll(flow)
        if report['status'] != 'running':
            break
        time.sleep(0.05)
    assert report['status'] == 'completed', report
    assert report['score'] == 1
    assert flow.status()['final_test'] == 'completed'
    assert len(requests) == calls
    assert (flow.store.root / 'state.json').read_bytes() == before


def test_measurement_resumes_only_unfinished_trials_and_checks_identity(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(3)
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': artifacts.identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'partial'}
    calls = []

    def actor(repo, task, **kw):
        calls.append(task['task_id'])
        if task['task_id'].startswith('q1') and calls.count(task['task_id']) == 1:
            raise RuntimeError('authored execution interruption')
        label = re.search(r'label: ([0-9a-f]+)', task['goal']).group(1)
        return {'answer': label[::-1], 'trace': '', 'exit_code': 0, 'verdict': {}}

    root = tmp_path / 'receipts'
    with pytest.raises(RuntimeError, match='interruption'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    result = execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert calls == ['q0-turn-0', 'q1-turn-0', 'q1-turn-0', 'q2-turn-0']
    assert len(result['measurements']) == 3
    payload['questions'] = rows + fixture_questions(4)[3:]
    execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert calls[-1] == 'q3-turn-0' and len(calls) == 5
    (path / 'agent.py').write_text(actor_source(True))
    with pytest.raises(ValueError, match='changed'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)


def measurement(rows, value):
    return {row['id']: [{'status': 'scored', 'score': value}] for row in rows}


def test_acceptance_overall_gain_local_regression_and_incomplete_records():
    rows = fixture_questions()
    a, b = measurement(rows, 0), measurement(rows, 1)
    a[rows[0]['id']][0]['score'] = 1
    b[rows[0]['id']][0]['score'] = 0
    policy = {'alpha': 0.05, 'min_gain': 0, 'hard_floors': {}}
    result = acceptance.compare(rows, a, b, trials=1, policy=policy)
    assert result['adopted']
    policy['hard_floors'] = {'reverse': 1}
    assert not acceptance.compare(rows, a, b, trials=1, policy=policy)['adopted']
    del b[rows[-1]['id']]
    with pytest.raises(ValueError, match='incomplete'):
        acceptance.compare(rows, a, b, trials=1, policy=policy)


def test_dependent_variants_do_not_multiply_significance():
    rows = fixture_questions()
    for row in rows:
        row['family'] = 'same-family'
    result = acceptance.compare(rows, measurement(rows, 0), measurement(rows, 1), trials=1,
                                policy={'alpha': 0.05, 'min_gain': 0, 'hard_floors': {}})
    assert result['independent_families'] == 1 and result['p_value'] == 0.5
    assert not result['adopted']


def test_grouped_partition_and_fixed_validation_append():
    rows = fixture_questions()
    duplicate = deepcopy(rows[0])
    duplicate['id'], duplicate['family'] = 'variant', 'different-declared-family'
    result = data.partition(rows + [duplicate], fraction=0.5, seed='a')
    assert any({'q0', 'variant'} <= {row['id'] for row in result[side]} for side in result)
    bad = deepcopy(result['validation'][0])
    bad['id'] = 'new-id'
    with pytest.raises(ValueError, match='overlaps'):
        data.append_questions(result, [bad], side='train')


def test_untrusted_edits_and_scorer_code_are_isolated(tmp_path):
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    for name in ('../state.json', '/etc/passwd', '.env', '_harnessgrad/gold.json'):
        with pytest.raises(ValueError, match='forbidden'):
            artifacts.apply_proposal(source, tmp_path / 'candidate', {'files': [{'path': name, 'content': 'bad'}]})
    private = tmp_path / 'private'
    private.write_text('PRIVATE_SENTINEL')
    rule = {'kind': 'command', 'code': f'def score(answer):\n import pathlib,socket,os\n assert not pathlib.Path({str(private)!r}).exists()\n assert "HG_METHOD_API_KEY" not in os.environ\n return float(answer=="ok")\n',
            'cases': [{'answer': 'ok', 'score': 1}, {'answer': 'wrong', 'score': 0}]}
    data.scoring(rule)
    assert execution.command_score(rule, 'ok', timeout=10, scratch=tmp_path) == 1
    assert execution.command_score(rule, 'wrong', timeout=10, scratch=tmp_path) == 0


def test_main_cannot_change_rules_or_read_unfrozen_test(tmp_path, endpoint):
    env, _, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    with pytest.raises(ValueError, match='unavailable'):
        flow._decide(state, {'action': 'adopt', 'reason': 'I like it', 'confidence': 1})
    with pytest.raises(ValueError, match='frozen'):
        final_test.launch(flow, tmp_path / 'NONEXISTENT_PRIVATE_TEST')
    state['models']['METHOD']['MODEL'] = 'different'
    flow.store.save(state)
    with pytest.raises(ValueError, match='model or endpoint'):
        flow.step()


def test_validation_expansion_changes_phase_but_training_expansion_does_not(tmp_path, endpoint):
    env, _, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    original = data.partition(fixture_questions(), fraction=0.5, seed='phase')
    state['dataset'] = original
    state['validation_measurements'] = measurement(original['validation'], 0.5)
    state['train_measurements'] = measurement(original['train'], 0.5)
    state['data_purpose'] = 'train'
    state['verified'] = fixture_questions(13)[12:]
    flow._publish_data(state)
    assert state['phase'] == 1 and state['stage'] == 'train'
    assert state['dataset']['validation'] == original['validation']
    state['data_purpose'] = 'validation'
    state['verified'] = fixture_questions(14)[13:]
    flow._publish_data(state)
    assert state['phase'] == 2 and state['stage'] == 'validate_current'
    assert state['validation_measurements'] == {}
    assert state['phase_reference'] == state['current']


def test_independent_verifier_must_supply_custom_scorer_tests():
    row = fixture_questions(1)[0]
    row['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer): return float(answer=="ok")',
                                'cases': [{'answer': 'ok', 'score': 1}, {'answer': 'bad', 'score': 0}]}
    review = {'id': row['id'], 'family': row['family'], 'verdict': 'pass', 'reason': 'Checked.'}
    with pytest.raises(ValueError, match='scorer needs'):
        data.review_result([row], {'reviews': [review]})
    review['scorer_tests'] = {'0': [{'answer': '', 'score': 0}, {'answer': 'ok', 'score': 1}]}
    checked = data.review_result([row], {'reviews': [review]})
    assert len(checked[0]['turns'][0]['scoring']['cases']) == 4


def test_unknown_dead_worker_is_not_silently_relaunched(tmp_path):
    store = Store(tmp_path / 'run')
    job = 'authored-dead-worker'
    request = {'id': job, 'kind': 'agent', 'payload': {}}
    atomic(store.root / 'jobs' / job / 'request.json', request)
    atomic(store.root / 'jobs' / job / 'started.json', {'process': None})
    state = {'pending': {'id': job, 'input_sha256': digest(request)}}
    result = store.poll(state, env={})
    assert result['status'] == 'interrupted'
    assert not (store.root / 'jobs' / job / 'launch.json').exists()


def test_multiturn_actor_history_contains_actual_answers_never_gold(tmp_path):
    config = fixture_config(tmp_path)
    row = fixture_questions(1)[0]
    row['turns'].append({'prompt': 'Now explain your previous answer.', 'scoring': {
        'kind': 'exact', 'answers': ['PRIVATE_SECOND_REFERENCE'], 'case_sensitive': True}})
    calls = []

    def actor(repo, task, **kw):
        calls.append(task['goal'])
        return {'answer': 'ACTUAL_ANSWER', 'trace': '', 'exit_code': 0, 'verdict': {}}

    source = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': artifacts.identity(source)},
               'questions': [row], 'models': {}, 'sample': 'formal', 'run_id': 'dialogue'}
    result = execution.measure(payload, run_root=tmp_path / 'run', progress=lambda value: None, actor=actor)
    assert 'ACTUAL_ANSWER' in calls[1]
    assert 'PRIVATE_SECOND_REFERENCE' not in json.dumps(calls)
    assert result['measurements'][row['id']][0]['score'] == 0


def test_model_bridge_pins_endpoint_model_and_passes_status_without_retry():
    from urllib.request import Request, urlopen
    from urllib.error import HTTPError
    from harnessgrad.customization.workflow.model_bridge import ModelBridge
    seen = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers['Content-Length']))
            seen.append((self.path, self.headers['Authorization'], json.loads(body)))
            self.send_response(429)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Retry-After', '7')
            self.end_headers()
            self.wfile.write(b'{"error":"authored rate response"}')

    server = ThreadingHTTPServer(('127.0.0.1', 0), Upstream)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with ModelBridge(f'http://127.0.0.1:{server.server_port}/v1', 'upstream-secret',
                         timeout=5, model='configured') as bridge:
            def call(path, model='configured'):
                request = Request(bridge.url + path, data=json.dumps({'model': model}).encode(),
                                  headers={'Authorization': 'Bearer ' + bridge.token})
                return urlopen(request, timeout=5)
            with pytest.raises(HTTPError) as result:
                call('/chat/completions')
            assert result.value.code == 429
            assert result.value.headers['Retry-After'] == '7'
            result.value.close()
            for path, model in [('/files', 'configured'), ('/chat/completions', 'other-model')]:
                with pytest.raises(HTTPError) as denied:
                    call(path, model)
                assert denied.value.code == 403
                denied.value.close()
            assert seen == [('/v1/chat/completions', 'Bearer upstream-secret', {'model': 'configured'})]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_resume_refuses_code_changes_after_measured_results(tmp_path, endpoint, monkeypatch):
    env, _, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    atomic(flow.store.root / 'observations' / 'existing.json', {'status': 'scored'})
    flow.implementation = 'different-implementation'
    with pytest.raises(ValueError, match='implementation changed after measurement'):
        flow.resume()


def test_main_recovery_does_not_resurrect_a_resolved_failure(tmp_path, endpoint):
    env, _, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state['events'].append({'kind': 'execution_failed', 'error': 'old resolved failure',
                            'operation': {'awaiting': 'train', 'job': 'old'}})
    state['stage'] = 'incomplete'
    state['error'] = 'main transport failed'
    state['failed_operation'] = {'awaiting': 'plan', 'job': 'latest-plan'}
    atomic(flow.store.root / 'jobs' / 'latest-plan' / 'request.json',
           {'payload': {'context': {'error': None, 'failed_operation': None}}})
    flow.store.save(state)
    flow.resume()
    restored = flow.store.read()
    assert restored['stage'] == 'plan'
    assert restored['error'] is None and restored['failed_operation'] is None
    assert flow._main_context(restored)['workflow_progress']['active_failure'] is None


def test_candidate_application_can_resume_before_state_commit(tmp_path, endpoint):
    env, _, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state['awaiting'] = 'edit'
    output = {'reply': {'hypothesis': 'Fix reversal', 'files': [
        {'path': 'agent.py', 'content': actor_source(True)}]}}
    original = deepcopy(state)
    flow._consume(state, output, 'application-job')
    expected = state['candidate']
    # The filesystem application was saved, but simulate losing the state update.
    flow._consume(original, output, 'application-job')
    assert original['candidate'] == expected and original['attempt'] == 1
    assert original['stage'] == 'validate_candidate'


def test_batched_data_survives_restart_and_publishes_only_complete_version(tmp_path, endpoint):
    env, requests, mode = endpoint
    config = fixture_config(tmp_path)
    config['data']['batch_size'] = 4
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    state = drive(flow, stop=lambda s: len(s.get('data_batches', [])) == 4)
    assert not state['dataset']['train'] and not state['dataset']['validation']
    assert not list((flow.store.root / 'observations').glob('*.json'))
    state = drive(Workflow(flow.store.root, env=env))
    assert state['stage'] == 'frozen', state.get('error')
    assert len(state['dataset']['train']) == len(state['dataset']['validation']) == 6
    builds = [json.loads(r['messages'][1]['content']) for r in requests
              if 'You are the data builder.' in r['messages'][0]['content']]
    assert [c['count'] for c in builds] == [4, 4, 4]
    assert [len(c['existing_questions']) for c in builds] == [0, 4, 8]
    events = [e for e in state['events'] if e['kind'] == 'data_published']
    assert len(events) == 1


def test_real_measurement_worker_interruption_preserves_completed_receipts(tmp_path, endpoint):
    import signal
    from harnessgrad.customization.workflow.store import alive
    env, _, mode = endpoint
    mode['retry_errors'] = True
    config = fixture_config(tmp_path)
    source = Path(config['harness']) / 'agent.py'
    source.write_text('import time\ntime.sleep(0.7)\n' + actor_source())
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    def partial_validation(s):
        return (s.get('awaiting') == 'validate_current' and s.get('pending')
                and 2 <= flow.store.progress(s['pending']['id']).get('completed', 0) < 6)
    state = drive(flow, stop=partial_validation)
    jid = state['pending']['id']
    owned = read_json(flow.store.root / 'jobs' / jid / 'started.json')
    assert alive(owned['process']) and owned['pgid'] == owned['process']['pid']
    preserved = {p: (p.read_bytes(), p.stat().st_mtime_ns)
                 for p in (flow.store.root / 'observations').glob('*.json')}
    assert 8 <= len(preserved) < 12
    assert not state['validation_measurements']
    os.killpg(owned['pgid'], signal.SIGTERM)
    state = drive(Workflow(flow.store.root, env=env))
    assert state['stage'] == 'frozen', state.get('error')
    assert any(e['kind'] == 'execution_failed' and 'without a result' in e['error'] for e in state['events'])
    assert all(p.read_bytes() == raw and p.stat().st_mtime_ns == mtime for p, (raw, mtime) in preserved.items())
    assert len(state['train_measurements']) == len(state['validation_measurements']) == 6
    assert sum(e['kind'] == 'acceptance' for e in state['events']) == 1


def test_missing_edit_span_is_repaired_before_any_candidate_execution(tmp_path, endpoint):
    env, _, mode = endpoint
    mode.update(missing_once=True, retry_errors=True)
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = drive(flow)
    assert state['stage'] == 'frozen'
    assert mode['edits'] == 2 and state['attempt'] == 1
    checks = [e for e in state['events'] if e['kind'] == 'candidate_checked']
    assert checks[0]['proposal']['problems'] and not checks[1]['proposal']['problems']
    candidate_jobs = [read_json(p) for p in (flow.store.root / 'jobs').glob('*/request.json')
                      if read_json(p)['kind'] == 'measure'
                      and read_json(p)['payload']['candidate']['sha256'] == state['current']['sha256']]
    assert len(candidate_jobs) == 2  # Formal validation, then full post-adoption training.


def test_scorer_crash_is_unmeasured_not_zero(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(1)
    rows[0]['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer):\n raise RuntimeError("fixture scoring failure")',
                                    'cases': [{'answer': 'yes', 'score': 1}, {'answer': 'no', 'score': 0}]}
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': artifacts.identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'scorer-fault'}
    root = tmp_path / 'receipts'
    def actor(*args, **kwargs):
        return {'answer': 'yes', 'trace': '', 'exit_code': 0, 'verdict': {}}
    with pytest.raises(RuntimeError, match='scorer failed'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert not list((root / 'observations').glob('*.json'))
    assert list((root / 'measurements').glob('*/q0-0/actor-turn-0.json'))


def test_main_invalid_response_ends_explicitly_incomplete(tmp_path, endpoint):
    env, _, mode = endpoint
    mode['main_invalid'] = True
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = drive(flow)
    assert state['stage'] == 'incomplete' and state['attempt'] == 0
    assert 'JSON object' in state['error']
    assert not any(e['kind'] == 'acceptance' for e in state['events'])
    assert read_json(flow.store.root / 'delivery.json')['status'] == 'incomplete'


def test_near_duplicates_share_statistical_family_after_partition():
    rows = fixture_questions(3)
    rows[1]['turns'] = deepcopy(rows[0]['turns'])
    assert rows[0]['family'] != rows[1]['family']
    dataset = data.partition(rows, fraction=.5, seed='connected-groups')
    combined = dataset['train'] + dataset['validation']
    indexed = {row['id']: row for row in combined}
    assert indexed['q0']['family'] == indexed['q1']['family']
    paired = [indexed['q0'], indexed['q1']]
    result = acceptance.compare(paired, measurement(paired, 0), measurement(paired, 1), trials=1,
                                policy={'alpha': .05, 'min_gain': 0, 'hard_floors': {}})
    assert result['independent_families'] == 1 and result['p_value'] == .5


def test_independent_solve_receives_only_cited_sources(tmp_path, endpoint):
    env, _, _ = endpoint
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state['draft'] = fixture_questions(2)
    state['sources'] = [{'id': 'provided', 'text': 'The cited rule.'}, {'id': 'unrelated', 'text': 'Other exercise.'}]
    assert flow._draft_sources(state) == [state['sources'][0]]


def test_actor_failure_after_writing_answer_is_still_unmeasured(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(1)
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': artifacts.identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'nonzero-exit'}
    def actor(*args, **kwargs):
        return {'answer': rows[0]['turns'][0]['scoring']['answers'][0], 'trace': '', 'exit_code': 1, 'verdict': {}}
    root = tmp_path / 'receipts'
    with pytest.raises(RuntimeError, match='exited unsuccessfully'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert not list((root / 'observations').glob('*.json'))


def test_user_harness_manifest_adaptation_precedes_measurement(tmp_path, endpoint):
    env, requests, _ = endpoint
    config = fixture_config(tmp_path)
    manifest = Path(config['harness']) / 'harness.json'
    manifest.unlink()
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    assert flow.store.read()['stage'] == 'adapt'
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    assert not manifest.exists()
    assert 'You adapt a user-provided Harness' in requests[0]['messages'][0]['content']
    first = next(e for e in state['events'] if e['kind'] == 'candidate_checked')
    assert not first['proposal']['problems']
    assert first['sequence'] < next(e['sequence'] for e in state['events'] if e['kind'] == 'baseline_measured')


def test_model_route_pins_explicit_thinking_option():
    from urllib.request import Request, urlopen
    from harnessgrad.customization.workflow.model_bridge import ModelBridge
    seen = []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def do_POST(self):
            seen.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
            body=b'{"choices":[{"message":{"content":"ok"}}]}'
            self.send_response(200);self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    try:
        with ModelBridge(f'http://127.0.0.1:{server.server_port}/v1','upstream-secret',timeout=10,
                         model='fixture',thinking='disabled') as bridge:
            body={'model':'fixture','thinking':{'type':'enabled'},'messages':[]}
            request=Request(bridge.url+'/chat/completions',data=json.dumps(body).encode(),
                            headers={'Authorization':'Bearer '+bridge.token,'Content-Type':'application/json'})
            with urlopen(request,timeout=10) as response: assert response.status==200
        assert seen == [{'model':'fixture','thinking':{'type':'disabled'},'messages':[]}]
    finally:
        server.shutdown();server.server_close();thread.join(timeout=5)


def test_batched_rejections_are_recorded_without_regenerating_until_pass(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode['withhold'] = ['q0', 'q1', 'q2', 'q3']
    config = fixture_config(tmp_path)
    config['data']['batch_size'] = 4
    flow = Workflow(tmp_path / 'run', env=env)
    flow.initialize(config)
    state = drive(flow)
    assert state['stage'] == 'frozen', state.get('error')
    builds = [json.loads(r['messages'][1]['content']) for r in requests
              if 'You are the data builder.' in r['messages'][0]['content']]
    assert [c['batch']['attempted'] for c in builds] == [0, 4, 8]
    assert sum(map(len, state['dataset'].values())) == 8
    assert {item['id'] for item in state['data_issues']} == {'q0','q1','q2','q3'}
