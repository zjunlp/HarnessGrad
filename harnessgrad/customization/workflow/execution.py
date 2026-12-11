"""Development cases on HarnessGrad's isolated task executor.

Every case/trial has its own durable receipt. Private references and scorer
programs stay outside the Harness task inputs.
"""
from __future__ import annotations

from collections import Counter
from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

from . import grading, scorers, timeline
from harnessgrad.core.snapshot import collect

from .contracts import UnresolvedReview, WorkflowPaused, checkpoint_pause, digest, encode, identifier, number, read_json
from .data import assert_scoring_protocol, scorer_controls
from .store import atomic
from .runtime_contract import public_task, with_dialogue


class RubricCalibrationError(ValueError):
    """The selected grader could not pass its independently reviewed controls."""

    def __init__(self, message, *, task_id, turn, control, code):
        super().__init__(message)
        self.calibration_issue = {'id': task_id, 'turn': turn, 'control': control, 'code': code}


class AuthoredScorerError(RuntimeError):
    """An authored script failed after the scorer process started."""


class CandidateActivationError(RuntimeError):
    """A supported adapter's common runtime activation did not complete."""

    def __init__(self, diagnostic):
        super().__init__('candidate runtime plugin activation did not complete')
        self.candidate_activation = diagnostic


def command_score(rule, answer, *, timeout, scratch):
    """Run generated scorer code with no host files, network or model credentials."""
    # A scorer is untrusted code even after independent model review.
    with tempfile.TemporaryDirectory(prefix='scorer-', dir=scratch) as directory:
        path = Path(directory)
        (path / 'scorer.py').write_text(rule['code'], encoding='utf-8')
        arguments = [answer, rule['params']] if 'params' in rule else [answer]
        (path / 'arguments.json').write_text(encode(arguments), encoding='utf-8')
        (path / 'check.py').write_text(
            'import json,math\n'
            'scope={}\nexec(compile(open("scorer.py").read(),"scorer.py","exec"),scope)\n'
            'value=scope["score"](*json.load(open("arguments.json")))\n'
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
        with timeline.span('scorer_process', timeout_s=timeout) as event:
            try:
                result = subprocess.run(argv, env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'},
                                        capture_output=True, text=True, encoding='utf-8', errors='strict',
                                        timeout=timeout)
            except subprocess.TimeoutExpired:
                event['code'] = 'scorer_timeout'
                raise
            if result.returncode:
                event.update(code='scorer_exited', exit_code=result.returncode)
                raise AuthoredScorerError('authored scorer failed in its sandbox')
            try:
                score = json.loads(result.stdout)['score']
            except (ValueError, KeyError, TypeError):
                event['code'] = 'invalid_scorer_output'
                raise AuthoredScorerError('authored scorer did not produce one score') from None
            return number(score, 'authored score', maximum=1)


def score_answer(rule, answer, *, execution, scratch, judge=None, question=None, models=None,
                 pause_requested=None):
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
                              scratch=scratch, judge=judge, identity=models,
                              pause_requested=pause_requested)
    elif kind == 'command':
        score = command_score(rule, answer, timeout=execution['verify_timeout_s'], scratch=scratch)
    else:
        raise ValueError('unknown text scoring kind')
    return {'score': score, 'judge_usage': usage}


def check_scorers(rows, *, execution, scratch, rubric_checks=None, models=None, judge=None,
                  file_checks=None, run_root=None, sources=None, scorer_catalog=None,
                  scorer_checks=None, failures=None, implementation=None, pause_requested=None,
                  control_results=None):
    from . import case_files

    checks = []
    source_records = _source_index(sources)
    source_cache = {}
    try:
        for row in rows:
            checkpoint_pause(pause_requested)
            if 'case' in row:
                controls = (file_checks or {}).get(row['id'])
                try:
                    with timeline.span('scorer_calibration', task_id=row['id'], operation='files') as calibration:
                        result = case_files.check_controls(row, controls, root=run_root, sources=source_records,
                            timeout=execution['verify_timeout_s'], source_cache=source_cache,
                            scorer_catalog=scorer_catalog, scratch=scratch, implementation=implementation,
                            pause_requested=pause_requested, control_results=control_results)
                        calibration.update(completed=result['cases'], total=result['cases'])
                    checks.append(result)
                except scorers.ControlMismatch as exc:
                    _control_failure(failures, row['id'], exc)
                continue
            for index, turn in enumerate(row['turns']):
                kind = turn['scoring']['kind']
                if scorer_checks is None and kind in ('exact', 'numeric'):
                    # Direct callers may be calibrating just model or script rules.
                    continue
                checkpoint_pause(pause_requested)
                try:
                    with timeline.span('scorer_calibration', task_id=row['id'], turn=index + 1,
                                       operation=kind) as calibration:
                        count = _check_text_controls(row, index, rubric_checks if kind == 'rubric' else scorer_checks,
                            calibration, execution=execution, scratch=scratch, judge=judge, models=models,
                            scorer_catalog=scorer_catalog, implementation=implementation,
                            pause_requested=pause_requested, control_results=control_results)
                except (scorers.ControlMismatch, AuthoredScorerError, subprocess.TimeoutExpired) as exc:
                    _control_failure(failures, row['id'], exc, turn=index)
                except RubricCalibrationError as exc:
                    issue = exc.calibration_issue
                    if failures is None or issue['code'] not in ('rubric_control_mismatch', 'judge_inconclusive'):
                        raise
                    failures.append({'id': row['id'], 'turn': index, 'control': issue['control'],
                                     'code': issue['code'], 'error': str(exc)})
                else:
                    checks.append({'id': row['id'], 'turn': index, 'cases': count, 'kind': kind})
    except (RubricCalibrationError, WorkflowPaused) as exc:
        exc.calibration_partial = {'checks': checks, 'failures': list(failures or ())}
        raise
    return checks


def _control_failure(failures, task_id, exc, *, turn=None):
    if failures is None:
        raise exc
    code = 'scorer_timeout' if isinstance(exc, subprocess.TimeoutExpired) else 'scorer_control_failed'
    failure = {'id': task_id, 'code': getattr(exc, 'code', code),
               'error': 'scorer control exceeded the verifier deadline' if code == 'scorer_timeout' else str(exc)}
    if turn is not None:
        failure['turn'] = turn
    if control := getattr(exc, 'control', None):
        failure['control'] = control
    failures.append(failure)


def _check_text_controls(row, index, controls, calibration, *, execution, scratch, judge, models,
                         scorer_catalog, implementation, pause_requested, control_results):
    rule = row['turns'][index]['scoring']
    kind = rule['kind']
    declared = (controls or {}).get(row['id'], {}).get(str(index))
    try:
        if kind == 'rubric':
            cases = grading.validate_cases(declared, rule['criteria'], previous_turns=index)
        elif controls is None and kind == 'command' and 'cases' in rule:
            # Standalone callers can run the stored checks for an inline script.
            cases = rule['cases']
        else:
            cases = scorer_controls(declared, binary=kind in ('exact', 'numeric'))
        bound = scorers.bind_text(rule, scorer_catalog)
    except (ValueError, KeyError, TypeError) as exc:
        detail = str(exc) if isinstance(exc, ValueError) else 'invalid reviewed scorer controls or definition'
        raise grading.CalibrationControlIssue(detail, code='control_invalid') from exc
    calibration['total'] = len(cases)
    prompts = [prior['prompt'] for prior in row['turns'][:index + 1]]
    for control, case in enumerate(cases, 1):
        fields = {'task_id': row['id'], 'turn': index + 1, 'control': control, 'operation': kind}
        identity = None if implementation is None else {'implementation': implementation, 'fields': fields,
            'scorer': bound, 'control': case, 'execution': execution}
        if kind == 'rubric':
            if identity is not None:
                identity.update(models=models, prompts=prompts)
            expected = ['met' if value else 'not_met' for value in case['met']]
        else:
            expected = case['score']

        def evaluate():
            if kind == 'rubric':
                return _rubric_control_score(rule, case, prompts, fields, execution=execution,
                                            scratch=scratch, judge=judge, models=models,
                                            pause_requested=pause_requested)
            return score_answer(bound, case['answer'], execution=execution, scratch=scratch)['score']

        def mismatch():
            if kind == 'rubric':
                return RubricCalibrationError('rubric judge failed independently reviewed controls',
                    task_id=row['id'], turn=index + 1, control=control, code='rubric_control_mismatch')
            return grading.CalibrationControlIssue(f'{kind} scorer failed its independently reviewed cases',
                                                   control=control)

        grading.run_control(evaluate, expected=expected, scratch=scratch, identity=identity, total=len(cases),
                            mismatch=mismatch, pause_requested=pause_requested,
                            control_results=control_results, **fields)
        calibration['completed'] = control
    return len(cases)


def _rubric_control_score(rule, case, prompts, fields, *, execution, scratch, judge, models, pause_requested):
    from harnessgrad.improvement.model import EndpointError, ModelReplyError

    dialogue = []
    for prompt, answer in zip(prompts, case.get('previous_answers', [])):
        dialogue.extend([{'role': 'user', 'content': prompt}, {'role': 'assistant', 'content': answer}])
    try:
        actual = score_answer(rule, case['answer'], question=public_task(prompts, dialogue), execution=execution,
                              scratch=scratch, judge=judge, models=models, pause_requested=pause_requested)
    except (OSError, ValueError, RuntimeError) as exc:
        if isinstance(exc, UnresolvedReview):
            code = 'judge_inconclusive'
        elif isinstance(exc, (EndpointError, TimeoutError)):
            code = 'judge_endpoint_failed'
        elif isinstance(exc, ModelReplyError):
            code = 'judge_reply_failed'
        else:
            code = 'judge_request_failed'
        raise RubricCalibrationError('rubric judge request failed during calibration', code=code,
            task_id=fields['task_id'], turn=fields['turn'], control=fields['control']) from exc
    return actual['judgment']['resolved_verdicts']


def private_artifact_paths(run_root):
    """Evaluator artifacts, excluding public Harness workspaces under this root."""
    return tuple(Path(run_root) / name for name in
                 ('state.json', timeline.FILENAME, timeline.INCOMPLETE_MARKER, 'jobs', 'observations',
                  'delivery.json', 'delivery', 'plugin-pins',
                  'validation-versions', 'dataset-versions', 'checkpoints', 'grading', 'research-sources',
                  'case-revisions', 'measurements'))


def measure(payload, *, run_root, progress, actor=None, pause_requested=None):
    from .model_bridge import actor_model_route

    total = len(payload['questions']) * payload['config']['execution']['trials']
    with timeline.span('measurement', total=total) as measurement:
        measurement.update(completed=0, total=total)

        def report(value):
            measurement.update(completed=value['completed'], artifact_id=value['measurement_id'])
            progress(value)

        with actor_model_route(payload['config']) as route:
            try:
                result = _measure(payload, run_root=run_root, progress=report, actor=actor,
                                  pause_requested=pause_requested)
            except WorkflowPaused as exc:
                exc.measurement_partial = {'completed': measurement['completed'], 'total': total}
                if identity := measurement.get('artifact_id'):
                    exc.measurement_partial['measurement_id'] = identity
                raise
            if route:
                result['model_route'] = route
            return result


def _stage_candidate(candidate, repo):
    from eval.ckpt.git_state import init_repo
    from eval.ckpt.source_tree import BUN_GENERATED, PYTHON_BYTECODE, PYTHON_GENERATED, copy_harness, runtime_spec

    source = Path(candidate['path'])
    if source.is_symlink() or (source / 'harness.json').is_symlink():
        raise ValueError('candidate changed before measurement')
    copy_harness(source, repo, symlinks=True)
    staged = collect(repo)
    if digest(staged) != candidate['sha256']:
        # Managed runtimes omit generated paths when staging. If those files were
        # present in the input identity, check the original and its source-only view.
        runtime = runtime_spec(repo)
        if runtime is None:
            raise ValueError('candidate changed before measurement')
        original = collect(source)
        python = runtime['kind'] == 'python'
        ignored = PYTHON_GENERATED if python else BUN_GENERATED
        expected = {name: item for name, item in original.items()
                    if ignored.isdisjoint(Path(name).parts) and not (python and name.endswith(PYTHON_BYTECODE))}
        if digest(original) != candidate['sha256'] or staged != expected:
            raise ValueError('candidate changed before measurement')
    # Verify the captured source before staging adds its Git ignore rules. All
    # actor trials use this same workspace, mounted read-only by the sandbox.
    init_repo(repo)


def _measure(payload, *, run_root, progress, actor=None, pause_requested=None):
    from eval.run.runner import run_one
    actor = run_one if actor is None else actor
    config = payload['config']
    assert_scoring_protocol(payload['questions'], config['protocol'])
    Path(os.environ.get('HARNESSGRAD_WORK_ROOT', str(Path(run_root) / 'runtime'))).mkdir(parents=True, exist_ok=True)
    binding = {key: payload[key] for key in ('candidate', 'questions', 'config', 'models', 'sample')}
    binding['implementation'] = payload.get('implementation_sha256')
    if payload.get('scorers'):
        binding['scorers'] = payload['scorers']
    measurement_id = digest(binding)
    cache = Path(run_root) / 'measurements' / measurement_id
    cache.mkdir(parents=True, exist_ok=True)
    # A worker retry keeps completed observations and turn checkpoints, but never
    # trusts a workspace left behind by an interrupted source copy or Git setup.
    checkpoint_pause(pause_requested)
    staging = Path(run_root) / 'measurement-staging'
    staging.mkdir(mode=0o700, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.harness-', dir=staging) as directory:
        repo = Path(directory) / 'harness'
        with timeline.span('measurement_setup', operation='stage_candidate'):
            _stage_candidate(payload['candidate'], repo)
        return _measure_trials(payload, run_root=run_root, cache=cache, repo=repo, measurement_id=measurement_id,
                               progress=progress, actor=actor, pause_requested=pause_requested)


_MEASUREMENT_ERRORS = (OSError, ValueError, RuntimeError, ImportError, subprocess.SubprocessError)


@contextmanager
def _measurement_phase(phase):
    try:
        yield
    except _MEASUREMENT_ERRORS as exc:
        if not hasattr(exc, 'measurement_phase'):
            exc.measurement_phase = phase
        raise


def _measurement_issue(exc, task_id, trial, phase):
    from harnessgrad.improvement.model import EndpointError, ModelReplyError

    code = getattr(exc, 'measurement_code', None)
    if code is None:
        if isinstance(exc, UnresolvedReview):
            code = 'judge_inconclusive'
        elif isinstance(exc, (TimeoutError, subprocess.TimeoutExpired)):
            code = 'timeout'
        elif isinstance(exc, EndpointError):
            code = 'judge_endpoint_failed'
        elif isinstance(exc, ModelReplyError):
            code = 'judge_reply_failed'
        else:
            code = phase + '_failed'
    issue = {'task_id': task_id, 'trial': trial, 'phase': phase, 'code': code,
             'error_type': type(exc).__name__}
    if turn := getattr(exc, 'measurement_turn', None):
        issue['turn'] = turn
    if status := getattr(exc, 'measurement_http_status', None):
        issue['http_status'] = status
    return issue


def _source_index(sources):
    return {source['id']: source for source in (sources or ())}


def _compile_cases(rows, *, run_root, sources, scorer_catalog=None):
    from . import case_files

    recipes, errors, source_cache = {}, {}, {}
    for row in rows:
        try:
            recipes[row['id']] = case_files.compile_case(row, root=run_root, sources=sources,
                                                         source_cache=source_cache, scorer_catalog=scorer_catalog)
        except _MEASUREMENT_ERRORS as exc:
            errors[row['id']] = exc
    return recipes, errors


_ACTIVATION_CODES = frozenset({'resource_preparation_failed', 'plugin_preparation_failed',
                                'plugin_preparation_timeout', 'plugin_preparation_invalid_receipt',
                                'runtime_unavailable'})


def _probe_candidate_activation(repo, *, actor, launch, limits):
    declaration = read_json(repo / 'harness.json')
    if declaration.get('plugin_activation_probe') is not True:
        timeline.record('candidate_activation', 'skipped', code='adapter_probe_unavailable')
        return
    with timeline.span('candidate_activation', timeout_s=limits['agent_timeout_s']) as event:
        try:
            raw = actor(repo, {'task_id': 'plugin-activation-probe', 'goal': 'Prepare the candidate plugins.',
                              'submission': {'kind': 'text'}}, _plugin_activation_probe=True,
                        verifier={'kind': 'answer', 'expected': None}, setup={'files': []},
                        env={'kind': 'files', **limits}, trial_id='plugin-activation-probe', **launch)
        except _MEASUREMENT_ERRORS as exc:
            event['code'] = 'activation_probe_unmeasured'
            raise CandidateActivationError({'code': event['code'], 'proven': False}) from exc
        activation = None
        trace = raw.get('trace') if isinstance(raw, dict) else None
        for line in trace.splitlines() if isinstance(trace, str) else ():
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if isinstance(record, dict) and isinstance(record.get('codex_plugin_activation'), dict):
                activation = record['codex_plugin_activation']
        if (activation and activation.get('status') == 'ready' and raw.get('exit_code') == 0
                and not (raw.get('invalid') or raw.get('tampered'))):
            return
        code = activation.get('code') if activation and activation.get('status') == 'failed' else None
        proven = isinstance(code, str) and code in _ACTIVATION_CODES
        report = {'code': code if proven else 'activation_probe_unmeasured', 'proven': proven}
        event['code'] = report['code']
        raise CandidateActivationError(report)


def _measure_trials(payload, *, run_root, cache, repo, measurement_id, progress, actor,
                    pause_requested=None):
    from harnessgrad.execution import candidate_runtime

    config, candidate = payload['config'], payload['candidate']
    rows = payload['questions']
    results = {row['id']: [] for row in rows}
    execution = config['execution']
    total = len(rows) * execution['trials']
    complete = 0
    errors = Counter()
    issues = []
    first_error = None
    with timeline.span('measurement_setup', operation='compile_cases', total=len(rows)) as setup:
        recipes, unavailable = _compile_cases(rows, run_root=run_root, sources=_source_index(payload.get('sources')),
                                              scorer_catalog=payload.get('scorers'))
        setup.update(completed=len(recipes), failed=len(unavailable))
        if unavailable:
            setup['status'] = 'partial'
    limits = {'agent_timeout_s': execution['actor_timeout_s'], 'verify_timeout_s': execution['verify_timeout_s']}
    if config['protocol']['network'] == 'none':
        limits['network'] = 'none'
    envs = {row_id: {**recipe['env'], **limits} for row_id, recipe in recipes.items()}
    with timeline.span('measurement_setup', operation='prepare_runtime'):
        runtime = candidate_runtime.prepare(repo, envs=envs,
                                            setups={key: value['setup'] for key, value in recipes.items()}, sandbox=True)
    runtime_id = runtime.get('identity') if runtime else None
    launch = {'sandbox': True, 'timeout_s': execution['actor_timeout_s'],
              'verify_timeout_s': execution['verify_timeout_s'], 'run_id': payload['run_id'],
              'run_seed': config['seed'], 'harness_runtime_identity': runtime_id,
              '_private_paths': private_artifact_paths(run_root)}
    progress({'completed': 0, 'total': total, 'measurement_id': measurement_id})
    checkpoint_pause(pause_requested)
    if payload.get('plugin_activation_probe'):
        _probe_candidate_activation(repo, actor=actor, launch=launch, limits=limits)
    for row in rows:
        row_id = row['id']
        recipe = recipes.get(row_id)
        row_sha256 = digest(row)
        # Independent cases added later must not invalidate completed trials.
        binding = {'candidate': candidate['sha256'], 'question': row_sha256,
                   'execution': execution, 'protocol': config['protocol'], 'models': payload['models'],
                   'sample': payload['sample'], 'implementation': payload.get('implementation_sha256'),
                   'runtime': runtime_id}
        execution_sha256 = None
        if recipe is not None:
            execution_sha256 = digest({'recipe': recipe, 'environment': envs[row_id],
                                       'seed': config['seed'],
                                       'implementation': payload.get('implementation_sha256')})
            binding['case_runtime'] = execution_sha256
        for trial in range(execution['trials']):
            checkpoint_pause(pause_requested)
            key = digest({**binding, 'trial': trial})
            receipt = Path(run_root) / 'observations' / (key + '.json')
            trial_root = cache / (row_id + '-' + str(trial))
            try:
                with timeline.tags(task_id=row_id, trial=trial + 1):
                    with timeline.span('trial', completed=complete, total=total) as event:
                        event['code'] = 'unmeasured'
                        if row_id in unavailable:
                            raise unavailable[row_id]
                        if receipt.exists():
                            stored = read_json(receipt)
                            if stored.get('identity') != key or stored.get('status') != 'scored':
                                raise ValueError('invalid saved measurement receipt')
                            event['status'] = 'reused'
                        else:
                            trial_root.mkdir(exist_ok=True)
                            # Keep every attempt, including completed turns of a failed dialogue.
                            attempt_root = Path(tempfile.mkdtemp(prefix='attempt-', dir=trial_root))
                            outcome = _measure_file_steps(recipe, key, actor=actor, repo=repo,
                                attempt_root=attempt_root, trial_root=trial_root, run_root=run_root,
                                launch=launch, environment=envs[row_id], execution=execution,
                                models=payload['models'], pause_requested=pause_requested)
                            stored = {'identity': key, 'status': 'scored', **outcome,
                                      'candidate_sha256': candidate['sha256'], 'question_sha256': row_sha256,
                                      'trial': trial, 'sample': payload['sample']}
                            if execution_sha256 is not None:
                                stored['execution_sha256'] = execution_sha256
                            atomic(receipt, stored)
                        event.update(code='scored', score=stored['score'], completed=complete + 1)
            except _MEASUREMENT_ERRORS as exc:
                error_type = type(exc).__name__
                phase = getattr(exc, 'measurement_phase', 'case_setup' if row_id in unavailable else 'receipt')
                issue = _measurement_issue(exc, row_id, trial + 1, phase)
                issues.append(issue)
                if first_error is None:
                    first_error = exc
                errors[error_type] += 1
                # Failed observations stay outside the scored receipt cache. In
                # particular, a missing artifact mount cannot turn into a zero.
                trial_root.mkdir(exist_ok=True)
                failure = {'status': 'unmeasured', 'identity': key, **issue}
                atomic(trial_root / 'unmeasured.json', failure)
                continue
            results[row_id].append(stored)
            complete += 1
            progress({'completed': complete, 'total': total, 'measurement_id': measurement_id})
    if first_error is not None:
        first_error.measurement_failures = {'unmeasured': sum(errors.values()), 'error_types': dict(errors)}
        first_error.measurement_issues = issues
        first_error.measurement_partial = {'measurement_id': measurement_id, 'completed': complete, 'total': total}
        first_error.measurement_observations = observation_index(results)
        raise first_error
    return {'measurements': results, 'measurement_id': measurement_id}


def observation_index(measurements):
    """Index existing receipts without copying submissions or private evaluator records."""
    return {case_id: [{key: trial[key] for key in ('identity', 'trial', 'score', 'execution_sha256')
                       if key in trial} for trial in trials]
            for case_id, trials in measurements.items()}


def _check_actor_result(raw, *, failed_delivery=False, outcome=None):
    if outcome is None:
        outcome = _actor_outcome(raw)
    code = outcome.get('code')
    if code == 'actor_timeout':
        raise TimeoutError('actor execution exceeded its deadline')
    if code == 'actor_model_http_error':
        raise RuntimeError(f"actor model request failed (HTTP {outcome['status_code']}); answer is unmeasured")
    if code == 'actor_model_turn_failed':
        raise RuntimeError('actor model turn failed; answer is unmeasured')
    verdict = raw.get('verdict') or {}
    if raw.get('invalid') or raw.get('tampered') or verdict.get('unmeasured'):
        raise RuntimeError('actor execution did not produce a valid measurement: ' +
                           encode(raw.get('invalid') or verdict.get('unmeasured')))
    exit_code = raw.get('exit_code')
    if exit_code in (-9, -15, 124, 137, 143):
        raise RuntimeError('actor execution terminated before normal completion')
    if exit_code not in (None, 0) and not (
            exit_code == 1 and failed_delivery and code == 'file_submission_incomplete'):
        raise RuntimeError('actor process exited unsuccessfully; answer is unmeasured')


def _record_actor(raw, attempt_root, trial_root, index):
    name = f'actor-turn-{index}.json'
    atomic(attempt_root / name, raw)
    # Retain the latest-result location used by existing inspection tools.
    atomic(trial_root / name, raw)


def _record_actor_phase(kind, *, phase=None, status=None, elapsed_s=None, **_):
    if kind == 'phase':
        timeline.record('actor_phase', {'start': 'started', 'done': 'completed', 'failed': 'failed'}[status],
                        operation=phase, elapsed_s=elapsed_s)


def _score_fields(result):
    outcome = result.get('outcome')
    evidence = outcome.get('evidence') if isinstance(outcome, dict) else None
    code = evidence.get('reason') if isinstance(evidence, dict) else outcome
    return {'score': result['score'], **({'code': code} if code else {})}


def _measure_turn(step, task, recipe, key, index, *, actor, repo, attempt_root, trial_root, run_root,
                  launch, environment, execution, models, event, pause_requested):
    from eval.observe import progress as actor_progress

    checkpoint_root = Path(run_root) / 'checkpoints' / key / str(index)
    checkpoint = checkpoint_root / 'turn.json'
    binding = digest({'trial': key, 'turn': index, 'task': task})
    saved = read_json(checkpoint) if checkpoint.exists() else None
    if saved and saved.get('binding') != binding:
        raise ValueError('saved turn belongs to different inputs or dialogue')
    if saved:
        raw = saved['actor']
        outcome = None
        timeline.record('actor', 'reused')
    else:
        checkpoint_pause(pause_requested)
        started = time.monotonic()
        with (_measurement_phase('actor'), timeline.span('actor', timeout_s=execution['actor_timeout_s']) as action):
            reporter = actor_progress.Reporter(_record_actor_phase)
            with actor_progress.reporting(reporter), actor_progress.task_progress(task['task_id']):
                raw = actor(repo, task, setup=recipe['setup'], env=environment, verifier=step['verifier'],
                            trial_id=f'{key}-{index}', **launch)
            outcome = _actor_outcome(raw)
            action.update(outcome)
    _record_actor(raw, attempt_root, trial_root, index)
    if saved and 'scored' in saved:
        result = saved['scored']
        event['status'] = 'reused'
    else:
        if outcome is None:
            outcome = _actor_outcome(raw)
        with (_measurement_phase('submission'), timeline.span('submission') as checked):
            try:
                submission = _verify_delivery(raw, recipe['outputs'], text_answer='scoring' in step, outcome=outcome)
            except _MEASUREMENT_ERRORS as exc:
                if code := outcome.get('code'):
                    checked['code'] = exc.measurement_code = code
                    exc.measurement_phase = 'actor'
                if status := outcome.get('status_code'):
                    checked['status_code'] = exc.measurement_http_status = status
                raise
        if not saved:
            saved = {'binding': binding, 'actor': raw, 'actor_elapsed_s': time.monotonic() - started}
            atomic(checkpoint, saved)
        checkpoint_pause(pause_requested)
        operation = step['scoring']['kind'] if 'scoring' in step else 'files'
        with (_measurement_phase('judge' if operation == 'rubric' else 'scorer'),
              timeline.span('scoring', operation=operation) as score):
            result = _score_file_step(step, task, raw, submission, execution=execution, models=models,
                                      scratch=checkpoint_root, actor_elapsed_s=saved['actor_elapsed_s'],
                                      pause_requested=pause_requested)
            atomic(checkpoint, {**saved, 'scored': result})
            score.update(_score_fields(result))
    event.update(_score_fields(result))
    return result


def _actor_outcome(raw):
    from eval.run.model_failure import terminal_actor_trace, terminal_chat_failure

    if not isinstance(raw, dict):
        return {'status': 'failed', 'code': 'invalid_actor_result'}
    exit_code = raw.get('exit_code')
    stderr = raw.get('stderr')
    captured = raw.get('trial_evidence_output')
    launch_error = captured.get('launch_error') if isinstance(captured, dict) else None
    if ((isinstance(launch_error, dict) and launch_error.get('type') == 'TimeoutExpired') or
            (exit_code == -1 and isinstance(stderr, str) and stderr.startswith('timeout after '))):
        return {'status': 'timeout', 'code': 'actor_timeout', 'exit_code': exit_code}
    terminal = terminal_actor_trace(raw)
    if terminal.get('code') == 'actor_timeout':
        return {'status': 'timeout', **terminal, 'exit_code': exit_code}
    failure = raw.get('invalid')
    http_status = failure.get('http_status') if isinstance(failure, dict) else None
    if type(http_status) is int and 400 <= http_status <= 599:
        return {'status': 'failed', 'code': 'actor_model_http_error', 'status_code': http_status,
                'exit_code': exit_code}
    if terminal.get('code') in ('actor_model_http_error', 'actor_model_turn_failed'):
        return {'status': 'failed', **terminal, 'exit_code': exit_code}
    verdict = raw.get('verdict')
    if failure or raw.get('tampered') or (isinstance(verdict, dict) and verdict.get('unmeasured')):
        return {'status': 'failed', 'code': 'actor_unmeasured', 'exit_code': exit_code}
    if failure := terminal_chat_failure(raw):
        if 'http_status' in failure:
            return {'status': 'failed', 'code': 'actor_model_http_error', 'status_code': failure['http_status'],
                    'exit_code': exit_code}
        return {'status': 'failed', 'code': 'actor_model_turn_failed', 'exit_code': exit_code}
    if exit_code not in (None, 0):
        if terminal.get('code') == 'file_submission_incomplete':
            return {**terminal, 'exit_code': exit_code}
        return {'status': 'failed', 'code': 'actor_exited', 'exit_code': exit_code}
    return {'exit_code': exit_code}


def _measure_file_steps(recipe, key, *, actor, repo, attempt_root, trial_root, run_root,
                        launch, environment, execution, models, pause_requested=None):
    dialogue, results = [], []
    steps = recipe['steps']
    for index, step in enumerate(steps):
        task = with_dialogue(step['task'], dialogue)
        try:
            with (timeline.tags(turn=index + 1), timeline.span('trial_turn', total=len(steps)) as event):
                result = _measure_turn(step, task, recipe, key, index, actor=actor, repo=repo,
                                       attempt_root=attempt_root, trial_root=trial_root, run_root=run_root,
                                       launch=launch, environment=environment, execution=execution,
                                       models=models, event=event, pause_requested=pause_requested)
        except _MEASUREMENT_ERRORS as exc:
            exc.measurement_turn = index + 1
            raise
        if 'scoring' not in step:
            return result
        results.append(result)
        if result.get('outcome') == 'missing_submission':
            for turn in range(index + 2, len(steps) + 1):
                timeline.record('trial_turn', 'skipped', turn=turn, code='prior_turn_missing_submission')
            results.extend({'score': 0.0, 'answer': '', 'outcome': 'not_run'}
                           for _ in steps[index + 1:])
            break
        dialogue += [{'role': 'user', 'content': step['task']['goal']},
                     {'role': 'assistant', 'content': result['answer']}]
    receipt = {'turns': results, 'score': sum(item['score'] for item in results) / len(results)}
    if any(turn.get('operator_text_withheld') for turn in results):
        receipt['operator_text_withheld'] = True
    return receipt


def _verify_delivery(raw, outputs, *, text_answer, outcome=None):
    """Normalize observed delivery from the answer capture or the file verifier."""
    if not isinstance(raw, dict):
        raise ValueError('actor did not return a measurement record')
    verdict = raw.get('verdict') or {}
    if text_answer:
        _check_actor_result(raw, outcome=outcome)
        answer = raw.get('answer')
        captured = raw.get('trial_evidence_output') or {}
        status = (captured.get('answer_status') if captured else
                  (verdict.get('submission') or {}).get('answer_file'))
        blank = status == 'captured' and isinstance(answer, str) and not answer.strip()
        if raw.get('exit_code') == 0 and (status in ('missing', 'empty') or blank):
            return {'answer': '', 'evidence': {'missing_outputs': outputs}}
        if captured and status != 'captured':
            raise RuntimeError('actor did not produce a readable answer; see private execution receipt')
        if not isinstance(answer, str):
            raise RuntimeError('actor response is unavailable')
        return {'answer': answer, 'evidence': {'present_outputs': outputs}}

    evidence = verdict.get('evidence') or {}
    if not isinstance(evidence, dict):
        raise ValueError('case verifier returned invalid evidence')
    output_status = {name: matches
                     for name in ('missing_outputs', 'invalid_outputs')
                     if isinstance(evidence.get(name), list)
                     and (matches := [path for path in outputs if path in evidence[name]])}
    _check_actor_result(raw, failed_delivery=bool(output_status and evidence.get('measured') is True
                                                   and verdict.get('score') == 0), outcome=outcome)
    if evidence.get('measured') is not True:
        raise RuntimeError('case verifier did not establish a measurement')
    score = number(verdict.get('score'), 'case verifier score', maximum=1)
    if output_status and score != 0:
        raise ValueError('incomplete case outputs must be verified as a failure')
    default_reason = 'requirements_met' if score == 1 else 'requirements_not_met'
    reason = ('invalid_outputs' if 'invalid_outputs' in output_status else
              'missing_outputs' if 'missing_outputs' in output_status else default_reason)
    incomplete = {path for paths in output_status.values() for path in paths}
    feedback = {'reason': reason, **output_status,
                'present_outputs': [path for path in outputs if path not in incomplete]}
    if 'checks' in evidence:
        if not isinstance(evidence['checks'], list):
            raise ValueError('file verifier checks must be a list')
        checks = []
        for check in evidence['checks']:
            if (not isinstance(check, dict) or set(check) != {'requirement', 'passed'}
                    or type(check['passed']) is not bool):
                raise ValueError('file verifier check must have a requirement and boolean result')
            checks.append({'requirement': identifier(check['requirement']), 'passed': check['passed']})
        feedback['checks'] = checks
    return {'score': score, 'evidence': feedback}


def _score_file_step(step, task, raw, submission, *, execution, models, scratch, actor_elapsed_s,
                     pause_requested=None):
    if 'scoring' not in step:
        result = {'score': submission['score'], 'outcome': {'kind': 'files', 'evidence': submission['evidence'],
                  'exit_code': raw.get('exit_code'), 'elapsed_s': actor_elapsed_s}}
        return _flag_operator_withholding(result, raw)
    answer = submission['answer']
    started = time.monotonic()
    if submission['evidence'].get('missing_outputs'):
        scored = {'score': 0.0, 'outcome': 'missing_submission'}
    else:
        scored = score_answer(step['scoring'], answer, execution=execution, scratch=scratch,
                              question=task, models=models, pause_requested=pause_requested)
    result = {**scored, 'answer': answer, 'trace': raw.get('trace', ''), 'exit_code': raw.get('exit_code'),
              'elapsed_s': actor_elapsed_s + time.monotonic() - started}
    return _flag_operator_withholding(result, raw)


def _flag_operator_withholding(result, *evidence):
    """Mark sensitive evidence while the actor's temporary route credential is still known."""
    credential = os.environ.get('HG_AGENT_API_KEY')
    if not credential:
        return result

    def contains(value):
        if isinstance(value, str):
            return credential in value
        if isinstance(value, dict):
            return any(contains(key) or contains(item) for key, item in value.items())
        if isinstance(value, (list, tuple)):
            return any(contains(item) for item in value)
        return False

    if contains(result) or contains(evidence):
        result['operator_text_withheld'] = True
    return result
