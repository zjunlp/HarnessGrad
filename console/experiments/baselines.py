"""Receipts for baseline-only Console evaluations and their manual continuations."""
from __future__ import annotations

import hashlib
import json
import re

from console.common.settings import display_base_url
from console.experiments.launch_logs import receipt
from console.runs.record_reader import as_num, read_curve, read_json


class BaselineRefused(ValueError):
    pass


def _receipt(directory, run_id):
    if not isinstance(run_id, str) or not re.fullmatch(r'console-[A-Za-z0-9._-]{1,180}', run_id):
        raise BaselineRefused("Invalid baseline run ID.")
    return directory / (run_id + '.baseline.json')


def binding(form, env, paths, argv, installation):
    def argument(flag):
        return argv[argv.index(flag) + 1] if flag in argv else ''

    endpoint = env.get('HG_AGENT_BASE_URL') or ''
    source = argument('--expected-harness-sha256')
    if not source:
        from harnessgrad.execution.harness_validation import source_identity
        source = source_identity(paths.platform / 'base_harness' / form['harness'])['submission_sha256']
    config = {key: form.get(key) or '' for key in ('dataset', 'harness', 'harness_mode', 'harness_version')}
    if installation:
        config['harness_mode'] = installation['mode']
    config.update(sampling=form.get('sampling') or 'all', jobs=int(form['jobs']), trials=int(form['trials']),
                  task_backend=env['HG_AGENT_BACKEND'], task_model=env['HG_AGENT_MODEL'],
                  task_base_url=display_base_url(endpoint))
    if form.get('task_source') in ('url', 'vllm'):
        config['task_source'] = form['task_source']
        if form['task_source'] == 'vllm':
            config['task_service_id'] = form['task_service_id']
    return {'config': config, 'source': source, 'filesystem': argument('--expected-harness-filesystem-sha256'),
            'installation': (installation or {}).get('sha256'), 'version': (installation or {}).get('version'),
            'wire': env.get('HG_AGENT_OPENCODE_WIRE') or '', 'endpoint_sha256': hashlib.sha256(endpoint.encode()).hexdigest()}


def save(paths, run_id, record):
    with _receipt(paths.launch_dir, run_id).open('x', encoding='utf-8') as out:
        json.dump(record, out)


def recorded(directory, run_id):
    try:
        path = _receipt(directory, run_id)
    except BaselineRefused:
        return False
    return not path.is_symlink() and path.is_file()


def _record(paths, run_id):
    path = _receipt(paths.launch_dir, run_id)
    if path.is_symlink() or not path.is_file():
        raise BaselineRefused("Baseline receipt unavailable. Run the evaluation again.")
    record = read_json(path)
    if not isinstance(record.get('config'), dict) or not re.fullmatch('[a-f0-9]{64}', str(record.get('source'))):
        raise BaselineRefused("Invalid baseline receipt. Run the evaluation again.")
    return record


def result(paths, run_id):
    return _result(paths, run_id, _record(paths, run_id))


def _result(paths, run_id, record):
    run = paths.runs / run_id
    curve = run / 'curve.jsonl'
    if run.is_symlink() or curve.is_symlink() or (curve.exists() and not curve.is_file()):
        raise BaselineRefused("Invalid baseline location.")
    exit_record = receipt(run_id, paths.launch_dir, 'exit') or {}
    code = exit_record.get('exit_code')
    if type(code) is not int:
        code = None
    status = 'running' if code is None else 'failed' if code else 'incomplete'
    result = {'config': record['config'], 'version': record.get('version') or record['source'][:12],
              'status': status, 'score': None, 'tasks': {}}
    if 'versioning' in exit_record:
        result['versioning'] = exit_record['versioning']
    if code is None:
        return result
    points, _, errors = read_curve(run)
    if len(points) != 1 or errors or points[0].get('round') != 0:
        return result
    score, tasks = measurement(points[0])
    result.update(score=score, tasks=tasks)
    if score is not None and code == 0:
        result['status'] = 'ready'
    return result


def measurement(point):
    """Only complete, platform-measured task sets carry a numeric score."""
    if (point.get('measured_by_platform') is not True or not isinstance(point.get('sampling'), dict)
            or point.get('startup_failure') or point.get('checkpoint_rejected') or point.get('unmeasured')
            or point.get('integrity_status') == 'unknown_interrupted_process'):
        return None, {}
    scores = point.get('per_task')
    ids = point['sampling'].get('task_ids')
    if not isinstance(scores, dict) or not isinstance(ids, list):
        return None, {}
    tasks = {task: as_num(scores.get(task)) for task in ids if isinstance(task, str)}
    score = as_num(point.get('score'))
    if (tasks and len(tasks) == len(ids) == point.get('n_scored') and set(scores) == set(tasks)
            and all(v is not None for v in tasks.values())
            and score is not None and not point.get('n_invalid') and not point.get('n_timeout')):
        return score, tasks
    return None, tasks


def require_compatible(paths, run_id, current):
    record = _record(paths, run_id)
    # Older clients could omit the mode. The installation digest already
    # binds the actual mode, so only compare like-for-like installations.
    if (record['config'].get('harness_mode') == '' and record.get('installation')
            and record['installation'] == current.get('installation')):
        current = {**current, 'config': {**current['config'], 'harness_mode': ''}}
    if record != current:
        raise BaselineRefused("Evaluation settings or Harness version changed. Run a new baseline.")
    if _result(paths, run_id, record)['status'] != 'ready':
        raise BaselineRefused("A successfully measured baseline is required.")
