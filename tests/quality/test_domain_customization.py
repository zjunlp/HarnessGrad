"""Domain workflow: local evaluation and the Pi controller, synthetic data, no external models."""
from __future__ import annotations

from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
import shutil
import threading

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import acceptance, actor_preflight, candidates, data, execution
from harnessgrad.customization.workflow.contracts import SCHEMA, configuration, digest, read_json
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.store import atomic

ROOT = Path(__file__).resolve().parents[2]
UNIT_CHECK = 'plugins/.harnessgrad-marketplaces/local/packages/unit-check/skills/unit-check/SKILL.md'
LABEL_SKILL = 'skills/fixture-label-rule/SKILL.md'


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


def fixture_scorer_tests(row):
    """Provide positive and negative controls in the offline reviewer fixture."""
    tests = {}
    for index, turn in enumerate(row.get('turns', [])):
        rule = turn['scoring']
        if rule['kind'] == 'exact':
            answer = rule['answers'][0]
        elif rule['kind'] == 'numeric':
            answer = str(rule['value'])
        else:
            continue
        tests[str(index)] = [{'answer': answer, 'score': 1}, {'answer': '', 'score': 0}]
    return tests


def actor_source(correct=False, private=None, *, use_skill=False):
    answer = 'label[::-1]' if correct else 'label'
    instructions = ''
    if use_skill:
        instructions = (
            f'skill = Path(__file__).parent / {LABEL_SKILL!r}\n'
            'rule = skill.read_text().splitlines()[-1] if skill.is_file() else "copy"\n'
            'if rule == "crash":\n'
            '    raise RuntimeError("synthetic candidate crash")\n'
        )
        answer = 'label[::-1] if rule == "reverse" else label'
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
    instructions + f"(w/'answer.txt').write_text({answer})")


def fixture_config(tmp_path):
    source = tmp_path / 'user-harness'
    source.mkdir()
    (source / 'harness.json').write_text(json.dumps({'name': 'authored-reversal', 'version': '1',
        'entrypoint': 'agent.py', 'env_kinds': ['files'], 'plugin_capabilities': {
            'skill': {'format': 'agent-skills', 'directory': 'skills'},
        }}))
    (source / 'agent.py').write_text(actor_source(use_skill=True))
    return configuration({'schema': SCHEMA, 'goal': 'Reverse synthetic observation labels.',
        'harness': str(source), 'sources': [{'id': 'provided', 'text': 'Reverse labels character by character.'}],
        'protocol': {'description': 'Return the reversed hexadecimal label, exactly.',
                     'external_knowledge': False, 'network': 'none',
                     'aggregation': 'mean_task_score', 'turn_aggregation': 'mean'},
        'data': {'questions': 12, 'validation_fraction': 0.5},
        'execution': {'request_timeout_s': 20, 'actor_timeout_s': 15, 'verify_timeout_s': 10, 'trials': 1},
        'acceptance': {'alpha': 0.05, 'min_gain': 0.0, 'hard_floors': {}},
        'target': 1.0}, base=tmp_path)


@pytest.mark.usefixtures('offline_pi_runtime')
def test_preinstalled_plugins_are_pinned_and_checked_against_protocol(tmp_path, unit_check_library):
    from harnessgrad.plugins import library as plugins

    config = fixture_config(tmp_path)
    config['harness'] = str(ROOT / 'base_harness' / 'codex')
    skill = tmp_path / 'skill'
    skill.mkdir()
    (skill / 'SKILL.md').write_text('---\nname: online-check\ndescription: Needs a service.\n---\n')
    package = plugins.import_package(skill, unit_check_library, external_knowledge=True, network=True)
    config['plugins'] = {'install': [package.receipt()['ref']],
                         'library': unit_check_library.relative_to(tmp_path).as_posix()}
    flow = Workflow(tmp_path / 'run', env={})
    with pytest.raises(ValueError, match='forbidden by the evaluation protocol'):
        flow.initialize(configuration(config, base=tmp_path))
    assert not (flow.store.root / 'versions' / 'baseline').exists()

    config['plugins']['install'] = ['unit-check@1.0.0']
    status = flow.initialize(configuration(config, base=tmp_path))
    baseline = Path(status['current']['path'])
    assert set(flow.store.read()['plugin_pins']) == {'unit-check@1.0.0'}
    assert status['current']['sha256'] == identity(baseline)
    assert (baseline / UNIT_CHECK).is_file()


@pytest.mark.usefixtures('delivery_check_library', 'offline_pi_runtime')
def test_improve_can_stage_only_authorized_plugins(tmp_path, unit_check_library):
    config = fixture_config(tmp_path)
    source = shutil.copytree(ROOT / 'base_harness' / 'codex', tmp_path / 'codex')
    (source / 'README.md').write_text('Fixture documentation.\n' * 100_000)
    config['harness'] = str(source)
    config['plugins'] = {'available': ['unit-check@1.0.0'], 'library': str(unit_check_library)}
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    state = flow.store.read()
    options = candidates.search(flow.root, state, env=flow.env)
    refs = [row['ref'] for row in options['available'] if row['installable']]
    assert refs == ['unit-check@1.0.0']
    with pytest.raises(ValueError, match='outside the authorized catalog'):
        candidates.assemble_candidate(flow.root, state, 'unapproved',
                                      {'install': ['delivery-check@1.0.0'], 'remove': []}, env=flow.env)
    candidate = candidates.assemble_candidate(flow.root, state, 'approved',
                                               {'install': refs, 'remove': []}, env=flow.env)
    assert (Path(candidate['path']) / UNIT_CHECK).is_file()
    assert not (Path(state['current']['path']) / UNIT_CHECK).exists()
    assert candidate['plugin_changes'] == {'install': refs, 'remove': []}
    assert (Path(candidate['path']) / 'README.md').read_bytes() == (source / 'README.md').read_bytes()


def test_workflow_cli_does_not_accept_test(tmp_path, capsys):
    from harnessgrad.cli import main

    with pytest.raises(SystemExit) as error:
        main(['customize', 'workflow', 'test', '--run-dir', str(tmp_path / 'run'),
              '--dataset', str(tmp_path / 'dataset.json')])
    assert error.value.code == 2
    assert "invalid choice: 'test'" in capsys.readouterr().err


def test_workflow_cli_rejects_removed_dedup_settings(tmp_path, capsys):
    from harnessgrad.cli import main

    config = fixture_config(tmp_path)
    config['data']['retrieval'] = {'lexical_top_k': 3}
    path = tmp_path / 'domain.json'
    atomic(path, config)
    run = tmp_path / 'run'
    assert main(['customize', 'workflow', 'init', '--config', str(path), '--run-dir', str(run)]) == 1
    assert 'invalid development data configuration' in capsys.readouterr().err
    assert not (run / 'state.json').exists()


def test_measurement_resumes_only_unfinished_trials_and_checks_identity(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(3)
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'partial'}
    calls = []

    def actor(repo, task, **kw):
        calls.append(task['goal'])
        if task['goal'] == rows[1]['turns'][0]['prompt'] and calls.count(task['goal']) == 1:
            raise RuntimeError('authored execution interruption')
        label = re.search(r'label: ([0-9a-f]+)', task['goal']).group(1)
        return {'answer': label[::-1], 'trace': '', 'exit_code': 0, 'verdict': {}}

    root = tmp_path / 'receipts'
    with pytest.raises(RuntimeError, match='interruption'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    result = execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert calls == [rows[index]['turns'][0]['prompt'] for index in (0, 1, 2, 1)]
    assert len(result['measurements']) == 3
    payload['questions'] = rows + fixture_questions(4)[3:]
    execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert calls[-1] == fixture_questions(4)[3]['turns'][0]['prompt'] and len(calls) == 5
    (path / 'agent.py').write_text(actor_source(True))
    with pytest.raises(ValueError, match='changed'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)


def test_actor_public_input_does_not_change_with_answer_metadata(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    path = Path(config['harness'])
    row = fixture_questions(1)[0]
    row.update(id='correct-answer-secret', category='correct-category-secret',
               family='correct-family-secret')
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': identity(path)},
               'questions': [row], 'models': {}, 'sample': 'formal', 'run_id': 'blind'}
    seen = []
    def actor(repo, task, **kwargs):
        seen.append(deepcopy(task))
        return {'answer': 'unused', 'trace': '', 'exit_code': 0, 'verdict': {}}
    execution.measure(payload, run_root=tmp_path / 'receipts', progress=lambda _: None, actor=actor)
    row.update(id='different-answer-secret', category='different-category-secret',
               family='different-family-secret')
    row['turns'][0]['scoring']['answers'] = ['new-reference-secret']
    execution.measure(payload, run_root=tmp_path / 'receipts', progress=lambda _: None, actor=actor)
    assert len(seen) == 2 and seen[0] == seen[1]
    assert 'secret' not in json.dumps(seen)
    assert seen[0]['goal'] == row['turns'][0]['prompt']


def test_actor_task_id_does_not_depend_on_future_turns(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    path = Path(config['harness'])
    row = fixture_questions(1)[0]
    row['turns'].append(deepcopy(row['turns'][0]))
    row['turns'][1]['prompt'] = 'Unrevealed follow-up question A.'
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': identity(path)},
               'questions': [row], 'models': {}, 'sample': 'formal', 'run_id': 'future-blind'}
    seen = []
    def actor(repo, task, **kwargs):
        seen.append(deepcopy(task))
        return {'answer': 'unused', 'trace': '', 'exit_code': 0, 'verdict': {}}
    execution.measure(payload, run_root=tmp_path / 'receipts', progress=lambda _: None, actor=actor)
    row['turns'][1]['prompt'] = 'A different unrevealed follow-up question B.'
    execution.measure(payload, run_root=tmp_path / 'receipts', progress=lambda _: None, actor=actor)
    assert len(seen) == 4
    assert seen[0] == seen[2]
    assert seen[1]['task_id'] != seen[3]['task_id']
    assert 'follow-up' not in json.dumps(seen[0])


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


def test_untrusted_scorer_code_is_isolated(tmp_path, monkeypatch):
    private = tmp_path / 'private'
    private.write_text('PRIVATE_SENTINEL')
    monkeypatch.setenv('HG_CUSTOMIZATION_API_KEY', 'private-customization-key')
    monkeypatch.setenv('HG_METHOD_API_KEY', 'private-method-key')
    rule = {'kind': 'command', 'code': f'def score(answer):\n import pathlib,socket,os\n assert not pathlib.Path({str(private)!r}).exists()\n assert "HG_CUSTOMIZATION_API_KEY" not in os.environ\n assert "HG_METHOD_API_KEY" not in os.environ\n return float(answer=="ok")\n',
            'cases': [{'answer': 'ok', 'score': 1}, {'answer': 'wrong', 'score': 0}]}
    data.scoring(rule)
    assert execution.command_score(rule, 'ok', timeout=10, scratch=tmp_path) == 1
    assert execution.command_score(rule, 'wrong', timeout=10, scratch=tmp_path) == 0


def test_customization_actor_profile_projects_as_one_connection():
    from harnessgrad.customization.workflow.contracts import actor_environment, missing_actor_settings

    shared = {'HG_AGENT_MODEL': 'shared', 'HG_AGENT_BASE_URL': 'https://shared.invalid/v1',
              'HG_AGENT_API_KEY': 'shared-secret', 'HG_AGENT_BACKEND': 'mock', 'HG_AGENT_THINKING': 'disabled'}
    assert actor_environment({**shared, 'HG_CUSTOMIZATION_ACTOR_MODEL': ' '}) == shared
    partial = {**shared, 'HG_CUSTOMIZATION_ACTOR_MODEL': 'dedicated'}
    assert missing_actor_settings(partial) == ['HG_CUSTOMIZATION_ACTOR_BASE_URL', 'HG_CUSTOMIZATION_ACTOR_API_KEY']
    projected = actor_environment(partial)
    assert projected == {**shared, 'HG_AGENT_MODEL': 'dedicated', 'HG_AGENT_BACKEND': 'openai',
                         'HG_AGENT_BASE_URL': '', 'HG_AGENT_API_KEY': ''}
    assert actor_environment(projected) == projected
    assert partial['HG_AGENT_API_KEY'] == 'shared-secret'


@pytest.mark.usefixtures('offline_pi_runtime')
def test_cli_customization_actor_dotenv_initialization_and_resume(tmp_path, monkeypatch, capsys):
    from harnessgrad.entrypoints.domain_customization import main

    config = tmp_path / 'config.json'
    prepared = fixture_config(tmp_path)
    manifest = Path(prepared['harness']) / 'harness.json'
    atomic(manifest, {**read_json(manifest), 'external_adapter': 'codex'})
    config.write_text(json.dumps(prepared))
    monkeypatch.setattr(candidates, 'basic_check', lambda *args: [])
    monkeypatch.setattr(actor_preflight, 'probe_harness', lambda *args, **kwargs: {'ok': True})
    dotenv = tmp_path / 'actor.env'
    settings = {'MODEL': 'dedicated', 'BASE_URL': 'https://actor.invalid/v1', 'API_KEY': 'dedicated-secret'}
    shared = {'HG_AGENT_MODEL': 'shared', 'HG_AGENT_BASE_URL': 'https://shared.invalid/v1',
              'HG_AGENT_API_KEY': 'shared-secret', 'HG_AGENT_BACKEND': 'mock', 'HG_CUSTOMIZATION_MODEL': 'developer'}
    root = tmp_path / 'run'
    state_path = root / 'state.json'
    options = ['--run-dir', str(root), '--env-file', str(dotenv)]
    dispatched = []

    def pause_controller(flow, **kwargs):
        dispatched.append(flow.env)
        return 'paused'

    monkeypatch.setattr(Workflow, 'step', pause_controller)

    def write_profiles(**fields):
        dotenv.write_text(''.join(f'HG_CUSTOMIZATION_ACTOR_{name}={value}\n' for name, value in fields.items()))

    write_profiles(MODEL=settings['MODEL'])
    assert main(['run', *options, '--config', str(config)], env=shared) == 1
    error = capsys.readouterr().err
    assert 'HG_CUSTOMIZATION_ACTOR_BASE_URL' in error and 'HG_CUSTOMIZATION_ACTOR_API_KEY' in error
    assert 'shared-secret' not in error and not state_path.exists() and not dispatched

    write_profiles(**settings)
    assert main(['init', *options, '--config', str(config)], env=shared) == 0
    capsys.readouterr()
    recorded = state_path.read_text()
    models = json.loads(recorded)['models']
    assert models['AGENT'] == {'MODEL': 'dedicated', 'BASE_URL': 'https://actor.invalid/v1',
                                'BACKEND': 'openai', 'parameters': {}}
    assert models['CUSTOMIZATION']['MODEL'] == 'developer' and models['CUSTOMIZATION']['parameters'] == {}
    assert all(value not in recorded for value in ('dedicated-secret', 'shared-secret', 'ACTOR_'))

    write_profiles(**{**settings, 'API_KEY': ''})
    assert main(['resume', *options], env=shared) == 1
    assert 'HG_CUSTOMIZATION_ACTOR_API_KEY' in capsys.readouterr().err
    assert state_path.read_text() == recorded and not dispatched

    write_profiles(**{**settings, 'MODEL': 'different'})
    assert main(['resume', *options], env=shared) == 1
    assert 'task model or endpoint changed' in capsys.readouterr().err
    assert state_path.read_text() == recorded and not dispatched

    write_profiles(**{**settings, 'API_KEY': 'rotated-secret'})
    assert main(['resume', *options], env=shared) == 0
    assert len(dispatched) == 1 and dispatched[0]['HG_AGENT_API_KEY'] == 'rotated-secret'
    assert 'rotated-secret' not in state_path.read_text()


def test_independent_verifier_must_supply_custom_scorer_tests():
    row = fixture_questions(1)[0]
    row['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer): return float(answer=="ok")'}
    assert data.questions([row]) == [row]
    review = {'id': row['id'], 'family': row['family'], 'verdict': 'pass', 'reason': 'Checked.'}
    with pytest.raises(ValueError, match='scorer needs'):
        data.review_result([row], {'reviews': [review]})
    review['scorer_tests'] = {'0': [{'answer': '', 'score': 0}, {'answer': 'ok', 'score': 1}]}
    assert data.review_result([row], {'reviews': [review]}) == [row]


@pytest.mark.parametrize('kind', ['exact', 'numeric'])
def test_independent_verifier_must_supply_builtin_scorer_tests_before_publication(kind):
    row = fixture_questions(1)[0]
    if kind == 'numeric':
        row['turns'][0]['scoring'] = {
            'kind': 'numeric', 'value': 1800, 'absolute_tolerance': 0, 'relative_tolerance': 0,
        }
    review = {'id': row['id'], 'outcome': 'pass', 'reason': 'Checked.'}
    with pytest.raises(ValueError, match='scorer'):
        data.review_result([row], {'reviews': [review]}, require_controls=True)
    review['scorer_tests'] = fixture_scorer_tests(row)
    assert data.review_result([row], {'reviews': [review]}, require_controls=True) == [row]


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
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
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


def test_scorer_crash_is_unmeasured_not_zero(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(1)
    rows[0]['turns'][0]['scoring'] = {'kind': 'command', 'code': 'def score(answer):\n raise RuntimeError("fixture scoring failure")',
                                    'cases': [{'answer': 'yes', 'score': 1}, {'answer': 'no', 'score': 0}]}
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'scorer-fault'}
    root = tmp_path / 'receipts'
    def actor(*args, **kwargs):
        return {'answer': 'yes', 'trace': '', 'exit_code': 0, 'verdict': {}}
    with pytest.raises(RuntimeError, match='scorer failed'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert not list((root / 'observations').glob('*.json'))
    assert list((root / 'measurements').glob('*/q0-0/actor-turn-0.json'))


@pytest.mark.parametrize('failure', ['actor', 'scorer'])
def test_retry_preserves_failed_dialogue_attempt_and_reuses_scored_receipt(tmp_path, monkeypatch, failure):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config = fixture_config(tmp_path)
    rows = fixture_questions(1)
    rows[0]['turns'] *= 2
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'retry-evidence'}
    root = tmp_path / 'receipts'
    calls = []
    original_score = execution.score_answer
    score_failed = False

    def actor(*args, **kwargs):
        calls.append(kwargs['trial_id'])
        return {'answer': rows[0]['turns'][0]['scoring']['answers'][0],
                'trace': f'attempt-call-{len(calls)}', 'stderr': '', 'verdict': {},
                'exit_code': 1 if failure == 'actor' and len(calls) == 2 else 0}

    def score(*args, **kwargs):
        nonlocal score_failed
        if failure == 'scorer' and len(calls) == 2 and not score_failed:
            score_failed = True
            raise RuntimeError('fixture scorer transport failure')
        return original_score(*args, **kwargs)

    monkeypatch.setattr(execution, 'score_answer', score)
    with pytest.raises(RuntimeError):
        execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert len(calls) == 2
    assert not list((root / 'observations').glob('*.json'))
    attempts = list((root / 'measurements').glob('*/q0-0/attempt-*'))
    assert len(attempts) == 1
    preserved = {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in attempts[0].glob('actor-turn-*.json')}
    assert len(preserved) == 2

    execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert len(calls) == (3 if failure == 'actor' else 2)
    assert all(p.read_bytes() == raw and p.stat().st_mtime_ns == mtime for p, (raw, mtime) in preserved.items())
    attempts = list((root / 'measurements').glob('*/q0-0/attempt-*'))
    assert len(attempts) == 2 and all(len(list(p.glob('actor-turn-*.json'))) == 2 for p in attempts)
    receipt = next((root / 'observations').glob('*.json'))
    saved = (receipt.read_bytes(), receipt.stat().st_mtime_ns)
    assert read_json(receipt)['score'] == 1.0

    execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert len(calls) == (3 if failure == 'actor' else 2)  # Completed receipts bypass execution.
    assert (receipt.read_bytes(), receipt.stat().st_mtime_ns) == saved
    assert len(list((root / 'measurements').glob('*/q0-0/attempt-*'))) == 2


def test_actor_failure_after_writing_answer_is_still_unmeasured(tmp_path, monkeypatch):
    config = fixture_config(tmp_path)
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    rows = fixture_questions(1)
    path = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(path), 'sha256': identity(path)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'nonzero-exit'}
    def actor(*args, **kwargs):
        return {'answer': rows[0]['turns'][0]['scoring']['answers'][0], 'trace': '', 'exit_code': 1, 'verdict': {}}
    root = tmp_path / 'receipts'
    with pytest.raises(RuntimeError, match='exited unsuccessfully'):
        execution.measure(payload, run_root=root, progress=lambda value: None, actor=actor)
    assert not list((root / 'observations').glob('*.json'))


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
