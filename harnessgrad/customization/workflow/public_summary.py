"""Small, content-free view of a durable workflow state."""

from __future__ import annotations

import math
import re

from .contracts import digest, identifier


SUMMARY_FILE = 'jobs/.workflow-summary.json'
STAGES = frozenset('''accept analyze apply_plugin_proposal build check_scorers diagnostic difficulty_calibration
    edit frozen helper import incomplete main_blocked plan plan_data publish
    publish_imports review_finish review_mapping scoring_blocked sources train
    validate_candidate validate_current verify verify_trial'''.split())
OPERATIONS = STAGES | {'agent', 'measure', 'map_import', 'retry_reference'}
DATA_SPLITS = ('train', 'validation')


def state_revision(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return [info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns]


def revision_label(revision):
    return str(revision[-2]) if revision else 'initializing'


def count(value):
    return value if type(value) is int and value >= 0 else None


def metric(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def _score(report):
    return {'score': metric(report.get('score')), 'count': count(report.get('count'))}


def validation(state):
    if not state.get('validation_measurements'):
        return None
    version = state.get('validation_version')
    phase = state.get('phase')
    current = (state.get('current') or {}).get('sha256')
    for event in reversed(state.get('events', [])):
        if event.get('kind') == 'acceptance' and event.get('validation_version') == version:
            decision = event.get('decision', {})
            if event.get('candidate') == current and decision.get('adopted') is True:
                return _score(decision['candidate'])
        if event.get('kind') == 'baseline_measured' and event.get('phase') == phase:
            report = event.get('validation', {})
            if report.get('version') == version and report.get('score') is not None:
                return _score(report)
    # Older or independently rebuilt runs may lack the matching aggregate.
    from .acceptance import summary

    rows = state['dataset']['validation']
    if version and digest(rows) != version['sha256']:
        raise ValueError('validation data changed')
    return _score(summary(rows, state['validation_measurements'], state['config']['execution']['trials']))


def build(state):
    stage = state.get('stage')
    base = state.get('base_harness') or {}
    try:
        base_name = identifier(base.get('name'))
    except ValueError:
        base_name = None
    failure = state.get('failed_operation') or {}
    operation = failure.get('stage') or failure.get('awaiting')
    has_issue = bool(state.get('error'))
    history = [row for row in state.get('history', []) if row.get('kind') == 'acceptance']
    digest_value = (state.get('current') or {}).get('sha256')
    data_plan = (state.get('data_plan') or {}).get('counts') or {}
    planned = {side: count(data_plan.get(side)) for side in DATA_SPLITS}
    pending = state.get('pending') or {}
    job_id = pending.get('id')
    job_operation = state.get('awaiting') or pending.get('kind')
    return {
        'stage': stage if isinstance(stage, str) and stage in STAGES else 'unknown',
        'phase': count(state.get('phase')),
        'attempt': count(state.get('attempt')),
        'base_harness_name': base_name,
        'failed_operation': operation if has_issue and isinstance(operation, str) and operation in OPERATIONS else None,
        'current_sha256': (digest_value if isinstance(digest_value, str)
                           and re.fullmatch(r'[0-9a-f]{64}', digest_value) else None),
        'data_counts': {side: len(state.get('dataset', {}).get(side, [])) for side in DATA_SPLITS},
        'source_count': (len(state['config'].get('sources', ())) + len(state.get('added_references', ()))
                         if 'config' in state else None),
        'data_plan': planned if all(value is not None for value in planned.values()) else None,
        'validation': validation(state),
        'pending': (job_id if isinstance(job_id, str) and re.fullmatch(r'[0-9a-f]{32}', job_id) else None),
        'job_operation': job_operation if isinstance(job_operation, str) and job_operation in OPERATIONS else 'working',
        'progress': {'completed_comparisons': len(history),
                     'adopted_candidates': sum(row.get('adopted') is True for row in history)},
        'issue': 'The workflow recorded an unsuccessful operation.' if has_issue else None,
        'updated_at': metric(state.get('updated_at')),
    }
