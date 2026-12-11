"""Small, content-free view of a durable workflow state."""

from __future__ import annotations

from collections import Counter
import math
import re

from . import scorers
from .contracts import RECOVERABLE_STAGES, TERMINAL_STAGES, identifier


SUMMARY_FILE = 'jobs/.workflow-summary.json'
STAGES = TERMINAL_STAGES | frozenset('''apply_plugin_proposal build check_scorers edit plan
    review_finish sources train validate_candidate validate_current verify verify_trial'''.split())
OPERATIONS = STAGES | {'agent', 'measure', 'retry_reference'}
DATA_SPLITS = ('train', 'validation')
HARNESS_VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?')


def state_revision(path):
    try:
        info = path.stat()
    except FileNotFoundError:
        return None
    return [info.st_dev, info.st_ino, info.st_size, info.st_ctime_ns, info.st_mtime_ns]


def revision_label(revision):
    # Atomic state writes can share a timestamp. Use the same stat fields as
    # the summary cache so consumers also notice replacement of the file.
    return ':'.join(map(str, revision)) if revision else 'initializing'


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
    current = (state.get('current') or {}).get('sha256')
    report = state.get('validation_summary') or {}
    binding = state.get('validation_binding') or {}
    if (version and report.get('version') == version and current
            and binding.get('candidate_sha256') == current and binding.get('side') == 'validation'):
        saved = _score(report)
        if saved['score'] is not None and saved['count'] is not None:
            return saved
    phase = state.get('phase')
    for event in reversed(state.get('events', [])):
        if event.get('kind') == 'acceptance' and event.get('validation_version') == version:
            decision = event.get('decision', {})
            if event.get('candidate') == current and decision.get('adopted') is True:
                return _score(decision['candidate'])
        if event.get('kind') == 'baseline_measured' and event.get('phase') == phase:
            report = event.get('validation', {})
            if report.get('version') == version and report.get('score') is not None:
                return _score(report)
    # An evaluation without a matching result event still has measured receipts.
    from .acceptance import summary

    rows = state['dataset']['validation']
    if version:
        _, sha256 = scorers.validation_snapshot(state, rows)
        if sha256 != version['sha256']:
            raise ValueError('validation data changed')
    return _score(summary(rows, state['validation_measurements'], state['config']['execution']['trials']))


def work_summary(state):
    """Expose counts and active job references, never prompts, arguments or answers."""
    work = state.get('work', {})
    jobs, reviewing = [], set()
    questions = state.get('drafts', {})
    for key, job in work.items():
        if job.get('status') not in ('queued', 'running'):
            continue
        info = {'id': key, 'kind': job['kind'], 'status': job['status'],
                'started_at': metric(job.get('started_at')) if job['status'] == 'running' else None,
                'parent': job.get('parent')}
        if job['kind'] in ('verify', 'review', 'solve'):
            args = job.get('inputs', {})
            cases = args.get('cases', {}) if job['kind'] == 'verify' else {args.get('case_id'): args.get('version')}
            info['case_ids'] = [case_id for case_id, version in cases.items()
                                if case_id in questions and questions[case_id].get('version') == version]
            if job['kind'] != 'solve':
                reviewing.update(info['case_ids'])
        jobs.append(info)
    drafts = Counter()
    for case_id, draft in questions.items():
        status = draft.get('state', 'draft')
        if case_id in reviewing and status in ('draft', 'needs_revision', 'uncertain', 'rejected'):
            status = 'reviewing'
        drafts[status] += 1
    plans = state.get('case_plans', [])
    return {'drafts': dict(drafts), 'active_jobs': jobs,
            'plan_revision': count(plans[-1].get('revision')) if plans else None,
            'elapsed_s': metric(state.get('elapsed_s')), 'running_since': metric(state.get('running_since')),
            'blocker': bool(state.get('error')) and state.get('stage') in RECOVERABLE_STAGES}


def configuration_summary(config, *, added_sources=()):
    return {
        'source_count': len(config.get('sources', ())) + len(added_sources),
        'questions': count(config.get('data', {}).get('questions')),
        'trials': count(config.get('execution', {}).get('trials')),
    }


def harness_identity(name, cli_version, adapter_version, *, installation=None):
    try:
        name = identifier(name)
    except ValueError:
        name = None
    installation = installation if isinstance(installation, dict) else {}
    name = name or ('codex' if installation else None)
    identity = {'base_harness_name': name}
    if name == 'codex':
        for key, version in (
            ('base_harness_cli_version', cli_version or installation.get('version')),
            ('base_harness_adapter_version', adapter_version or installation.get('adapter_version')),
        ):
            if isinstance(version, str) and HARNESS_VERSION.fullmatch(version):
                identity[key] = version
    return identity


def run_header(state):
    base = state.get('base_harness')
    base = base if isinstance(base, dict) else {}
    config = state.get('config')
    return {
        **harness_identity(base.get('name'), state.get('base_harness_cli_version'), base.get('version')),
        'configuration_summary': configuration_summary(config, added_sources=state.get('added_references', ()))
        if config else None,
    }


def build(state):
    stage = state.get('stage')
    has_issue = bool(state.get('error'))
    history = [row for row in state.get('history', []) if row.get('kind') == 'acceptance']
    digest_value = (state.get('current') or {}).get('sha256')
    pending = state.get('pending') or {}
    job_id = pending.get('id')
    job_operation = state.get('awaiting') or pending.get('kind')
    return {
        **({'runner': 'pi', 'insights': work_summary(state)} if state.get('runner') == 'pi' else {}),
        'stage': stage if isinstance(stage, str) and stage in STAGES else 'unknown',
        'phase': count(state.get('phase')),
        'attempt': count(state.get('attempt')),
        **run_header(state),
        'current_sha256': (digest_value if isinstance(digest_value, str)
                           and re.fullmatch(r'[0-9a-f]{64}', digest_value) else None),
        'data_counts': {side: len(state.get('dataset', {}).get(side, [])) for side in DATA_SPLITS},
        'validation': validation(state),
        'pending': (job_id if isinstance(job_id, str) and re.fullmatch(r'[0-9a-f]{32}', job_id) else None),
        'job_operation': job_operation if isinstance(job_operation, str) and job_operation in OPERATIONS else 'working',
        'progress': {'completed_comparisons': len(history),
                     'adopted_candidates': sum(row.get('adopted') is True for row in history)},
        'issue': 'The workflow recorded an unsuccessful operation.' if has_issue else None,
        'updated_at': metric(state.get('updated_at')),
    }
