"""Dynamic authored QA on HarnessGrad's isolated task executor.

Every question/trial has its own durable receipt. No registry lookup or benchmark
discovery occurs. Gold and authored scorer programs never enter actor task inputs.
"""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from . import agents, grading
from .artifacts import identity
from .contracts import digest, encode, number, read_json
from .data import assert_scoring_protocol
from .store import atomic
from .runtime_contract import public_task


def command_score(rule, answer, *, timeout, scratch):
    """Run generated scorer code with no host files, network or model credentials."""
    # A scorer is untrusted code even after independent model review.
    with tempfile.TemporaryDirectory(prefix='scorer-', dir=scratch) as directory:
        path = Path(directory)
        (path / 'scorer.py').write_text(rule['code'], encoding='utf-8')
        (path / 'answer.json').write_text(encode(answer), encoding='utf-8')
        (path / 'check.py').write_text(
            'import json,math\n'
            'scope={}\nexec(compile(open("scorer.py").read(),"scorer.py","exec"),scope)\n'
            'value=scope["score"](json.load(open("answer.json")))\n'
            'assert type(value) in (int,float) and math.isfinite(value) and 0<=value<=1\n'
            'print(json.dumps({"score":value}))\n', encoding='utf-8')
        binary = shutil.which('bwrap')
        if not binary:
            raise RuntimeError('bubblewrap is required for authored scorer code')
        argv = [binary, '--die-with-parent', '--unshare-all', '--new-session',
                '--ro-bind', '/usr', '/usr', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp']
        for name in ('/bin', '/lib', '/lib64'):
            if Path(name).is_symlink():
                argv += ['--symlink', os.readlink(name), name]
            elif Path(name).is_dir():
                argv += ['--ro-bind', name, name]
        argv += ['--ro-bind', str(path), '/work', '--chdir', '/work',
                 '/usr/bin/python3', '-I', '-B', 'check.py']
        result = subprocess.run(argv, env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'},
                                capture_output=True, text=True, timeout=timeout)
        if result.returncode:
            raise RuntimeError('authored scorer failed in its sandbox')
        try:
            score = json.loads(result.stdout)['score']
        except (ValueError, KeyError, TypeError):
            raise ValueError('authored scorer did not produce one score') from None
        return number(score, 'authored score', maximum=1)


def score_answer(rule, answer, *, execution, scratch, judge=None, question=None, models=None):
    kind = rule['kind']
    usage = None
    if kind == 'exact':
        normalize = str.strip if rule['case_sensitive'] else lambda value: value.strip().casefold()
        score = float(normalize(answer) in {normalize(value) for value in rule['answers']})
    elif kind == 'numeric':
        try:
            value = float(answer.strip())
        except ValueError:
            value = float('nan')
        score = float(math.isfinite(value) and math.isclose(value, rule['value'],
                      rel_tol=rule['relative_tolerance'], abs_tol=rule['absolute_tolerance']))
    elif kind == 'rubric':
        return grading.assess(rule, answer, question=question, execution=execution,
                              scratch=scratch, judge=judge or agents.invoke, identity=models)
    else:
        score = command_score(rule, answer, timeout=execution['verify_timeout_s'], scratch=scratch)
    return {'score': score, 'judge_usage': usage}


def check_scorers(rows, *, execution, scratch, rubric_checks=None, models=None, judge=None):
    checks = []
    for row in rows:
        for index, turn in enumerate(row['turns']):
            rule = turn['scoring']
            if rule['kind'] == 'rubric':
                cases = grading.validate_cases((rubric_checks or {}).get(row['id'], {}).get(str(index)),
                                               rule['criteria'], previous_turns=index)
                prompts = [prior['prompt'] for prior in row['turns'][:index + 1]]
                for case in cases:
                    dialogue = []
                    for prompt, answer in zip(prompts, case.get('previous_answers', [])):
                        dialogue.extend([{'role': 'user', 'content': prompt},
                                         {'role': 'assistant', 'content': answer}])
                    actual = score_answer(rule, case['answer'], question=public_task(prompts, dialogue),
                                          execution=execution, scratch=scratch, judge=judge, models=models)
                    expected = ['met' if value else 'not_met' for value in case['met']]
                    if actual['judgment']['resolved_verdicts'] != expected:
                        raise ValueError('rubric judge failed independently reviewed controls')
                checks.append({'id': row['id'], 'turn': index, 'cases': len(cases), 'kind': 'rubric'})
                continue
            if rule['kind'] != 'command':
                continue
            for case in rule['cases']:
                actual = command_score(rule, case['answer'], timeout=execution['verify_timeout_s'], scratch=scratch)
                if actual != case['score']:
                    raise ValueError('authored scorer failed its independently reviewed cases')
            checks.append({'id': row['id'], 'turn': index, 'cases': len(rule['cases'])})
    return checks


def private_artifact_paths(run_root):
    """Evaluator artifacts, excluding public Harness workspaces under this root."""
    return tuple(Path(run_root) / name for name in
                 ('state.json', 'jobs', 'observations', 'delivery.json', 'delivery', 'plugin-pins',
                  'imports', 'validation-versions', 'checkpoints', 'relations', 'grading', 'reports', 'report.json'))


def measure(payload, *, run_root, progress, actor=None):
    from .model_bridge import actor_model_route
    from eval.run.runner import run_one
    selected_actor = run_one if actor is None else actor
    credential = payload['config']['data'].get('retrieval', {}).get('embedding', {}).get('api_key_env')

    def protected_actor(*args, **kwargs):
        # Custom credential names are not covered by the native prefix filter.
        private_key = os.environ.pop(credential, None) if credential and credential != 'HG_AGENT_API_KEY' else None
        try:
            return selected_actor(*args, **kwargs)
        finally:
            if private_key is not None:
                os.environ[credential] = private_key

    with actor_model_route(payload['config']) as route:
        result = _measure(payload, run_root=run_root, progress=progress, actor=protected_actor)
        if route:
            result['model_route'] = route
        return result


def _measure(payload, *, run_root, progress, actor=None):
    from eval.ckpt.git_state import stage_workspace
    from eval.run.runner import run_one
    from harnessgrad.execution import candidate_runtime
    actor = run_one if actor is None else actor
    config = payload['config']
    assert_scoring_protocol(payload['questions'], config['protocol'])
    Path(os.environ.get('HARNESSGRAD_WORK_ROOT', str(Path(run_root) / 'runtime'))).mkdir(parents=True, exist_ok=True)
    candidate = payload['candidate']
    if identity(candidate['path']) != candidate['sha256']:
        raise ValueError('candidate changed before measurement')
    rows, results = payload['questions'], {}
    execution = config['execution']
    measurement_id = digest({key: payload[key] for key in
                             ('candidate', 'questions', 'config', 'models', 'sample')} |
                            {'implementation': payload.get('implementation_sha256')})
    cache = Path(run_root) / 'measurements' / measurement_id
    cache.mkdir(parents=True, exist_ok=True)
    total = len(rows) * execution['trials']
    complete = 0
    repo = cache / 'harness'
    if not repo.exists():
        stage_workspace(Path(candidate['path']), repo)
    environment = {'kind': 'files', 'agent_timeout_s': execution['actor_timeout_s'],
                   'verify_timeout_s': execution['verify_timeout_s']}
    if config['protocol']['network'] == 'none':
        environment['network'] = 'none'
    runtime = candidate_runtime.prepare(repo, envs={row['id']: environment for row in rows}, sandbox=True)
    runtime_id = runtime.get('identity') if runtime else None
    progress({'completed': 0, 'total': total, 'measurement_id': measurement_id})
    for row in rows:
        results[row['id']] = []
        for trial in range(execution['trials']):
            # Key excludes other questions: adding independent training tasks can
            # reuse original trials without counting them as new observations.
            key = digest({'candidate': candidate['sha256'], 'question': row,
                          'execution': execution, 'protocol': config['protocol'],
                          'models': payload['models'], 'sample': payload['sample'], 'trial': trial,
                          'implementation': payload.get('implementation_sha256'), 'runtime': runtime_id})
            receipt = Path(run_root) / 'observations' / (key + '.json')
            if receipt.exists():
                stored = read_json(receipt)
                if stored.get('identity') != key or stored.get('status') != 'scored':
                    raise ValueError('invalid saved measurement receipt')
                results[row['id']].append(stored)
                complete += 1
                progress({'completed': complete, 'total': total, 'measurement_id': measurement_id})
                continue
            trial_root = cache / (row['id'] + '-' + str(trial))
            trial_root.mkdir(exist_ok=True)
            # A retry can reach the same question after actor or scorer failure.
            # Preserve every attempt, including earlier turns of failed dialogues.
            attempt_root = Path(tempfile.mkdtemp(prefix='attempt-', dir=trial_root))
            dialogue, turn_results = [], []
            for turn_index, turn in enumerate(row['turns']):
                task = public_task([item['prompt'] for item in row['turns'][:turn_index + 1]], dialogue)
                started = time.monotonic()
                checkpoint_root = Path(run_root) / 'checkpoints' / key / str(turn_index)
                checkpoint = checkpoint_root / 'turn.json'
                binding = digest({'trial': key, 'turn': turn_index, 'task': task})
                saved = read_json(checkpoint) if checkpoint.exists() else None
                if saved and saved.get('binding') != binding:
                    raise ValueError('saved turn belongs to different inputs or dialogue')
                raw = saved['actor'] if saved else actor(repo, task, sandbox=True, setup={'files': []},
                            # Execution only; trusted scoring below has custody of gold.
                            verifier={'kind': 'answer', 'expected': None, 'trial_evidence': {'version': 1}}, env=environment,
                            timeout_s=execution['actor_timeout_s'],
                            verify_timeout_s=execution['verify_timeout_s'],
                            run_id=payload['run_id'], run_seed=config['seed'],
                            trial_id=key + '-' + str(turn_index),
                            harness_runtime_identity=runtime_id,
                            _private_paths=(
                                *private_artifact_paths(run_root),
                                Path(run_root) / 'final-test',
                                *(Path(item['path']) for item in config['data'].get('imports', [])),
                                *(Path(path) for path in payload.get('private_paths', []))))
                atomic(attempt_root / f'actor-turn-{turn_index}.json', raw)
                # Retain the existing latest-result location for inspection tools.
                atomic(trial_root / f'actor-turn-{turn_index}.json', raw)
                if raw.get('invalid') or raw.get('tampered') or raw.get('verdict', {}).get('unmeasured'):
                    raise RuntimeError('actor execution did not produce a valid measurement: ' +
                                       encode(raw.get('invalid') or raw.get('verdict', {}).get('unmeasured')))
                verdict = raw.get('verdict', {})
                submission = verdict.get('submission', {})
                captured = raw.get('trial_evidence_output', {})
                if raw.get('exit_code') in (-9, -15, 124, 137, 143):
                    raise RuntimeError('actor execution terminated before normal completion')
                if raw.get('exit_code') not in (None, 0):
                    statuses = set()
                    for line in raw.get('trace', '').splitlines():
                        try:
                            event = json.loads(line)
                            status = event.get('model_response', {}).get('status')
                            if type(status) is int and 100 <= status <= 599:
                                statuses.add(status)
                        except (ValueError, AttributeError):
                            continue
                    # Preserve useful transport diagnostics without forwarding
                    # provider bodies, credentials or adding any retry policy.
                    raise RuntimeError('actor process exited unsuccessfully; answer is unmeasured; '
                                       f'recorded model HTTP statuses: {sorted(statuses)}')
                if submission.get('answer_file') == 'missing':
                    raise RuntimeError('actor did not submit an answer')
                if captured and captured.get('answer_status') != 'captured':
                    raise RuntimeError('actor did not produce a readable answer; see private execution receipt')
                answer = raw.get('answer')
                if not isinstance(answer, str):
                    raise RuntimeError('actor response is unavailable')
                if not saved:
                    saved = {'binding': binding, 'actor': raw, 'actor_elapsed_s': time.monotonic() - started}
                    atomic(checkpoint, saved)
                if 'scored' in saved:
                    turn_result = saved['scored']
                else:
                    scoring_started = time.monotonic()
                    scored = score_answer(turn['scoring'], answer, execution=execution, scratch=checkpoint_root,
                                          question=task, models=payload['models'])
                    turn_result = {**scored, 'answer': answer, 'trace': raw.get('trace', ''),
                                   'exit_code': raw.get('exit_code'),
                                   'elapsed_s': saved['actor_elapsed_s'] + time.monotonic() - scoring_started}
                    atomic(checkpoint, {**saved, 'scored': turn_result})
                dialogue += [{'role': 'user', 'content': turn['prompt']},
                             {'role': 'assistant', 'content': answer}]
                turn_results.append(turn_result)
            if identity(candidate['path']) != candidate['sha256']:
                raise ValueError('candidate changed during measurement')
            stored = {'identity': key, 'status': 'scored', 'turns': turn_results,
                      'score': sum(item['score'] for item in turn_results) / len(turn_results),
                      'candidate_sha256': candidate['sha256'], 'question_sha256': digest(row),
                      'trial': trial, 'sample': payload['sample']}
            atomic(receipt, stored)
            results[row['id']].append(stored)
            complete += 1
            progress({'completed': complete, 'total': total, 'measurement_id': measurement_id})
    return {'measurements': results, 'measurement_id': measurement_id}
