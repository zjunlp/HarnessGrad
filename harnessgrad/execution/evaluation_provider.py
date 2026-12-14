"""Public candidate evaluation protocol; providers own benchmark execution and grading."""
from __future__ import annotations

import importlib
import json
import math
import os
from pathlib import Path
import re
import shutil

CATALOG_SCHEMA = 'harnessgrad.evaluation-catalog/1'
RESULT_SCHEMA = 'harnessgrad.evaluation-result/1'
CANDIDATE_SCHEMA = 'harnessgrad.evaluation-candidate/1'


def _json_copy(value):
    return json.loads(json.dumps(value, allow_nan=False))


def provider_module(name):
    if (not re.fullmatch(r'[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*', name)
            or name.split('.')[0] in {'methods', 'base_harness'}):
        raise ValueError('evaluation provider must be a trusted plugin, not an RSI method or candidate')
    return name


def open_provider(factory, options):
    module, separator, name = factory.partition(':')
    if not separator or not module or not name:
        raise ValueError('evaluation provider must be MODULE:FACTORY')
    provider = getattr(importlib.import_module(provider_module(module)), name)(_json_copy(options))
    if any(not callable(getattr(provider, name, None))
           for name in ('catalog', 'evaluate', 'cancel', 'close')):
        raise ValueError('evaluation provider requires catalog, evaluate, cancel and close')
    return provider


def validate_catalog(value):
    value = _json_copy(value)
    if value.get('schema') != CATALOG_SCHEMA:
        raise ValueError('unsupported evaluation catalog schema')
    benchmark = value.get('benchmark')
    if not isinstance(benchmark, dict) or not all(
            isinstance(benchmark.get(k), str) and benchmark[k] for k in ('id', 'revision')):
        raise ValueError('catalog requires benchmark id and revision')
    metric = value.get('metric')
    if (not isinstance(metric, dict) or not isinstance(metric.get('name'), str)
            or metric.get('direction') not in ('maximize', 'minimize')):
        raise ValueError('catalog requires a named benchmark metric and direction')
    tasks = value.get('tasks')
    if not isinstance(tasks, list) or not tasks:
        raise ValueError('catalog requires public tasks')
    ids = [t.get('task_id') if isinstance(t, dict) else None for t in tasks]
    if any(not isinstance(t, str) or not t for t in ids) or len(ids) != len(set(ids)):
        raise ValueError('catalog task IDs must be unique nonempty strings')
    for task in tasks:
        if set(task) - {'task_id', 'goal', 'metadata'}:
            raise ValueError('catalog tasks expose only task_id, goal and public metadata')
    return value


def agent_configuration(environment=None):
    """Export effective Agent settings, with credential names instead of values."""
    from harnessgrad.config import describe
    source = dict(os.environ if environment is None else environment)
    fields = {r['variable']: r['secret'] for r in describe()
              if r['variable'].startswith('HG_AGENT_')}
    for name in source:
        if name.startswith('HG_AGENT_'):
            fields.setdefault(name, bool(re.search(
                r'(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?)(?:_|$)', name)))
    return {'env': {k: source.get(k) for k, secret in fields.items() if not secret},
            'credential_env': {k: k for k, secret in fields.items() if secret and source.get(k)}}


def export_candidate(repo, destination):
    """Freeze source before submission; execution adapters must admit its runtime."""
    from eval.ckpt.source_tree import copy_harness
    from harnessgrad.execution.harness_validation import source_identity
    destination = Path(destination)
    if destination.exists():
        raise ValueError('candidate export destination already exists')
    copy_harness(Path(repo), destination)
    for name in ('.git', '_harnessgrad', '.state', '.opencode-state'):
        path = destination / name
        if path.is_dir():
            shutil.rmtree(path)
        elif path.exists() or path.is_symlink():
            path.unlink()
    manifest = json.loads((destination / 'harness.json').read_text())
    entry = manifest.get('entrypoint')
    if (not isinstance(entry, str) or not entry.endswith('.py')
            or not (destination / entry).resolve().is_relative_to(destination.resolve())
            or not (destination / entry).is_file()):
        raise ValueError('external evaluation currently requires a local Python entrypoint')
    if manifest.get('runtime_paths') or manifest.get('external_adapter'):
        raise ValueError('external runtime paths and Agent CLI wrappers are not supported by this provider protocol version')
    runtime = manifest.get('runtime')
    if runtime is not None and (not isinstance(runtime, dict) or runtime.get('kind') != 'python'):
        raise ValueError('external evaluation currently supports Python candidate runtimes only')
    if runtime is not None:
        # The executor must install this owned lockfile before solving. HG does not
        # prepare an interpreter, overlay, native sandbox or benchmark environment.
        requirements = runtime.get('requirements')
        if (not isinstance(requirements, str)
                or not (destination / requirements).resolve().is_relative_to(destination.resolve())
                or not (destination / requirements).is_file()):
            raise ValueError('Python candidate runtime requires an owned requirements lockfile')
    return {'schema': CANDIDATE_SCHEMA, 'source': str(destination.resolve()),
            'digest': source_identity(destination)['submission_sha256'],
            'entrypoint': entry, 'argv': ['{python}', '{candidate}/' + entry,
                                        '--task', '{task}', '--workdir', '{workdir}'],
            'runtime': runtime, 'install': manifest.get('install'),
            'configuration': agent_configuration()}


def validate_result(value, *, catalog, candidate, task_ids, trials):
    value = _json_copy(value)
    if (value.get('schema') != RESULT_SCHEMA or value.get('benchmark') != catalog['benchmark']
            or value.get('candidate_digest') != candidate['digest']):
        raise ValueError('evaluation result identity mismatch')
    if value.get('cleanup', {}).get('complete') is not True:
        raise ValueError('evaluation cleanup is not confirmed')
    measurement = value.get('measurement')
    aggregate = value.get('aggregate')
    validity = value.get('validity')
    if not isinstance(validity, dict) or type(validity.get('valid')) is not bool:
        raise ValueError('evaluation result requires explicit validity')
    if not isinstance(measurement, dict) or not isinstance(aggregate, dict):
        raise ValueError('evaluation result requires measurement and benchmark aggregate')
    if aggregate.get('metric') != catalog['metric']:
        raise ValueError('benchmark metric changed')
    per_task = measurement.get('per_task')
    if not isinstance(per_task, dict) or set(per_task) - set(task_ids):
        raise ValueError('evaluation returned unexpected task IDs')
    if measurement.get('trials') != trials:
        raise ValueError('evaluation trial count mismatch')
    def number(value):
        return type(value) in (int, float) and math.isfinite(value)
    if any(not number(score) for score in per_task.values()):
        raise ValueError('per-task scores must be finite benchmark values')
    if validity['valid']:
        if value.get('execution', {}).get('status') != 'succeeded':
            raise ValueError('valid evaluation requires successful execution')
        if set(per_task) != set(task_ids) or not number(aggregate.get('value')):
            raise ValueError('valid evaluation must cover all selected tasks and have a benchmark score')
    elif aggregate.get('value') is not None:
        raise ValueError('invalid evaluation cannot publish a benchmark aggregate')
    for key in ('traces', 'verdicts', 'trial_traces', 'trial_verdicts'):
        values = measurement.get(key, {})
        if not isinstance(values, dict) or set(values) - set(task_ids):
            raise ValueError('unexpected task feedback')
    return value


class Measurement:
    """Project provider evidence into the existing RSI method feedback contract."""
    def __init__(self, provider, catalog, run_dir, *, dataset, side, jobs):
        self.provider, self.catalog, self.run_dir = provider, catalog, Path(run_dir)
        self.dataset, self.side, self.jobs = dataset, side, jobs

    def __call__(self, repo, tasks, scorable=None, cache=None, **options):
        task_ids = [task['task_id'] for task in tasks]
        round_no, trials = options.get('round_no', 0), options.get('trials', 1)
        root = self.run_dir / 'evaluations' / f'round-{round_no}'
        root.mkdir(parents=True, exist_ok=False)
        candidate = export_candidate(repo, root / 'candidate')
        context = {'run_id': options.get('run_id', self.run_dir.name), 'round': round_no,
                   'seed': options.get('run_seed', ''), 'side': self.side,
                   'dataset': self.dataset, 'jobs': self.jobs,
                   'artifacts_dir': str(root.resolve())}
        result = validate_result(self.provider.evaluate(candidate, task_ids, trials, context),
            catalog=self.catalog, candidate=candidate, task_ids=task_ids, trials=trials)
        (root / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
        projected = dict(result['measurement'])
        projected.setdefault('traces', {})
        projected.setdefault('verdicts', {})
        projected['benchmark_evaluation'] = {k: v for k, v in result.items() if k != 'measurement'}
        if not result['validity']['valid']:
            projected['invalid'] = projected.get('invalid') or {tid: result['validity'] for tid in task_ids}
        return projected
