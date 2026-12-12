"""Console-owned lifecycle and aggregate views for the domain workflow."""
from __future__ import annotations

from contextlib import ExitStack
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from urllib.parse import urlsplit
from zipfile import ZipFile, ZipInfo

from console.common.settings import CUSTOMIZATION_WEB_PROXY_SETTING, SETTINGS_FIELDS, domain_model_mode
from console.domain.frontend import DomainFrontendManager


_ID = re.compile(r'[0-9a-f]{32}')
_SHA256 = re.compile(r'[0-9a-f]{64}')
_HARNESS_VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?')
_STAGES = frozenset('''accept analyze apply_plugin_proposal build check_scorers diagnostic difficulty_calibration
    edit frozen helper import incomplete main_blocked plan plan_data publish
    publish_imports review_finish review_mapping scoring_blocked sources train
    validate_candidate validate_current verify verify_trial'''.split())
_OPERATIONS = _STAGES | {'agent', 'measure', 'map_import', 'retry_reference'}
_ACTIONS = {'init', 'run', 'step', 'resume', 'add-reference', 'retry-reference'}
_DATA_SPLITS = ('train', 'validation')
DOMAIN_MODEL_PREFIXES = {'customization': 'HG_CUSTOMIZATION_', 'domain_actor': 'HG_AGENT_',
                         'domain_judge': 'HG_CUSTOMIZATION_JUDGE_',
                         'domain_judge_review': 'HG_CUSTOMIZATION_JUDGE_REVIEW_'}
_COMPARISON_REASONS = {'accepted', 'hard_constraint', 'no_improvement', 'insufficient_evidence'}
_REFERENCE_FAILURES = {'unavailable_local', 'unavailable_web', 'invalid_text'}
_OBSERVATION_PAGE_SIZE = 20
_STOP_BASES = {'target_met', 'scope_complete', 'no_supported_plan', 'statistical_limit'}
_BUNDLE_FAILURES = {'archive_invalid', 'manifest_invalid', 'pin_unavailable', 'pin_invalid', 'storage_unavailable'}
_ERRORS = (OSError, ValueError, KeyError, TypeError, RuntimeError, AttributeError, OverflowError, ImportError)
_LOG = logging.getLogger(__name__)


class _IncompleteActorProfile(ValueError):
    pass


def _error(status, code, detail, *, field=None):
    payload = {'error': code, 'detail': detail}
    if field:
        payload['field'] = field
    return status, payload


def _control_path(run):
    # The workflow excludes all of jobs/ from candidate mounts.
    return run / 'jobs' / '.console'


def _read(path, *, default=None):
    from harnessgrad.customization.workflow.contracts import read_json

    try:
        value = read_json(path)
    except FileNotFoundError:
        return default
    if not isinstance(value, dict):
        raise ValueError('expected an object')
    return value


def _count(value):
    return value if type(value) is int and value >= 0 else None


def _metric(value):
    return value if type(value) in (int, float) and math.isfinite(value) else None


def _title(value):
    if not isinstance(value, str) or len(value) > 80 or (value and not value.isprintable()):
        raise ValueError('expected a short single-line title')
    return value.strip() or None


def _short_label(value, *, limit=64):
    clean = ' '.join(''.join(char if char.isprintable() else ' ' for char in value).split())
    return clean if len(clean) <= limit else clean[:limit - 1].rstrip() + '…'


def _goal_title(goal):
    if not isinstance(goal, str):
        return None
    fence = None
    for line in goal.splitlines():
        line = line.strip()
        if line.startswith(('```', '~~~')):
            marker = line[:3]
            if fence == marker:
                fence = None
            elif fence is None:
                fence = marker
            continue
        if fence is not None:
            continue
        line = re.sub(r'^(?:>\s*)*(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+)?(?:\[[xX ]\]\s+)?', '', line)
        line = line.strip(' *_~`')
        if any(char.isalnum() for char in line):
            return _short_label(line)
    return None


def _run_title(run, receipt, *, state=None):
    from harnessgrad.customization.workflow.store import atomic, lock

    control = _control_path(run)
    path = control / 'title.json'
    saved = _read(path)
    if saved is not None:
        return _title(saved.get('title') or '')
    explicit = _title(receipt.get('title') or '')
    if explicit:
        return explicit
    state_path = run / 'state.json'
    if state_path.is_symlink():
        return None
    if state is None:
        state = _read(state_path, default={})
    if not state:
        return None
    title = _goal_title(state.get('config', {}).get('goal'))
    # Goal is fixed for the lifetime of a run. Cache it once for older receipts.
    try:
        with lock(control / 'title.lock'):
            saved = _read(path)
            if saved is not None:
                return _title(saved.get('title') or '')
            atomic(path, {'title': title})
    except OSError:
        pass
    return title


def _summary(config):
    return {
        'source_count': len(config.get('sources', [])),
        'import_count': len(config['data'].get('imports', [])),
        'questions': config['data'].get('questions'),
        'trials': config['execution']['trials'],
    }


def _reference_label(declaration):
    if isinstance(declaration.get('path'), str):
        return _short_label(Path(declaration['path']).name)
    if isinstance(declaration.get('url'), str):
        try:
            parsed = urlsplit(declaration['url'])
            if parsed.scheme in ('https', 'http') and parsed.hostname:
                return _short_label(parsed.hostname)
        except ValueError:
            pass
    return None


def _reference_status(state, run):
    from harnessgrad.customization.workflow.contracts import identifier

    loaded = {row['id'] for row in state.get('sources', [])}
    failures = {row['id']: row.get('reason') for row in state.get('source_failures', [])}
    can_retry = bool(failures) and _intervention_boundary(state, run)
    references = []
    for declaration in (*state.get('config', {}).get('sources', ()), *state.get('added_references', ())):
        try:
            source_id = identifier(declaration.get('id'))
        except ValueError:
            continue
        status = 'loaded' if source_id in loaded else 'failed' if source_id in failures else 'pending'
        row = {'id': source_id, 'status': status}
        if label := _reference_label(declaration):
            row['label'] = label
        reason = failures.get(source_id)
        if status == 'failed' and isinstance(reason, str) and reason in _REFERENCE_FAILURES:
            row['reason'] = reason
        if status == 'failed' and can_retry:
            row['retryable'] = True
            if not (run / 'source-snapshots' / f'{source_id}.json').exists():
                row['replaceable'] = True
        references.append(row)
    return references


def _public_plugin_bundle(run, state):
    from harnessgrad.customization.workflow.plugin_delivery import bundle_status
    from harnessgrad.plugins.library import parse_reference

    bundle = bundle_status(run, state)
    if not bundle or bundle.get('status') not in ('ready', 'package_unavailable'):
        return None
    public = {'status': bundle['status']}
    reason = bundle.get('reason')
    if isinstance(reason, str) and reason in _BUNDLE_FAILURES:
        public['reason'] = reason
    if (ref := bundle.get('ref')) is not None:
        try:
            parse_reference(ref)
        except ValueError:
            pass
        else:
            public['ref'] = ref
    library_status = (bundle.get('library') or {}).get('status')
    if library_status in ('ready', 'pending'):
        public['library_status'] = library_status
    return public


def _public_frozen_outcome(run, state, base_name):
    from harnessgrad.customization.workflow.plugin_delivery import adopted_changes
    from harnessgrad.plugins import install

    base = state.get('base_harness') or {}
    current = state['current']
    outcome = {}
    if base_name:
        version = base.get('version')
        sha = base.get('sha256')
        outcome['base_harness'] = {
            'name': base_name,
            'version': version if isinstance(version, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._+\-]*', version) else None,
            'sha256': sha if isinstance(sha, str) and _SHA256.fullmatch(sha) else None,
        }
    try:
        report = _read(run / 'delivery.json', default={})
        if report.get('status') == 'frozen' and report.get('current') == current:
            basis = report.get('stop_basis')
            if isinstance(basis, str) and basis in _STOP_BASES:
                outcome['stop_basis'] = basis
            completion = report.get('completion')
            if isinstance(completion, dict) and completion.get('candidate_sha256') == current['sha256']:
                target = _metric(completion.get('target'))
                outcome['target'] = target if target is not None and 0 <= target <= 1 else None
                met = completion.get('target_met')
                if outcome['target'] is not None and type(met) is bool:
                    outcome['target_met'] = met
    except _ERRORS:
        pass

    try:
        path = Path(current['path'])
        versions = run / 'versions'
        if not versions.is_symlink() and path.resolve() == path and path.is_relative_to(versions) and path.is_dir():
            outcome['plugin_changes'] = adopted_changes(state['base_plugin_receipts'], install.installed(path),
                                                        state.get('authored_plugins', {}))
    except _ERRORS:
        pass
    return outcome or None


def _write_bundle(output, run, files):
    from harnessgrad.customization.workflow import timeline
    from harnessgrad.customization.workflow.plugin_delivery import BundleUnavailable
    from harnessgrad.plugins import archive as plugin_archive, library

    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    file_flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with ExitStack() as resources, ZipFile(output, 'w') as archive:
        run_dir = os.open(run, directory_flags)
        resources.callback(os.close, run_dir)
        delivery = os.open('delivery', directory_flags, dir_fd=run_dir)
        resources.callback(os.close, delivery)
        plugins = None
        for name, path, receipt in files:
            parent = delivery
            if name.startswith('plugins/'):
                if plugins is None:
                    plugins = os.open('plugins', directory_flags, dir_fd=delivery)
                    resources.callback(os.close, plugins)
                parent = plugins
            with os.fdopen(os.open(path.name, file_flags, dir_fd=parent), 'rb') as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not info.st_size:
                    raise ValueError('plugin bundle file is unavailable')
                if receipt is None:
                    entry = ZipInfo(name)
                    entry.file_size = info.st_size
                    with archive.open(entry, 'w') as target:
                        shutil.copyfileobj(source, target)
                else:
                    with timeline.span('plugin_bundle_archive', directory=run, operation='download_verify',
                                       plugin_ref=receipt['ref']) as activity:
                        raw = source.read(library.MAX_RECORD_BYTES + 1)
                        try:
                            plugin_archive.load_bytes(raw, receipt)
                        except (OSError, ValueError) as exc:
                            activity['code'] = 'archive_invalid'
                            raise BundleUnavailable(receipt['ref'], reason='archive_invalid') from exc
                        archive.writestr(ZipInfo(name), raw)


def _readable(path, *, directory=False, domain_file=False, max_bytes=2 * 1024 * 1024):
    try:
        info = path.stat()
    except OSError:
        return False
    if directory:
        return stat.S_ISDIR(info.st_mode) and os.access(path, os.R_OK | os.X_OK)
    return (stat.S_ISREG(info.st_mode) and os.access(path, os.R_OK)
            and (not domain_file or (info.st_nlink == 1 and (max_bytes is None or info.st_size <= max_bytes))))


def _validate_model_profile(env, prefix, timeout):
    from methods.endpoint_client import validate_config

    model = env.get(prefix + 'MODEL', '')
    if not model.strip() or not model.isprintable():
        raise ValueError('invalid model name')
    validate_config(base_url=env.get(prefix + 'BASE_URL', ''), api_key=env.get(prefix + 'API_KEY', ''),
                    timeout=timeout)


def _live_actor_problem(env, timeout):
    for field, code, label in (
        ('BASE_URL', 'base-url', 'service address'),
        ('MODEL', 'model', 'model name'),
        ('API_KEY', 'api-key', 'API key'),
    ):
        if not env.get('HG_AGENT_' + field, '').strip():
            return (f'domain-actor-{code}-required',
                    f'The task model needs a {label}. Set HG_CUSTOMIZATION_ACTOR_{field} for this workflow '
                    f'or HG_AGENT_{field} for the shared profile.')
    try:
        _validate_model_profile(env, 'HG_AGENT_', timeout)
    except (ValueError, RuntimeError):
        return ('domain-actor-model-invalid',
                'Check the task model address, name and API key in Console Settings or the domain environment.')
    return None


def codex_actor_problem(env, *, timeout, mock_model=None):
    from eval.service.mock_model import PROFILE

    backend = env.get('HG_AGENT_BACKEND', 'mock')
    if backend == 'mock' and mock_model == PROFILE:
        return None
    if problem := _live_actor_problem(env, timeout):
        return problem
    if backend != 'openai':
        return ('domain-actor-backend-invalid',
                'Configure the Codex task model in Console Settings, set HG_CUSTOMIZATION_ACTOR_* '
                'or select HG_AGENT_BACKEND=openai for the shared profile.')
    return None


def _resume_model_problem(state, env):
    from harnessgrad.customization.workflow.contracts import changed_model_role, model_change_message

    if changed := changed_model_role(state, env):
        code = {'agent': 'actor', 'customization': 'workflow', 'judge': 'judge'}[changed]
        status, payload = _error(409, f'domain-{code}-model-changed', model_change_message(changed), field='operator')
        if changed == 'agent':
            payload['actor_profile_editable'] = _codex_harness(state['current']['path'])
        return status, payload
    return None


def _intervention_boundary(state, run):
    """A paused construction can be parked for intervention without touching live work."""
    from harnessgrad.customization.workflow.store import Store

    if not state or state.get('stage') == 'frozen':
        return False
    pending = state.get('pending')
    if not pending:
        return True
    jid = pending.get('id')
    if (pending.get('kind') != 'agent' or state.get('awaiting') not in ('plan_data', 'build')
            or not isinstance(jid, str) or not _ID.fullmatch(jid) or not Store(run).pause_requested()):
        return False
    directory = run / 'jobs' / jid
    path = directory / 'result.json'
    if directory.is_symlink() or path.is_symlink():
        return False
    result = _read(path, default={})
    if result:
        return result.get('status') == 'paused'
    return not ((directory / 'started.json').exists() or (directory / 'launch.json').exists())


def _workflow_model_choice(state, env, run):
    """Return a credential-free confirmation for one currently resolved model profile."""
    from harnessgrad.customization.workflow.activity import _secret_pattern
    from harnessgrad.customization.workflow.contracts import changed_model_role, digest, model_identity

    saved = state.get('models') or {}
    if (not _intervention_boundary(state, run) or state.get('scoring_models_locked')
            or 'CUSTOMIZATION' not in saved):
        return None
    if not all(env.get('HG_CUSTOMIZATION_' + field, '').strip() for field in ('MODEL', 'BASE_URL', 'API_KEY')):
        return None
    try:
        proposed = model_identity(env)['CUSTOMIZATION']
    except (ValueError, TypeError):
        return None
    current = saved['CUSTOMIZATION']
    if current == proposed or changed_model_role({**state, 'models': {**saved, 'CUSTOMIZATION': proposed}}, env):
        return None
    secrets = _secret_pattern(env)
    labels = {}
    for label, profile in (('current', current), ('next', proposed)):
        name = profile.get('MODEL')
        if (isinstance(name, str) and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@+:/\-]*', name)
                and '://' not in name and (secrets is None or not secrets.search(name))):
            labels[label] = _short_label(name)
    return {**labels, 'token': digest(proposed)}


def _run_environment_problem(config, env, harness, *, state=None):
    from eval.containers.external_runtime import adapter_name
    from harnessgrad.customization.workflow.contracts import (ScoringModelConfigurationError, checked_scoring_models,
                                                              model_prefix, uses_rubric)
    from harnessgrad.orchestration.readiness import sandbox_check

    timeout = config['execution']['request_timeout_s']
    try:
        _validate_model_profile(env, model_prefix('main', env), timeout)
    except (ValueError, RuntimeError):
        return _error(503, 'domain-models-unavailable',
                      'Check the domain workflow model in Console Settings.', field='operator')
    try:
        source = Path(harness)
        manifest = _read(source / 'harness.json', default={})
        adapter = adapter_name(manifest, source)
    except (OSError, ValueError, RecursionError):
        return _error(400, 'domain-harness-incompatible',
                      'Prepare a compatible Base Harness on the Console host and try again.', field='config.harness')
    actor_timeout = config['execution']['actor_timeout_s']
    actor_problem = None
    if adapter == 'codex':
        actor_problem = codex_actor_problem(env, timeout=actor_timeout, mock_model=manifest.get('mock_model'))
    elif env.get('HG_AGENT_BACKEND', 'mock') != 'mock':
        actor_problem = _live_actor_problem(env, actor_timeout)
    if actor_problem:
        status, payload = _error(503, *actor_problem, field='operator')
        payload['actor_profile_editable'] = adapter == 'codex'
        return status, payload
    declared_rubric = any(rule['kind'] == 'rubric' for rule in config['protocol'].get('turn_scoring', []))
    state = state or {}
    needs_calibration = state.get('stage') in ('scoring_blocked', 'check_scorers') and not state.get('pending')
    if declared_rubric or state.get('scoring_models_locked') or (needs_calibration and uses_rubric(state['verified'])):
        try:
            checked_scoring_models(env, timeout=timeout)
        except ScoringModelConfigurationError as exc:
            status, payload = _error(503, 'domain-judge-models-unavailable', str(exc), field='operator')
            if exc.missing:
                payload['missing'] = list(exc.missing)
            return status, payload
    if not shutil.which('git', path=env.get('PATH', os.defpath)) or not sandbox_check(env=env).ok:
        return _error(503, 'domain-platform-unavailable',
                      'Running the domain workflow requires Git and a working Bubblewrap sandbox on the Console host.',
                      field='operator')
    return None


def _data_plan(state):
    plan = state.get('data_plan')
    counts = plan.get('counts') if isinstance(plan, dict) else None
    if not isinstance(counts, dict):
        return None
    public = {side: _count(counts.get(side)) for side in _DATA_SPLITS}
    return public if all(count is not None for count in public.values()) else None


def _absolute(value):
    if not isinstance(value, str) or not value or '\x00' in value or not Path(value).is_absolute():
        raise ValueError('expected an absolute path')
    return Path(value)


def operator_environment(environment, *, platform):
    from harnessgrad.env_file import read_env_file

    result = dict(environment)
    configured = result.get('HG_CONSOLE_DOMAIN_ENV_FILE')
    path = _absolute(configured) if configured else platform / '.env'
    if not configured and not path.exists():
        return result
    if not _readable(path):
        raise ValueError('operator domain environment file is unavailable')
    result.update(read_env_file(path))
    return result


def domain_model_prefix(side, env):
    """Return the prefix actually used for this role, accounting for inheritance."""
    from harnessgrad.customization.workflow.contracts import model_prefix

    if side in ('domain_judge', 'domain_judge_review'):
        return model_prefix(side.removeprefix('domain_'), env)
    return DOMAIN_MODEL_PREFIXES[side]


def domain_model_environment(environment, profiles, *, codex_actor=True):
    from eval.service.web_gateway import validate_proxy_url
    from harnessgrad.customization.workflow.contracts import WEB_PROXY_ENV, actor_environment

    env = actor_environment(environment)
    proxy = profiles.get(CUSTOMIZATION_WEB_PROXY_SETTING, {}).get('url', env.get(WEB_PROXY_ENV, ''))
    try:
        env[WEB_PROXY_ENV] = validate_proxy_url(proxy)
    except ValueError:
        # An invalid server default cannot be shown or passed to the fetch tools.
        env[WEB_PROXY_ENV] = ''
    for side, prefix in DOMAIN_MODEL_PREFIXES.items():
        if side == 'domain_actor' and not codex_actor:
            continue
        profile = profiles.get(side, {})
        mode = domain_model_mode(side, profile)
        if mode == 'custom':
            # Keep the profile together so a key cannot come from another endpoint.
            env.update({prefix + field.upper(): profile.get(field, '') for field in SETTINGS_FIELDS})
            if side == 'domain_actor':
                env['HG_AGENT_BACKEND'] = 'openai'
        elif mode == 'inherit':
            review_prefix = DOMAIN_MODEL_PREFIXES['domain_judge_review']
            for name in tuple(env):
                if name.startswith(prefix) and not (side == 'domain_judge' and name.startswith(review_prefix)):
                    env.pop(name)
    return env


def _codex_harness(source):
    from eval.containers.external_runtime import adapter_name

    try:
        source = Path(source)
        return adapter_name(_read(source / 'harness.json', default={}), source) == 'codex'
    except (OSError, ValueError, RecursionError):
        # Invalid Harness manifests are reported by the normal Harness checks.
        return False


def _public_scoring_issue(state):
    issue = state.get('scoring_issue', {})
    code = issue.get('code')
    if code not in ('judge-configuration', 'judge-calibration'):
        return None
    variables = re.compile(r'HG_CUSTOMIZATION_(?:JUDGE_(?:REVIEW_)?)?(?:BASE_URL|MODEL|API_KEY)')
    missing = [name for name in issue.get('missing', ()) if isinstance(name, str) and variables.fullmatch(name)]
    return {'code': code, **({'missing': missing} if missing else {})}


def _claim(path):
    import fcntl

    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except BaseException:
        os.close(fd)
        raise


def _controller_active(control):
    try:
        fd = _claim(control / 'controller.lock')
    except BlockingIOError:
        return True
    os.close(fd)
    return False


def _published_job(run, state):
    pending = state.get('pending')
    if not isinstance(pending, dict) or not _ID.fullmatch(str(pending.get('id', ''))):
        return None
    operation = state.get('awaiting') or pending.get('kind')
    return _job_progress(run, pending['id'], operation if operation in _OPERATIONS else 'working')


def _job_progress(run, job_id, operation):
    if not isinstance(job_id, str) or not _ID.fullmatch(job_id):
        return None
    directory = run / 'jobs' / job_id
    progress = _read(directory / 'progress.json', default={})
    job = {'operation': operation,
           'completed': _count(progress.get('completed')), 'total': _count(progress.get('total'))}
    try:
        started = _metric(_read(directory / 'started.json', default={}).get('at'))
    except _ERRORS:
        started = None
    if started is not None and started > 0:
        job['started_at'] = started
    return job


def _comparison(row):
    reason = row.get('reason')
    return {'attempt': _count(row.get('attempt')), 'adopted': row['adopted'] is True,
            'incumbent_score': _metric(row['baseline']['score']),
            'candidate_score': _metric(row['candidate']['score']),
            'gain': _metric(row['delta']), 'p_value': _metric(row['p_value']),
            'reason': reason if reason in _COMPARISON_REASONS else None}


def _task_description(row, number):
    case = row.get('case')
    file_task = isinstance(case, dict)
    prompts = [case['goal']] if file_task else [turn['prompt'] for turn in row['turns']]
    if not all(isinstance(prompt, str) for prompt in prompts):
        raise ValueError('invalid task description')
    return {'number': number, 'kind': 'files' if file_task else 'text', 'prompts': prompts}


def _validation(state):
    from harnessgrad.customization.workflow.public_summary import validation

    return validation(state)


def _pause_requested(control, command_id):
    return bool(command_id and _read(control / 'pause.json', default={}).get('command_id') == command_id)


def _preflight_pending(receipt):
    return receipt.get('actor_preflight', {}).get('status') == 'pending'


def _command_stage(receipt, active, state_stage):
    preflight = receipt.get('actor_preflight', {}).get('status')
    if preflight == 'pending' and active:
        return 'preflight'
    if state_stage is not None:
        return state_stage
    if preflight == 'cancelled':
        return 'preflight_cancelled'
    if preflight in ('pending', 'failed'):
        return 'preflight_failed'
    return 'initializing' if active else 'initialization_failed'


def _preflight_progress(receipt, active):
    if active and _preflight_pending(receipt):
        return {'operation': 'preflight', 'started_at': _metric(receipt.get('started_at')), 'completed': None, 'total': None}
    return None


def _actor_preflight_request(config, harness, env):
    from harnessgrad.customization.workflow.actor_preflight import requires_probe

    if requires_probe(harness, env):
        return {'harness': harness, 'network': config['protocol']['network'],
                'timeout': config['execution']['actor_timeout_s'],
                'request_timeout': config['execution']['request_timeout_s']}
    return None


def _public_command(receipt, active, control):
    action, status = receipt['action'], receipt['status']
    if action not in _ACTIONS or status not in ('running', 'completed', 'failed', 'paused',
                                               'incomplete', 'scoring_blocked', 'main_blocked'):
        raise ValueError('invalid controller receipt')
    can_pause = action in ('run', 'resume') or _preflight_pending(receipt)
    if status == 'running':
        if not active:
            status = 'interrupted'
        elif can_pause:
            from harnessgrad.customization.workflow.store import Store

            if _pause_requested(control, receipt.get('command_id')) or Store(control.parent.parent).pause_requested():
                status = 'pausing'
    elif status == 'completed' and receipt.get('paused_checkpoint'):
        status = 'paused'
    result = {'action': action, 'status': status}
    if status == 'running' and can_pause and receipt.get('command_id'):
        result['can_pause'] = True
    if status == 'interrupted':
        result['error_code'] = 'interrupted'
        result['error'] = 'The Console controller ended before recording an outcome.'
    elif status == 'failed':
        errors = {
            'spawn': 'The Console controller could not start.',
            'preflight': 'The answer model failed the Codex run check.',
            'initialization': 'Initialization failed. Check the harness, declared inputs, and operator configuration.',
            'execution': 'The domain command did not complete. Check the private workflow records on the Console host.',
        }
        failure = receipt.get('failure')
        result['error_code'] = failure if failure in errors else 'failed'
        result['error'] = errors.get(failure, 'The domain command failed.')
    return result


class DomainWorkflow:
    def __init__(self, root, platform, environment, *, installed_source=None, load_domain_models=None,
                 plugin_catalog_feed=None, installed_selection=None, installation_catalogue=None):
        self.root = Path(root).resolve()
        self.platform = Path(platform).resolve()
        self.environment = dict(environment)
        self.installed_source = installed_source
        self.installed_selection = installed_selection
        self.installation_catalogue = installation_catalogue
        self.load_domain_models = load_domain_models
        self.plugin_catalog_feed = plugin_catalog_feed
        self._frontend = DomainFrontendManager(self.platform, self.environment)

    def _usable_root(self):
        return not (self.root.is_relative_to(self.platform) or self.platform.is_relative_to(self.root))

    def _overlaps_run_root(self, source):
        return self.root.is_relative_to(source) or source.is_relative_to(self.root)

    def _run(self, run_id):
        if not isinstance(run_id, str) or not _ID.fullmatch(run_id) or not self._usable_root():
            return None
        run = self.root / run_id
        if run.is_symlink() or not (_control_path(run) / 'command.json').is_file():
            return None
        return run

    def _base_harness_paths(self):
        from harnessgrad.customization.workflow.contracts import identifier

        root = self.platform / 'base_harness'
        declaration = root / 'launchable.json'
        try:
            if root.is_symlink() or declaration.is_symlink() or not _readable(declaration, domain_file=True):
                return {}
            names = _read(declaration, default={}).get('harnesses')
        except (OSError, ValueError, RecursionError):
            return {}
        if not isinstance(names, list):
            return {}

        choices = {}
        for name in names:
            try:
                source = root / identifier(name)
                manifest = source / 'harness.json'
                if (name == 'oracle' or source.is_symlink() or manifest.is_symlink()
                        or not _readable(source, directory=True) or not _readable(manifest, domain_file=True)):
                    continue
                spec = _read(manifest, default={})
            except (OSError, ValueError, RecursionError):
                continue
            if spec and spec.get('role') != 'control':
                choices[name] = source
        return choices

    def base_harness_catalogue(self):
        names = list(self._base_harness_paths())
        result = {'harnesses': names}
        if 'codex' in names and self.installation_catalogue is not None:
            result['installations'] = self.installation_catalogue(['codex'])
        return 200, result

    def _selected_installation(self, name, version, environment, *, validate=True):
        if self.installed_selection is None:
            raise ValueError('installed Harness selection is unavailable')
        selected = self.installed_selection(name, version, environment, validate=validate)
        path = Path(selected['path'])
        if (not path.is_absolute() or path.is_symlink() or not _readable(path, directory=True)
                or not _readable(path / 'harness.json', domain_file=True)):
            raise ValueError('invalid installed Harness source')
        return path.resolve(strict=True), selected

    def plugin_availability(self, base_harness, *, external, network, version=None):
        from harnessgrad.customization.workflow import plugin_delivery

        source = self._base_harness_paths().get(base_harness)
        if source is None:
            return _error(400, 'domain-input-unavailable', 'The selected Base Harness is unavailable on the Console host.')
        if version is not None and (base_harness != 'codex' or not isinstance(version, str)
                                    or not _HARNESS_VERSION.fullmatch(version)):
            return _error(400, 'bad-domain-harness-version', 'Choose an installed Codex version.', field='config.harness')
        try:
            env = self.model_environment(harness=source)
            if version is None:
                prepared = self._prepared_base_harness(base_harness, source, env)
            else:
                try:
                    prepared, _ = self._selected_installation(base_harness, version, env, validate=False)
                except _ERRORS:
                    return _error(400, 'domain-harness-unprepared',
                                  'The selected Codex installation is unavailable.', field='config.harness')
            if self.plugin_catalog_feed is None:
                _, rows = plugin_delivery.catalog_snapshot({}, env=env, refresh=False)
                refreshing = False
            else:
                rows, refreshing = self.plugin_catalog_feed(env)
            protocol = {'external_knowledge': external, 'network': 'internet' if network else 'none'}
            availability = plugin_delivery.plugin_availability(prepared, {}, protocol, rows, env=env)
            return 200, {**availability, 'refreshing': refreshing}
        except _ERRORS:
            return _error(503, 'domain-plugin-catalog-unavailable', 'Plugin availability could not be determined.')

    def _prepared_base_harness(self, name, source, environment):
        from eval.containers import external_runtime

        try:
            external_runtime.require_prepared(source, environment)
        except external_runtime.RuntimeUnavailable:
            installed = self.installed_source(name, environment) if self.installed_source else None
            if installed is None:
                raise
            source = Path(installed)
            if (not source.is_absolute() or not _readable(source, directory=True)
                    or not _readable(source / 'harness.json', domain_file=True)):
                raise ValueError('invalid installed Harness source')
            source = source.resolve(strict=True)
            external_runtime.require_prepared(source, environment)
        return source

    def catalogue(self):
        if not self._usable_root():
            return _error(503, 'domain-root-unavailable', 'Configure a private domain run root outside the checkout.')
        try:
            runs = []
            for entry in self.root.iterdir():
                if not _ID.fullmatch(entry.name):
                    continue
                status, record = self.detail(entry.name, include_details=False, include_activity=False)
                if status == 200:
                    runs.append(record)
            return 200, {'runs': sorted(runs, key=lambda row: (row['created_at'] or 0, row['id']), reverse=True)}
        except FileNotFoundError:
            return 200, {'runs': []}
        except OSError:
            return _error(503, 'domain-root-unavailable', 'The domain run root is unavailable.')

    def detail(self, run_id, *, include_details=True, include_activity=True):
        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            control = _control_path(run)
            active = _controller_active(control)
            detail = self._detail(run, active, include_details=True) if include_details else self._compact(run, active)
            if include_activity:
                from harnessgrad.customization.workflow.timeline import latest

                detail['activity'] = latest(run)
            return 200, detail
        except _ERRORS:
            return _error(503, 'domain-state-unavailable', 'The domain run state could not be read.')

    def activity(self, run_id, *, before=None):
        from harnessgrad.customization.workflow.timeline import page

        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            return 200, page(run, before=before)
        except _ERRORS:
            return _error(503, 'domain-activity-unavailable', 'The run activity could not be read.')

    def prompt(self, run_id):
        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            state_path = run / 'state.json'
            if state_path.is_symlink():
                raise ValueError('expected a run state file')
            config = _read(state_path, default={}).get('config')
            if config is None:
                # A preflight failure or cancellation can precede the first workflow state.
                request_path = _control_path(run) / 'request.json'
                if request_path.is_symlink():
                    raise ValueError('expected a command request file')
                config = _read(request_path, default={}).get('config', {})
            goal = config.get('goal')
            if not isinstance(goal, str) or not goal.strip():
                return _error(404, 'domain-prompt-unavailable', 'The original task description is unavailable.')
            return 200, {'prompt': goal}
        except _ERRORS:
            return _error(503, 'domain-state-unavailable', 'The domain run state could not be read.')

    def _compact(self, run, active):
        from harnessgrad.customization.workflow import public_summary
        from harnessgrad.customization.workflow.store import atomic

        receipt = _read(_control_path(run) / 'command.json')
        state_path = run / 'state.json'
        revision = public_summary.state_revision(state_path)
        path = run / public_summary.SUMMARY_FILE
        state = None
        try:
            saved = _read(path, default={})
        except _ERRORS:
            saved = {}
        if revision is None:
            compact = public_summary.build({})
            state = {}
        elif saved.get('state_revision') == revision and isinstance(saved.get('summary'), dict):
            compact = dict(saved['summary'])
        else:
            # Cache one projection for an older run, or if an interrupted write left a stale summary.
            state = _read(state_path)
            compact = public_summary.build(state)
            if public_summary.state_revision(state_path) == revision:
                try:
                    atomic(path, {'state_revision': revision, 'summary': compact})
                except OSError:
                    pass
        job = _job_progress(run, compact.pop('pending', None), compact.pop('job_operation', 'working'))
        compact['stage'] = _command_stage(receipt, active, compact['stage'] if revision is not None else None)
        display = receipt.get('summary')
        if display:
            display = {key: _count(display.get(key)) for key in ('source_count', 'import_count', 'questions', 'trials')}
            if compact.get('source_count') is not None:
                display['source_count'] = compact['source_count']
            if display['questions'] is None and compact['data_plan'] is not None:
                display['questions'] = sum(compact['data_plan'].values())
        compact.pop('source_count', None)
        return {
            **compact, 'id': run.name, 'summary': display or None,
            'title': _run_title(run, receipt, state=state),
            'job': _preflight_progress(receipt, active) or job,
            'active': active, 'command': _public_command(receipt, active, _control_path(run)),
            'created_at': _metric(receipt.get('created_at')),
            'updated_at': max(filter(None, (compact.get('updated_at'), _metric(receipt.get('finished_at')),
                                             _metric(receipt.get('started_at')))), default=None),
            'detail_revision': public_summary.revision_label(revision),
        }

    def _detail(self, run, active, *, include_details):
        from harnessgrad.customization.workflow.contracts import identifier
        from harnessgrad.customization.workflow.public_summary import revision_label, state_revision

        receipt = _read(_control_path(run) / 'command.json')
        command = _public_command(receipt, active, _control_path(run))
        detail_revision = revision_label(state_revision(run / 'state.json'))
        state = _read(run / 'state.json', default={})
        state_stage = state.get('stage')
        if state_stage is not None and state_stage not in _STAGES:
            state_stage = 'unknown'
        stage = _command_stage(receipt, active, state_stage)
        if state and state_stage is None:
            stage = 'unknown'
        history = [row for row in state.get('history', []) if row.get('kind') == 'acceptance']
        comparison = _comparison(history[-1]) if history else None
        sha = state.get('current', {}).get('sha256')
        failure = state.get('failed_operation')
        failed_operation = (failure.get('stage') or failure.get('awaiting')) if isinstance(failure, dict) else None
        current_failure = failure if state.get('error') else None
        if stage == 'main_blocked':
            current_failure = state.get('main_failure')
        diagnostics = current_failure.get('diagnostics') if isinstance(current_failure, dict) else None
        worker_start_failed = isinstance(diagnostics, dict) and diagnostics.get('failure') == 'worker_start_failed'
        summary = receipt.get('summary')
        if summary is None and state.get('config'):
            summary = _summary(state['config'])
        data_plan = _data_plan(state)
        if summary:
            summary = {key: _count(summary.get(key)) for key in ('source_count', 'import_count', 'questions', 'trials')}
            if state.get('config'):
                summary['source_count'] = len(state['config'].get('sources', ())) + len(state.get('added_references', ()))
            if summary['questions'] is None and data_plan is not None:
                summary['questions'] = sum(data_plan.values())
        base = state.get('base_harness')
        base = base if isinstance(base, dict) else {}
        installation = receipt.get('installation')
        installation = installation if isinstance(installation, dict) else {}
        try:
            base_name = identifier(base.get('name') or ('codex' if installation else None))
        except ValueError:
            base_name = None
        versions = {}
        if base_name == 'codex':
            cli_version = state.get('base_harness_cli_version') or installation.get('version')
            adapter_version = base.get('version') or installation.get('adapter_version')
            if isinstance(cli_version, str) and _HARNESS_VERSION.fullmatch(cli_version):
                versions['base_harness_cli_version'] = cli_version
            if isinstance(adapter_version, str) and _HARNESS_VERSION.fullmatch(adapter_version):
                versions['base_harness_adapter_version'] = adapter_version
        frozen_details = include_details and stage == 'frozen'
        delivery = _public_plugin_bundle(run, state) if frozen_details else None
        scoring_issue = _public_scoring_issue(state) if include_details else None
        frozen_outcome = _public_frozen_outcome(run, state, base_name) if frozen_details else None
        native_web_search = None
        if include_details:
            native_web_search = receipt.get('native_web_search')
            if model := state.get('models', {}).get('CUSTOMIZATION'):
                from harnessgrad.customization.workflow.native_web import search_capability

                native_web_search = search_capability(model.get('BASE_URL'), model.get('MODEL'))
        needs_material = state.get('data_source_gap') and not active and (
            stage in ('incomplete', 'main_blocked') or command['status'] in ('paused', 'interrupted'))
        idle = not active and _intervention_boundary(state, run)
        model_choice = None
        if idle:
            try:
                model_choice = _workflow_model_choice(state, self.model_environment(harness=state['current']['path']), run)
            except _ERRORS:
                pass
        return {
            'id': run.name, 'stage': stage, 'phase': _count(state.get('phase')),
            'title': _run_title(run, receipt, state=state),
            'base_harness_name': base_name,
            **versions,
            'summary': summary or None,
            **({'references': _reference_status(state, run)} if include_details else {}),
            **({'can_add_reference': idle} if include_details else {}),
            **({'workflow_model_change': model_choice} if model_choice else {}),
            **({'native_web_search': native_web_search} if native_web_search else {}),
            **({'scoring_issue': scoring_issue} if scoring_issue else {}),
            **({'plugin_bundle': delivery} if delivery is not None else {}),
            **({'frozen_outcome': frozen_outcome} if frozen_outcome is not None else {}),
            **({'outcome': 'needs_material'} if needs_material else {}),
            'failed_operation': (failed_operation if state.get('error') and isinstance(failed_operation, str)
                                 and failed_operation in _OPERATIONS else None),
            **({'failure_code': 'worker_start_failed'} if include_details and worker_start_failed else {}),
            'attempt': _count(state.get('attempt')),
            'current_sha256': sha if isinstance(sha, str) and _SHA256.fullmatch(sha) else None,
            'data_counts': {side: len(state.get('dataset', {}).get(side, []))
                            for side in _DATA_SPLITS},
            'data_plan': data_plan,
            'validation': _validation(state), 'comparison': comparison,
            'job': _preflight_progress(receipt, active) or _published_job(run, state),
            **({'actor_probe': receipt['actor_preflight']['result'], 'actor_profile_editable': True}
               if include_details and receipt.get('actor_preflight', {}).get('status') == 'failed' else {}),
            'progress': {'completed_comparisons': len(history),
                         'adopted_candidates': sum(row.get('adopted') is True for row in history)},
            'issue': 'The workflow recorded an unsuccessful operation.' if state.get('error') else None,
            'active': active, 'command': command,
            'detail_revision': detail_revision,
            'created_at': _metric(receipt.get('created_at')),
            'updated_at': max(filter(None, (_metric(state.get('updated_at')), _metric(receipt.get('finished_at')),
                                             _metric(receipt.get('started_at')))), default=None),
        }

    def observations(self, run_id, *, kind, page, split=None):
        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            state = _read(run / 'state.json', default={})
            if kind == 'tasks':
                records = state.get('dataset', {}).get(split, [])
            else:
                records = [row for row in state.get('history', []) if row.get('kind') == 'acceptance']
            start = (page - 1) * _OBSERVATION_PAGE_SIZE
            stop = start + _OBSERVATION_PAGE_SIZE
            entries = records[start:stop]
            rows = ([_task_description(row, index) for index, row in enumerate(entries, start=start + 1)]
                    if kind == 'tasks' else [_comparison(row) for row in entries])
            return 200, {'rows': rows, 'next_page': page + 1 if stop < len(records) else None}
        except _ERRORS:
            return _error(503, 'domain-state-unavailable', 'The domain run state could not be read.')

    def write_plugin_bundle(self, run_id, output):
        from harnessgrad.customization.workflow import timeline
        from harnessgrad.customization.workflow.plugin_delivery import BundleUnavailable, delivery_files, record_bundle_failure
        from harnessgrad.customization.workflow.store import Store

        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            with timeline.span('plugin_bundle_download', directory=run) as activity:
                store = Store(run)
                with store.transaction():
                    state = store.read()
                    if state.get('stage') == 'frozen' and (state.get('plugin_bundle') or {}).get('status') == 'ready':
                        files = delivery_files(run, harness_sha256=state['current']['sha256'])
                        try:
                            _write_bundle(output, run, files)
                        except BundleUnavailable as exc:
                            record_bundle_failure(store, state, exc)
                        else:
                            activity['count'] = sum(receipt is not None for _, _, receipt in files)
                            return 200, None
                    activity.update(status='failed', code='package_unavailable')
        except _ERRORS:
            pass
        return _error(409, 'domain-plugin-bundle-unavailable', 'The plugin bundle is unavailable.')

    def frontend_status(self, run_id):
        run = self._run(run_id)
        if run is None:
            return _error(404, 'domain-run-not-found', 'The domain run was not found.')
        return self._frontend.status(run_id, run)

    def model_environment(self, *, saved_models=None, harness=None, require_complete_actor=False):
        """Resolve one private profile snapshot, using the Codex actor in settings and Codex runs."""
        env = operator_environment(self.environment, platform=self.platform)
        if saved_models is None and self.load_domain_models:
            saved_models = self.load_domain_models()
        profiles = saved_models or {}
        codex_actor = harness is None or _codex_harness(harness)
        saved_actor = codex_actor and domain_model_mode('domain_actor', profiles.get('domain_actor', {})) == 'custom'
        if require_complete_actor and not saved_actor:
            from harnessgrad.customization.workflow.contracts import missing_actor_settings

            if missing := missing_actor_settings(env):
                raise _IncompleteActorProfile('Complete the task model settings. Missing ' + ', '.join(missing) + '.')
        return domain_model_environment(env, profiles, codex_actor=codex_actor)

    def _prepare_create(self, body, *, launch=False):
        """Inspect the submitted configuration without creating a run or starting work."""
        if not isinstance(body, dict) or set(body) - {
                'config', 'base_dir', 'base_harness', 'mode', 'title', 'harness_version', 'installation_sha256'}:
            return _error(400, 'bad-domain-create', 'Supply a domain configuration and init or run mode.', field='config')
        mode = body.get('mode')
        if mode not in ('init', 'run'):
            return _error(400, 'bad-domain-mode', 'Mode must be init or run.')
        try:
            title = _title(body.get('title', ''))
        except ValueError:
            return _error(400, 'bad-domain-title', 'Enter a single-line run name of up to 80 characters.', field='title')
        if not self._usable_root():
            return _error(503, 'domain-root-unavailable', 'Configure a private domain run root outside the checkout.', field='operator')
        try:
            parent = next((path for path in (self.root, *self.root.parents) if path.exists()), self.root)
            if not parent.is_dir() or not os.access(parent, os.W_OK | os.X_OK):
                raise OSError('run root unavailable')
        except OSError:
            return _error(503, 'domain-root-unavailable', 'The domain run root is unavailable.', field='operator')
        if sys.platform != 'linux' or sys.version_info < (3, 12):
            return _error(503, 'domain-host-unsupported', 'Domain workflows require Linux and Python 3.12 or newer.', field='operator')
        try:
            base = _absolute(body['base_dir']) if 'base_dir' in body else self.platform
            if not _readable(base, directory=True):
                raise ValueError('missing base directory')
        except (OSError, ValueError):
            return _error(400, 'bad-domain-base', 'The optional base directory must be an absolute directory on the Console host.',
                          field='base_dir')
        raw = body.get('config')
        selected_base = body.get('base_harness')
        version = body.get('harness_version')
        if 'harness_version' in body and (selected_base != 'codex' or not isinstance(version, str)
                                          or not _HARNESS_VERSION.fullmatch(version)):
            return _error(400, 'bad-domain-harness-version', 'Choose an installed Codex version.', field='config.harness')
        confirmation = body.get('installation_sha256')
        if 'installation_sha256' in body and (version is None or not isinstance(confirmation, str)
                                               or not _SHA256.fullmatch(confirmation)):
            return _error(400, 'bad-domain-harness-version', 'Choose an installed Codex version.', field='config.harness')
        if 'base_harness' in body:
            source = self._base_harness_paths().get(selected_base) if isinstance(selected_base, str) else None
            if source is None:
                return _error(400, 'domain-input-unavailable', 'The selected Base Harness is unavailable on the Console host.',
                              field='config.harness')
            if isinstance(raw, dict):
                raw = {**raw, 'harness': str(source)}
        if isinstance(raw, dict):
            for field in ('goal', 'harness'):
                if not isinstance(raw.get(field), str) or not raw[field].strip():
                    return _error(400, 'bad-domain-config', 'Complete the required configuration field.', field=f'config.{field}')
        from harnessgrad.customization.workflow.contracts import ConfigurationFieldError, configuration, model_identity

        try:
            config = configuration(raw, base=base)
        except ConfigurationFieldError as exc:
            return _error(400, exc.code, str(exc), field=f'config.{exc.field}')
        except (ValueError, OSError, KeyError, TypeError, RuntimeError, RecursionError, OverflowError):
            return _error(400, 'bad-domain-config', 'The configuration does not match harnessgrad.domain.v1. Check its fields and input paths.',
                          field='config')
        harness = Path(config['harness'])
        if self._overlaps_run_root(harness):
            return _error(400, 'domain-harness-overlap', 'The Harness and domain run root must be separate directories.',
                          field='config.harness')
        # The workflow loads references individually and records any failures.
        inputs = [(harness, 'config.harness', True)]
        inputs.extend((Path(row['path']), f'config.data.imports[{i}].path', False)
                      for i, row in enumerate(config['data'].get('imports', [])))
        if library := config.get('plugins', {}).get('library'):
            inputs.append((Path(library), 'config.plugins.library', True))
        for path, field, directory in inputs:
            if not _readable(path, directory=directory, domain_file=not directory, max_bytes=None):
                return _error(400, 'domain-input-unavailable', 'The declared input is unavailable on the Console host.', field=field)
        try:
            env = self.model_environment(harness=harness, require_complete_actor=mode == 'init')
        except _IncompleteActorProfile as exc:
            status, payload = _error(503, 'domain-actor-model-invalid', str(exc), field='operator')
            payload['actor_profile_editable'] = _codex_harness(harness)
            return status, payload
        except (OSError, ValueError):
            return _error(503, 'domain-environment-unavailable', 'The operator-configured domain environment file is unavailable.',
                          field='operator')
        installation, expected_base = None, None
        if selected_base is not None:
            try:
                if version is None:
                    prepared = self._prepared_base_harness(selected_base, harness, env)
                else:
                    prepared, selected = self._selected_installation(selected_base, version, env)
                    installation = {key: selected[key] for key in ('version', 'adapter_version', 'verified', 'sha256')}
                    if installation['version'] != version or installation['adapter_version'] is None:
                        raise ValueError('selected Codex version does not match the installation')
                    expected_base = {'name': selected_base, 'version': installation['adapter_version'],
                                     'sha256': selected['base_sha256']}
            except (OSError, ValueError, KeyError, TypeError, RuntimeError):
                return _error(400, 'domain-harness-unprepared',
                              'No prepared installation is available for the selected Base Harness on the Console host.',
                              field='config.harness')
            if launch and installation is not None and confirmation != installation['sha256']:
                return _error(409, 'domain-harness-installation-changed',
                              'Confirm the selected Codex installation again before starting the run.', field='config.harness')
            if self._overlaps_run_root(prepared):
                return _error(400, 'domain-harness-overlap', 'The Harness and domain run root must be separate directories.',
                              field='config.harness')
            config['harness'] = str(prepared)
        if mode == 'run' and (problem := _run_environment_problem(config, env, config['harness'])):
            return problem
        try:
            model_identity(env)
        except (ValueError, RuntimeError):
            return _error(503, 'domain-models-unavailable',
                          'Check the configured model endpoints in Console Settings and the domain environment.',
                          field='operator')
        from harnessgrad.customization.workflow.native_web import search_capability
        from harnessgrad.customization.workflow import plugin_delivery

        native_web_search = search_capability(env.get('HG_CUSTOMIZATION_BASE_URL'), env.get('HG_CUSTOMIZATION_MODEL'))
        try:
            library_path, rows = plugin_delivery.catalog_snapshot(config.get('plugins', {}), env=env, refresh=False)
        except _ERRORS:
            return _error(503, 'domain-plugin-catalog-unavailable', 'Plugin availability could not be determined.', field='operator')
        return 200, (config, mode, {
            'title': title or _goal_title(config['goal']), 'summary': _summary(config),
            'native_web_search': native_web_search,
            **({'installation': installation} if installation is not None else {}),
        }, env, [str(library_path), rows], expected_base)

    def preview(self, body):
        status, payload = self._prepare_create(body)
        if status != 200:
            return status, payload
        from harnessgrad.customization.workflow.artifacts import basic_check
        from harnessgrad.customization.workflow.plugin_delivery import plugin_availability

        config, _, display, env, (_, rows), _ = payload
        try:
            valid = not basic_check(config['harness'])
        except _ERRORS:
            valid = False
        if valid:
            try:
                availability = plugin_availability(config['harness'], config.get('plugins', {}), config['protocol'],
                                                   rows, env=env)
            except _ERRORS:
                return _error(503, 'domain-plugin-catalog-unavailable', 'Plugin availability could not be determined.',
                              field='operator')
            return 200, {'ok': True, 'native_web_search': display['native_web_search'],
                         'plugin_availability': availability,
                         **({'installation': display['installation']} if 'installation' in display else {})}
        return _error(400, 'domain-harness-incompatible',
                      'Prepare a compatible Base Harness on the Console host and try again.', field='config.harness')

    def create(self, body):
        from harnessgrad.customization.workflow import timeline

        started = time.monotonic()
        status, payload = self._prepare_create(body, launch=True)
        if status != 200:
            _LOG.warning('Customization preflight rejected (%s, HTTP %s, %.2fs).',
                         payload['error'], status, time.monotonic() - started)
            return status, payload
        config, mode, display, env, plugin_snapshot, expected_base = payload
        request = {'config': config, 'plugin_snapshot': plugin_snapshot}
        if expected_base is not None:
            request['expected_base'] = expected_base
        if mode == 'run' and (probe := _actor_preflight_request(config, config['harness'], env)):
            request['actor_preflight'] = probe
        try:
            self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
            run = self.root / uuid.uuid4().hex
            run.mkdir(mode=0o700)
            control = _control_path(run)
            control.mkdir(parents=True, mode=0o700)
            (control / 'controller.lock').touch(mode=0o600, exist_ok=False)
            timeline.record('preflight', 'completed', directory=run, action=mode, elapsed_s=time.monotonic() - started)
            return self._submit(run, mode, request, display=display, env=env)
        except _ERRORS:
            return _error(503, 'domain-create-failed', 'The Console could not reserve a domain run.')

    def action(self, run_id, action, body):
        fields = {'step': set(), 'resume': {'recovery_note', 'workflow_model_change'}, 'pause': set(),
                  'add-reference': {'source'}, 'retry-reference': {'source_id', 'replacement'}, 'rename': {'title'},
                  'frontend-generate': {'mode', 'title', 'version', 'skip_plugin_activation', 'copy_auth'},
                  'frontend-launch': {'port'}, 'frontend-stop': set()}
        if action not in fields:
            return _error(404, 'domain-action-not-found', 'The domain action was not found.')
        if not isinstance(body, dict) or set(body) - fields[action]:
            return _error(400, 'bad-domain-action', 'The action contains unsupported fields.')
        if action == 'resume' and 'recovery_note' in body:
            note = body['recovery_note']
            if not isinstance(note, str) or not note.strip():
                return _error(400, 'bad-recovery-note', 'The optional recovery note must be nonempty text.')
        if action == 'resume' and 'workflow_model_change' in body:
            token = body['workflow_model_change']
            if not isinstance(token, str) or not _SHA256.fullmatch(token):
                return _error(400, 'bad-domain-action', 'Confirm the workflow model shown for this run.')
        if action == 'add-reference':
            from harnessgrad.customization.workflow.contracts import source_declaration

            try:
                source = body.get('source')
                if not isinstance(source, dict) or len(source) != 1 or set(source) - {'path', 'url', 'text'}:
                    raise ValueError('invalid new reference')
                body = {'source': source_declaration({'id': 'source-' + uuid.uuid4().hex, **source}, base=self.platform)}
            except (OSError, ValueError):
                return _error(400, 'domain-add-reference-invalid', 'Supply one new reference as a path, URL or text.')
        if action == 'retry-reference':
            from harnessgrad.customization.workflow.contracts import identifier, source_declaration

            try:
                source_id = identifier(body.get('source_id'))
                if 'replacement' in body:
                    replacement = body['replacement']
                    if not isinstance(replacement, dict) or len(replacement) != 1 or set(replacement) - {'path', 'url', 'text'}:
                        raise ValueError('invalid replacement')
                    checked = source_declaration({'id': source_id, **replacement}, base=self.platform)
                    checked.pop('id')
                    body = {**body, 'replacement': checked}
            except (OSError, ValueError):
                return _error(400, 'domain-reference-invalid', 'Supply one replacement path, URL or text.')
        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            if action == 'pause':
                return self._request_pause(run)
            if action == 'frontend-generate':
                return self._frontend.generate(run_id, run, body)
            if action == 'frontend-launch':
                return self._frontend.launch(run_id, run, body)
            if action == 'frontend-stop':
                return self._frontend.stop(run_id)
            if action == 'rename':
                return self._rename(run, body.get('title'))
            return self._submit(run, action, body)
        except _ERRORS:
            return _error(503, 'domain-action-unavailable', 'The domain action could not be started.')

    def _rename(self, run, value):
        from harnessgrad.customization.workflow.store import atomic, lock

        try:
            title = _title(value)
        except ValueError:
            title = None
        if not title:
            return _error(400, 'bad-domain-title', 'Enter a single-line run name of up to 80 characters.', field='title')
        control = _control_path(run)
        # The running controller owns command.json and rewrites it on exit.
        with lock(control / 'title.lock'):
            atomic(control / 'title.json', {'title': title})
        return self.detail(run.name)

    def _request_pause(self, run):
        from harnessgrad.customization.workflow.store import Store, atomic, lock

        control = _control_path(run)
        with lock(control / 'preflight.lock'):
            receipt = _read(control / 'command.json')
            if receipt['status'] == 'paused':
                return self.detail(run.name)
            command_id = receipt.get('command_id')
            if ((receipt['action'] not in ('run', 'resume') and not _preflight_pending(receipt))
                    or receipt['status'] != 'running' or not command_id or not _controller_active(control)):
                return _error(409, 'domain-pause-unavailable', 'There is no active automatic run to pause.')
            # The command-bound signal survives an earlier checkpoint being cleared on resume.
            if not _pause_requested(control, command_id):
                atomic(control / 'pause.json', {'command_id': command_id})
            Store(run).request_pause()
        status, detail = self.detail(run.name)
        return (202 if status == 200 and detail['active'] else status), detail

    def _submit(self, run, action, request, *, display=None, env=None):
        from harnessgrad.customization.workflow import timeline
        from harnessgrad.customization.workflow.store import Store

        control = _control_path(run)
        try:
            lease = _claim(control / 'controller.lock')
        except BlockingIOError:
            return _error(409, 'domain-run-active', 'Another action is active for this domain run.')
        try:
            state, stage = {}, None
            if action not in ('init', 'run'):
                state = _read(run / 'state.json', default={})
                stage = state.get('stage')
                if stage is None:
                    return _error(409, 'domain-not-initialized', 'Create a new domain run after correcting the initialization issue.')
            if action == 'retry-reference':
                reference = next((row for row in _reference_status(state, run)
                                  if row['id'] == request['source_id']), {})
                if not reference.get('retryable'):
                    return _error(409, 'domain-reference-not-retryable',
                                  'Only failed references can be retried at an idle or paused construction checkpoint.')
                if 'replacement' in request and not reference.get('replaceable'):
                    return _error(409, 'domain-reference-snapshot-exists',
                                  'Retry the reference to use the copy already saved in this run.')
            if action == 'add-reference' and not _intervention_boundary(state, run):
                return _error(409, 'domain-add-reference-unavailable', 'Add a reference when the run is idle and unfrozen.')
            if stage == 'frozen':
                if request.get('workflow_model_change'):
                    return _error(409, 'domain-workflow-model-change-unavailable', 'A frozen run cannot change models.')
                problem = self._repair_bundle(run, action)
            elif action == 'step' and (stage in ('incomplete', 'scoring_blocked', 'main_blocked')
                                       or Store(run).pause_requested()):
                return _error(409, 'domain-action-unavailable', 'This action is unavailable at the current workflow stage.')
            else:
                if env is None:
                    with timeline.span('preflight', directory=run, action=action) as preflight:
                        env, problem = self._action_environment(
                            state, action, stage, run=run, workflow_model_change=request.get('workflow_model_change'))
                        if problem:
                            preflight.update(status='rejected', code=problem[1]['error'])
                            return problem
                if state and (probe := self._action_actor_preflight(state, action, env)):
                    request = {**request, 'actor_preflight': probe}
                problem = self._launch_command(run, control, lease, action, request, display=display, env=env)
            if problem:
                return problem
        finally:
            # Keep the open-file-description lock held by the detached controller.
            os.close(lease)
        status, detail = self.detail(run.name)
        return (202 if status == 200 and stage != 'frozen' else status), detail

    def _action_environment(self, state, action, stage, *, run, workflow_model_change=None):
        harness = state['current']['path']
        try:
            env = self.model_environment(harness=harness)
        except (OSError, ValueError):
            return None, _error(503, 'domain-environment-unavailable',
                                'The operator-configured domain environment file is unavailable.')
        if action in ('add-reference', 'retry-reference'):
            return env, None
        problem = _resume_model_problem(state, env)
        if workflow_model_change or (problem and problem[1]['error'] == 'domain-workflow-model-changed'):
            model_choice = _workflow_model_choice(state, env, run)
            if workflow_model_change:
                if not model_choice or workflow_model_change != model_choice['token']:
                    if problem and problem[1]['error'] == 'domain-actor-model-changed':
                        return None, problem
                    status, payload = _error(409, 'domain-workflow-model-change-unavailable',
                                             'Refresh the run before switching its workflow model.', field='operator')
                    return None, (status, {**payload, 'workflow_model_change': model_choice})
            elif model_choice:
                problem[1]['workflow_model_change'] = model_choice
        if not workflow_model_change and problem:
            return None, problem
        # A single source-loading step does not use a model.
        if action == 'step' and stage == 'sources':
            return env, None
        config = state['config']
        if problem := _run_environment_problem(config, env, harness, state=state):
            return None, problem
        return env, None

    @staticmethod
    def _action_actor_preflight(state, action, env):
        first_model_step = action == 'step' and state['stage'] != 'sources' and not any(
            event['kind'] == 'job_completed' and event.get('role') != 'sources' for event in state['events'])
        starting_without_measurements = action == 'resume' and not state['train_measurements']
        if not state['pending'] and (first_model_step or starting_without_measurements):
            return _actor_preflight_request(state['config'], state['current']['path'], env)
        return None

    @staticmethod
    def _repair_bundle(run, action):
        from harnessgrad.customization.workflow.plugin_delivery import repair_frozen
        from harnessgrad.customization.workflow.store import Store

        if action == 'resume':
            store = Store(run)
            with store.transaction():
                state = store.read()
                if state['stage'] == 'frozen' and repair_frozen(store, state):
                    return None
        return _error(409, 'domain-action-unavailable', 'This action is unavailable at the current workflow stage.')

    def _launch_command(self, run, control, lease, action, request, *, display, env):
        from harnessgrad.customization.workflow import timeline
        from harnessgrad.customization.workflow.contracts import digest
        from harnessgrad.customization.workflow.store import atomic

        previous = _read(control / 'command.json', default={})
        if display is None:
            display = {key: previous[key] for key in ('title', 'summary', 'native_web_search', 'installation')
                       if key in previous}
        now = time.time()
        receipt = {'action': action, 'status': 'running', 'started_at': now, 'command_id': uuid.uuid4().hex,
                   'created_at': previous.get('created_at', now), 'request_sha256': digest(request), **display}
        if 'actor_preflight' in request:
            receipt['actor_preflight'] = {'status': 'pending'}
        if action in ('step', 'add-reference', 'retry-reference') and (
                previous.get('status') == 'paused' or previous.get('paused_checkpoint')):
            receipt['paused_checkpoint'] = True
        atomic(control / 'request.json', request)
        atomic(control / 'command.json', receipt)
        command_fields = {'action': action, 'command_id': receipt['command_id']}
        timeline.record('control', 'scheduled', directory=run, **command_fields)
        try:
            # Inherit the exact checked profile without persisting credentials or
            # applying dotenv settings to Python's startup environment.
            with tempfile.TemporaryFile(mode='w+', encoding='utf-8') as resolved:
                json.dump(env, resolved)
                resolved.seek(0)
                fd = resolved.fileno()
                argv = [sys.executable, '-m', 'console.domain.workflow', str(run), str(lease), str(fd)]
                log_fd = os.open(control / 'worker.log', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
                with os.fdopen(log_fd, 'ab') as log:
                    process = subprocess.Popen(
                        argv,
                        stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                        cwd=self.platform, env=self.environment,
                        start_new_session=True, pass_fds=(lease, fd))
        except (OSError, ValueError):
            atomic(control / 'command.json', {**receipt, 'status': 'failed', 'failure': 'spawn',
                                               'finished_at': time.time()})
            timeline.record('control', 'failed', directory=run, code='spawn_failed', **command_fields)
            return _error(503, 'domain-controller-unavailable', 'The Console could not start the domain command.')

        def reap():
            exit_code = process.wait()
            try:
                saved = _read(control / 'command.json', default={})
            except _ERRORS:
                saved = {}
            if saved.get('command_id') == receipt['command_id'] and saved.get('status') == 'running':
                reason = {'signal': -exit_code} if exit_code < 0 else {'exit_code': exit_code}
                timeline.record('control', 'interrupted', directory=run, elapsed_s=time.time() - now,
                                code='controller_exit_without_result', **command_fields, **reason)

        threading.Thread(target=reap, daemon=True).start()
        return None


def _run_actor_preflight(run, receipt, inputs, env):
    from harnessgrad.customization.workflow import actor_preflight, timeline
    from harnessgrad.customization.workflow.store import Store, atomic, lock

    control = _control_path(run)
    store = Store(run)
    previously_paused = receipt['action'] == 'resume' and store.pause_requested()

    def cancelled():
        return (_pause_requested(control, receipt['command_id'])
                or (not previously_paused and store.pause_requested()))

    with timeline.span('preflight', directory=run, action=receipt['action'], command_id=receipt['command_id'],
                       operation='answer_model', timeout_s=inputs['timeout']) as activity:
        result = actor_preflight.probe_harness(
            inputs['harness'], env, platform=Path.cwd(), network=inputs['network'], timeout=inputs['timeout'],
            request_timeout=inputs['request_timeout'], pause_requested=cancelled)
        with lock(control / 'preflight.lock'):
            if cancelled() or result.get('code') == 'cancelled':
                status = 'cancelled'
                activity.update(status=status, code='cancelled')
            elif result.get('ok') is True:
                status = 'passed'
                activity['protocol'] = result['protocol']
            else:
                status = 'failed'
                activity.update(status='timeout' if result.get('code') == 'timeout' else 'failed',
                                code=result.get('code'), protocol=result.get('protocol'), status_code=result.get('status'))
            receipt['actor_preflight'] = {'status': status}
            if status == 'failed':
                receipt['actor_preflight']['result'] = result
            if status == 'passed':
                atomic(control / 'command.json', receipt)
    return status


def _worker(run, lease, environment):
    """Keep the inherited lock for one CLI command and publish its private receipt."""
    from harnessgrad.customization.workflow import timeline
    from harnessgrad.customization.workflow.contracts import digest
    from harnessgrad.customization.workflow.engine import Workflow
    from harnessgrad.customization.workflow.store import atomic
    from harnessgrad.entrypoints.domain_customization import advance

    control = _control_path(run)
    with os.fdopen(lease, 'rb'):
        receipt = _read(control / 'command.json')
        action = receipt['action']
        fields = {'action': action, 'command_id': receipt['command_id']}
        started = time.monotonic()
        timeline.record('control', 'started', directory=run, **fields)
        failure = 'initialization' if action in ('init', 'run') else 'execution'
        outcome = 'failed'
        try:
            request = _read(control / 'request.json')
            if digest(request) != receipt['request_sha256']:
                raise ValueError('the saved domain command inputs changed')
            with os.fdopen(environment, encoding='utf-8') as resolved:
                env = json.load(resolved)
            if 'actor_preflight' in request:
                failure = 'preflight'
                checked = _run_actor_preflight(run, receipt, request['actor_preflight'], env)
                if checked == 'cancelled':
                    outcome = 'paused'
                    return 0
                if checked == 'failed':
                    return 1
                failure = 'initialization' if action == 'run' else 'execution'
            flow = Workflow(run, env=env)
            if action in ('init', 'run'):
                flow.initialize(request['config'], plugin_snapshot=request.get('plugin_snapshot'),
                                expected_base=request.get('expected_base'))
            if action == 'init':
                outcome = 'completed'
            elif action in ('add-reference', 'retry-reference'):
                if action == 'add-reference':
                    flow.add_reference(request['source'], base=Path.cwd())
                else:
                    flow.retry_reference(request['source_id'], replacement=request.get('replacement'), base=Path.cwd())
                while flow.step() == 'running':
                    time.sleep(0.5)
                outcome = 'completed'
            else:
                failure = 'execution'
                outcome, report = advance(flow, command=action,
                    recovery_note=request.get('recovery_note'),
                    workflow_model_change=bool(request.get('workflow_model_change')),
                    pause_requested=lambda: _pause_requested(control, receipt.get('command_id')))
                print(json.dumps(report, ensure_ascii=False, indent=2))
        except _ERRORS as exc:
            print(f'Domain command failed: {exc}', file=sys.stderr)
        finally:
            atomic(control / 'command.json', {**receipt, 'status': outcome,
                                               'failure': failure if outcome == 'failed' else None,
                                               'finished_at': time.time()})
            status = 'failed' if outcome in ('scoring_blocked', 'main_blocked') else outcome
            timeline.record('control', status, directory=run, elapsed_s=time.monotonic() - started,
                            code=failure if outcome == 'failed' else outcome, **fields)
        return int(outcome == 'failed')


if __name__ == '__main__':
    raise SystemExit(_worker(Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])))
