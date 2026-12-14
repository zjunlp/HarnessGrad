"""Index completed Console runs by their measured checkpoints, independently of the UI."""
from __future__ import annotations

import re

from console.experiments.baselines import measurement
from console.harness import version_library
from console.runs.record_reader import read_curve, read_json


def _points(run, selection):
    if (not re.fullmatch(r'console-[A-Za-z0-9._-]{1,180}', run.name) or run.is_symlink()
            or any(not item.is_file() or item.is_symlink()
                   for item in (run / 'run_meta.json', run / 'curve.jsonl'))):
        raise ValueError('Invalid run location.')
    meta = read_json(run / 'run_meta.json')
    points, status, errors = read_curve(run)
    completion = meta.get('completion') or {}
    budget = selection['rounds']
    if (status != 'ok' or errors or meta.get('run_id') != run.name
            or meta.get('dataset') != selection['dataset']
            or not isinstance(completion, dict) or completion.get('failed_rounds')
            or completion.get('coverage_complete') is False
            or type(budget) is not int or not 0 <= budget <= 20):
        raise ValueError('Incomplete experiment.')
    # Only an explicit, fully measured method stop can shorten the budget.
    # Older complete receipts do not always include the round counters.
    early = completion.get('status') == 'early_stop'
    if early:
        completed = completion.get('completed_rounds')
        if (completion.get('coverage_complete') is not True or completion.get('failed_rounds') != []
                or type(completion.get('requested_rounds')) is not int or completion['requested_rounds'] != budget
                or type(completed) is not int or not 0 <= completed < budget
                or len(points) != completed + 1):
            raise ValueError('Invalid early stop receipt.')
    elif completion.get('status') != 'complete' or len(points) != budget + 1:
        raise ValueError('Incomplete experiment.')
    for n, point in enumerate(points):
        sha = (point.get('identity') or {}).get('harness_sha')
        kept = point.get('kept_round', n)
        if (point.get('run_id') != run.name or type(point.get('round')) is not int
                or (kept is not None and (type(kept) is not int or not 0 <= kept <= n))
                or point['round'] != n or point.get('checkpoint_rejected')
                or point.get('unmeasured') or point.get('startup_failure')
                or (early and (measurement(point)[0] is None or point.get('harness_failed')
                               or point.get('invalid') or point.get('timeouts')))
                or point.get('integrity_status') == 'unknown_interrupted_process'
                or not re.fullmatch(r'(?:[0-9a-f]{40}|[0-9a-f]{64})', str(sha))):
            raise ValueError('Unverified checkpoint.')
    source = meta.get('harness_source') or {}
    if source.get('harness_sha') and points[0]['identity']['harness_sha'] != source['harness_sha']:
        raise ValueError('Initial checkpoint mismatch.')
    return points, source


def _settings(identity):
    # A Harness can provide arbitrary metadata. Only retain numeric controls,
    # never its environment, task data or free-form configuration.
    harness = identity.get('harness_identity')
    config = harness.get('config') if isinstance(harness, dict) else None
    if not isinstance(config, dict):
        return {}
    return {key: config[key] for key in ('max_steps', 'max_output_tokens', 'output_limit',
            'context_chars', 'submit_retries', 'parse_retries', 'finish_nudge_steps', 'repeat_nudge_limit')
            if type(config.get(key)) is int and abs(config[key]) < 2 ** 53}


def publish(state, run, selection, finished_at):
    """Start exactly at the chosen node. A new run never uses the last library leaf."""
    points, source = _points(run, selection)
    harness = selection['harness']
    method = selection.get('method') or 'none'
    first_sha = points[0]['identity']['harness_sha']

    def capture(n, target, key):
        code, result = version_library.register(
            state, {**target, 'source': {'kind': 'round', 'run': run.name, 'round': n}},
            find_run=lambda name: run if name == run.name else None,
            bases=None, candidates=None, allowed_bases=None,
            automatic={'key': key, 'tree': points[n]['identity']['harness_sha'],
                       'method_id': method if n else None})
        if code not in (200, 201):
            raise ValueError('Round unavailable for registration.')
        return result['library'], result['version']

    if harness.startswith('library:'):
        _, node = version_library.resolve(state, harness)
        if (source.get('submission_sha256') != node['source_sha']
                or (source.get('filesystem') or {}).get('sha256') != node['filesystem_sha']):
            raise ValueError('Selected source does not match measured source.')
        _, library, root = harness.split(':')
    else:
        # A new built-in or imported source needs an initial node, not a new
        # evaluation node on every run. The full H0 Git identity pins the tree.
        name = harness.removeprefix('candidate:')
        library, root = capture(0, {'name': f'{name} · {first_sha[:8]}', 'label': 'r0 · ' + name},
                                f'root:{harness}:{first_sha}')

    nodes = {0: root}
    checkpoints = {first_sha: root}
    parent = 0
    entries = []
    method_label = {'noop': 'No-op', 'raise_step_cap': 'Raise step cap',
                    'sica_ci': 'SICA', 'llm_improver': 'LLM Improver'}.get(method, method.removeprefix('custom:'))
    for n, point in enumerate(points):
        identity = point['identity']
        sha = identity['harness_sha']
        if sha not in checkpoints:
            label = f'{method_label[:54]} · r{n} · {run.name[-6:]}'
            _, node = capture(n, {'library': library, 'parent': nodes[parent], 'label': label},
                              f'round:{run.name}:{n}')
            checkpoints[sha] = node
        nodes[n] = checkpoints[sha]
        kept = point.get('kept_round', n)
        parent = n if kept is None else kept
        # A borrowed round 0 already has a measurement under its donor run.
        if n == 0 and (selection.get('baseline_run') or point.get('shared_from')):
            continue
        score, tasks = measurement(point)
        entries.append({'node': nodes[n], 'round': n, 'at': int(finished_at * 1000),
                        'score': score, 'tasks': len(tasks), 'dataset': selection['dataset'],
                        'method': method_label if n else None, 'method_id': method if n else None, 'checkpoint': sha,
                        'side': str(point.get('side') or '')[:24],
                        'sampling': str((point.get('sampling') or {}).get('policy') or '')[:48],
                        'improver': selection.get('improver') if n else None,
                        'improver_model': str(identity.get('method_model') or '')[:120] if n else None,
                        'settings': _settings(identity),
                        'model': str(identity.get('agent_model') or '')[:120],
                        'backend': str(identity.get('agent_backend') or '')[:40],
                        'jobs': identity.get('jobs'), 'trials': identity.get('trials'),
                        'cached': point.get('n_cached', 0)})
    version_library.save_scores(state, library, run.name, entries)
    return {'status': 'saved', 'library': library, 'version': nodes[len(points) - 1]}
