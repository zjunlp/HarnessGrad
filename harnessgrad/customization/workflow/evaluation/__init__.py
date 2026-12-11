"""Bind trusted measurements to the exact run, Harness and published data."""
from __future__ import annotations

from contextlib import suppress
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time

from .. import acceptance, evidence, execution, scorers
from ..contracts import (ScoringModelConfigurationError, WorkflowPaused, actor_environment,
                         checkpoint_pause, digest, model_identity, read_json, scoring_model_identity, uses_rubric)
from ..store import atomic


def _models(state, rows, env, *, measuring=True):
    models = {}
    if measuring:
        actual = model_identity(env)['AGENT']
        if actual != state['models']['AGENT']:
            raise ValueError('answer model settings changed since the run started')
        models['AGENT'] = actual
    if uses_rubric(rows):
        grading_models = scoring_model_identity(env)
        if state.get('scoring_models_locked'):
            locked = {role: state['models'][role] for role in ('JUDGE', 'JUDGE_REVIEW')
                      if role in state['models']}
            if grading_models != locked:
                raise ScoringModelConfigurationError('scoring model settings changed after calibration')
        models.update(grading_models)
    return models


def _scope(state, rows):
    required = {item['source'] for row in rows for item in row.get('case', {}).get('inputs', ())}
    sources = [source for source in state['sources'] if source['id'] in required]
    return sources, scorers.used(rows, state.get('scorers', {}))


def _measurement(root, state, side, candidate, env):
    if side not in ('train', 'validation'):
        raise ValueError('evaluation partition must be train or validation')
    rows = state['dataset'][side]
    if not rows:
        raise ValueError(f'publish {side} cases before evaluation')
    candidate = {key: candidate[key] for key in ('path', 'sha256')}
    versions = (Path(root) / 'versions').resolve()
    path = Path(candidate['path'])
    if path.is_symlink() or path.resolve().parent != versions:
        raise ValueError('evaluation requires a prepared Harness snapshot')
    models = _models(state, rows, env)
    sources, scorer_catalog = _scope(state, rows)
    config = state['config']
    payload = {'run_id': state['run_id'], 'config': config, 'models': models,
               'candidate': candidate, 'questions': rows, 'sources': sources,
               'scorers': scorer_catalog, 'sample': 'formal',
               'implementation_sha256': state.get('implementation_sha256')}
    binding = {'run_id': state['run_id'], 'side': side, 'candidate_sha256': candidate['sha256'],
               'dataset_sha256': digest([rows, sources, scorer_catalog]), 'models': models,
               'protocol_sha256': digest([config['protocol'], config['execution'], config['seed']]),
               'implementation_sha256': payload['implementation_sha256']}
    return payload, binding


def measure_spec(root, state, side, candidate, *, env):
    """Return an exact reuse key from trusted receipts and immutable case metadata."""
    return _measurement(root, state, side, candidate, actor_environment(env))[1]


def _run_isolated(root, kind, payload, *, env, pause_requested, progress=None, job_id=None):
    # The actor model bridge applies its route through process-local environment
    # variables. One subprocess per operation prevents cross-job model routing.
    checkpoint_pause(pause_requested)
    root = Path(root).resolve()
    private = root / 'grading' / 'workers'
    private.mkdir(parents=True, exist_ok=True)
    child_env = actor_environment(env)
    child_env['PYTHONPATH'] = str(Path(__file__).resolve().parents[4])
    child_env['PYTHONDONTWRITEBYTECODE'] = '1'
    child_env['HG_REVIEWED_ENVIRONMENT_ONLY'] = '1'
    child_env['HARNESSGRAD_WORK_ROOT'] = str(root / 'runtime')
    with tempfile.TemporaryDirectory(prefix=kind + '-', dir=private) as directory:
        scratch = Path(directory)
        atomic(scratch / 'request.json', payload)
        with (scratch / 'worker.log').open('wb') as log:
            command = [sys.executable, '-m', __name__ + '.worker', str(root), kind, directory, str(os.getpid())]
            if job_id is not None:
                command.append(job_id)
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                env=child_env, start_new_session=True)
            previous = None
            interrupted_at = None
            try:
                while process.poll() is None:
                    if pause_requested is not None and pause_requested() and interrupted_at is None:
                        interrupted_at = time.monotonic()
                        with suppress(ProcessLookupError):
                            os.killpg(process.pid, signal.SIGTERM)
                    if interrupted_at is not None and time.monotonic() > interrupted_at + 5:
                        with suppress(ProcessLookupError):
                            os.killpg(process.pid, signal.SIGKILL)
                        process.wait()
                    if progress is not None:
                        with suppress(FileNotFoundError):
                            receipt = read_json(scratch / 'progress.json')
                            if receipt != previous:
                                progress(receipt)
                                previous = receipt
                    time.sleep(0.1)
                if progress is not None:
                    with suppress(FileNotFoundError):
                        receipt = read_json(scratch / 'progress.json')
                        if receipt != previous:
                            progress(receipt)
            finally:
                if process.poll() is None:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
                    process.wait()
        if not (scratch / 'result.json').is_file():
            if interrupted_at is not None:
                raise WorkflowPaused()
            raise RuntimeError(f'evaluation worker exited without a receipt (status {process.returncode})')
        receipt = read_json(scratch / 'result.json')
        if receipt['status'] == 'paused':
            raise WorkflowPaused()
        if receipt['status'] == 'failed':
            if receipt.get('error_type') == 'ScoringModelConfigurationError':
                raise ScoringModelConfigurationError(receipt['error'], missing=receipt.get('missing', ()))
            error = ValueError(receipt['error'])
            for key, value in receipt.get('details', {}).items():
                setattr(error, key, value)
            raise error
        return receipt['output']


def measure(root, state, side, candidate, *, env, progress=lambda value: None,
            pause_requested=None, actor=None, job_id=None):
    payload, binding = _measurement(root, state, side, candidate, actor_environment(env))
    payload['measurement_guard'] = digest(binding)
    payload['plugin_activation_probe'] = side == 'validation' and (
        candidate['sha256'] != state['current']['sha256'])
    if actor is None:
        result = _run_isolated(root, 'measure', payload, env=env, pause_requested=pause_requested,
                               progress=progress, job_id=job_id)
    else:
        result = execution.measure(payload, run_root=root, progress=progress,
                                   pause_requested=pause_requested, actor=actor)
    summary = acceptance.summary(payload['questions'], result['measurements'],
                                 payload['config']['execution']['trials'])
    return {**result, 'binding': binding, 'models': payload['models'],
            'summary': {name: value for name, value in summary.items() if name != 'per_task'}}


def check_scorers(root, state, rows, *, env, scorer_checks=None, rubric_checks=None,
                  file_checks=None, pause_requested=None, job_id=None):
    sources, scorer_catalog = _scope(state, rows)
    models = _models(state, rows, actor_environment(env), measuring=False)
    payload = {'questions': rows, 'sources': sources, 'scorers': scorer_catalog, 'models': models,
               'execution': state['config']['execution'], 'scorer_checks': scorer_checks or {},
               'rubric_checks': rubric_checks or {}, 'file_checks': file_checks or {},
               'implementation_sha256': state.get('implementation_sha256')}
    result = _run_isolated(root, 'check_scorers', payload, env=env,
                           pause_requested=pause_requested, job_id=job_id)
    return {**result, 'models': models}


def compare(state, baseline_result, candidate_result):
    """Make a paired decision and expose only aggregate/category validation results."""
    baseline, candidate = baseline_result['binding'], candidate_result['binding']
    pairs = ({key: value for key, value in binding.items() if key != 'candidate_sha256'}
             for binding in (baseline, candidate))
    first, second = pairs
    if first != second or first.get('side') != 'validation' or first.get('run_id') != state['run_id']:
        raise ValueError('comparison requires matching validation data, execution and scoring settings')
    if baseline['candidate_sha256'] != state['current']['sha256']:
        raise ValueError('baseline measurement is for a different adopted Harness version')
    if baseline['candidate_sha256'] == candidate['candidate_sha256']:
        raise ValueError('candidate has the same contents as the baseline')
    rows = state['dataset']['validation']
    sources, catalog = _scope(state, rows)
    if first['dataset_sha256'] != digest([rows, sources, catalog]):
        raise ValueError('published validation version changed since measurement')
    config = state['config']
    decision = acceptance.compare(rows, baseline_result['measurements'], candidate_result['measurements'],
                                  trials=config['execution']['trials'], policy=config['acceptance'])
    return {**decision,
            **{side: {key: value for key, value in decision[side].items() if key != 'per_task'}
               for side in ('baseline', 'candidate')}}


def training_feedback(state, result):
    if result['binding']['side'] != 'train':
        raise ValueError('improvement feedback requires training results')
    if result['binding']['candidate_sha256'] != state['current']['sha256']:
        raise ValueError('training results are for a different adopted Harness version')
    rows = state['dataset']['train']
    sources, catalog = _scope(state, rows)
    if result['binding']['dataset_sha256'] != digest([rows, sources, catalog]):
        raise ValueError('published training version changed since measurement')
    return evidence.training_context(rows, result['measurements'])
