"""Console-owned lifecycle and aggregate views for the domain workflow."""
from __future__ import annotations

import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
import uuid


_ID = re.compile(r'[0-9a-f]{32}')
_SHA256 = re.compile(r'[0-9a-f]{64}')
_STAGES = frozenset('''adapt accept analyze build check_relations check_scorers diagnostic
    discover_sources edit frozen helper import improve_proposal incomplete plan publish
    publish_imports research review_finish review_mapping solve sources train
    validate_candidate validate_current verify'''.split())
_OPERATIONS = _STAGES | {'agent', 'measure', 'map_import', 'research_sources'}
_ACTIONS = {'init', 'run', 'step', 'resume', 'test'}
_FINAL_STATES = {'running', 'completed', 'incomplete'}
_COMPARISON_REASONS = {'accepted', 'hard_constraint', 'no_improvement', 'insufficient_evidence'}
_ERRORS = (OSError, ValueError, KeyError, TypeError, RuntimeError, AttributeError, OverflowError, ImportError)


def _error(status, code, detail, *, field=None):
    payload = {'error': code, 'detail': detail}
    if field:
        payload['field'] = field
    return status, payload


def _control_path(run):
    # The workflow excludes all of jobs/ from candidate and final-test mounts.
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


def _summary(config):
    return {
        'source_count': len(config.get('sources', [])),
        'import_count': len(config['data'].get('imports', [])),
        'questions': config['data']['questions'],
        'trials': config['execution']['trials'],
    }


def _readable(path, *, directory=False, domain_file=False):
    try:
        info = path.stat()
    except OSError:
        return False
    if directory:
        return stat.S_ISDIR(info.st_mode) and os.access(path, os.R_OK | os.X_OK)
    return (stat.S_ISREG(info.st_mode) and os.access(path, os.R_OK)
            and (not domain_file or (info.st_nlink == 1 and info.st_size <= 2 * 1024 * 1024)))


def _validate_run_models(config, env):
    from methods.endpoint_client import validate_config

    roles = ['METHOD']
    if any(rule['kind'] == 'rubric' for rule in config['protocol'].get('turn_scoring', [])):
        roles.append('JUDGE')
        if any(key.startswith('HG_JUDGE_REVIEW_') for key in env):
            roles.append('JUDGE_REVIEW')
    for role in roles:
        prefix = f'HG_{role}_'
        if not env.get(prefix + 'MODEL', '').strip():
            raise ValueError('missing domain model')
        validate_config(base_url=env.get(prefix + 'BASE_URL', ''), api_key=env.get(prefix + 'API_KEY', ''),
                        timeout=config['execution']['request_timeout_s'])


def _scores(report):
    if report is None:
        return None
    return {'score': _metric(report.get('score')), 'count': _count(report.get('count'))}


def _absolute(value):
    if not isinstance(value, str) or not value or '\x00' in value or not Path(value).is_absolute():
        raise ValueError('expected an absolute path')
    return Path(value)


def operator_environment(environment):
    from harnessgrad.env_file import read_env_file

    result = dict(environment)
    if value := result.get('HG_CONSOLE_DOMAIN_ENV_FILE'):
        path = _absolute(value)
        if not _readable(path):
            raise ValueError('operator domain environment file is unavailable')
        result.update(read_env_file(path))
    return result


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
    progress = _read(run / 'jobs' / pending['id'] / 'progress.json', default={})
    return {'operation': operation if operation in _OPERATIONS else 'working',
            'completed': _count(progress.get('completed')), 'total': _count(progress.get('total'))}


def _comparison(row):
    reason = row.get('reason')
    return {'attempt': _count(row.get('attempt')), 'adopted': row['adopted'] is True,
            'incumbent_score': _metric(row['baseline']['score']),
            'candidate_score': _metric(row['candidate']['score']),
            'gain': _metric(row['delta']), 'p_value': _metric(row['p_value']),
            'reason': reason if reason in _COMPARISON_REASONS else None}


def _validation(state):
    if not state.get('validation_measurements'):
        return None
    from harnessgrad.customization.workflow.acceptance import summary
    from harnessgrad.customization.workflow.contracts import digest

    rows = state['dataset']['validation']
    version = state.get('validation_version')
    if version and digest(rows) != version['sha256']:
        raise ValueError('validation data changed')
    return _scores(summary(rows, state['validation_measurements'], state['config']['execution']['trials']))


def _public_command(receipt, active):
    action, status = receipt['action'], receipt['status']
    if action not in _ACTIONS or status not in ('running', 'completed', 'failed'):
        raise ValueError('invalid controller receipt')
    if status == 'running' and not active:
        status = 'interrupted'
    result = {'action': action, 'status': status}
    if status == 'interrupted':
        result['error_code'] = 'interrupted'
        result['error'] = 'The Console controller ended before recording an outcome.'
    elif status == 'failed':
        errors = {
            'spawn': 'The Console controller could not start.',
            'initialization': 'Initialization failed. Check the harness, declared inputs, and operator configuration.',
            'execution': 'The domain command did not complete. Check the private workflow records on the Console host.',
        }
        failure = receipt.get('failure')
        result['error_code'] = failure if failure in errors else 'failed'
        result['error'] = errors.get(failure, 'The domain command failed.')
    return result


class DomainWorkflow:
    def __init__(self, root, platform, environment, *, installed_source=None):
        self.root = Path(root).resolve()
        self.platform = Path(platform).resolve()
        self.environment = dict(environment)
        self.installed_source = installed_source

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
        return 200, {'harnesses': list(self._base_harness_paths())}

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
                status, record = self.detail(entry.name)
                if status == 200:
                    runs.append(record)
            return 200, {'runs': sorted(runs, key=lambda row: (row['created_at'] or 0, row['id']), reverse=True)}
        except FileNotFoundError:
            return 200, {'runs': []}
        except OSError:
            return _error(503, 'domain-root-unavailable', 'The domain run root is unavailable.')

    def detail(self, run_id):
        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            control = _control_path(run)
            active = _controller_active(control)
            return 200, self._detail(run, active)
        except _ERRORS:
            return _error(503, 'domain-state-unavailable', 'The domain run state could not be read.')

    def _detail(self, run, active):
        from harnessgrad.customization.workflow.contracts import identifier

        receipt = _read(_control_path(run) / 'command.json')
        command = _public_command(receipt, active)
        state = _read(run / 'state.json', default={})
        final_root = run / 'final-test'
        final = _read(final_root / 'state.json', default={})
        final_status = final.get('stage', 'not_run')
        if final_status != 'not_run' and final_status not in _FINAL_STATES:
            raise ValueError('invalid final status')
        stage = state.get('stage', 'initializing' if active else 'initialization_failed')
        if state and stage not in _STAGES:
            stage = 'unknown'
        history = [row for row in state.get('history', []) if row.get('kind') == 'acceptance']
        comparisons = [_comparison(row) for row in history[-20:]]
        sha = state.get('current', {}).get('sha256')
        failure = state.get('failed_operation')
        failed_operation = (failure.get('stage') or failure.get('awaiting')) if isinstance(failure, dict) else None
        summary = receipt.get('summary')
        if summary is None and state.get('config'):
            summary = _summary(state['config'])
        base = state.get('base_harness')
        try:
            base_name = identifier(base.get('name') if isinstance(base, dict) else None)
        except ValueError:
            base_name = None
        return {
            'id': run.name, 'stage': stage, 'phase': _count(state.get('phase')),
            'title': _title(receipt.get('title') or ''),
            'base_harness_name': base_name,
            'summary': {key: _count(summary.get(key)) for key in
                        ('source_count', 'import_count', 'questions', 'trials')} if summary else None,
            'failed_operation': (failed_operation if state.get('error') and isinstance(failed_operation, str)
                                 and failed_operation in _OPERATIONS else None),
            'attempt': _count(state.get('attempt')),
            'current_sha256': sha if isinstance(sha, str) and _SHA256.fullmatch(sha) else None,
            'data_counts': {side: len(state.get('dataset', {}).get(side, []))
                            for side in ('train', 'validation')},
            'validation': _validation(state), 'comparison': comparisons[-1] if comparisons else None,
            'comparisons': comparisons,
            'final_test': final_status,
            'final_result': _scores(_read(final_root / 'report.json')) if final_status == 'completed' else None,
            'job': _published_job(final_root, final) if final_status == 'running' else _published_job(run, state),
            'progress': {'completed_comparisons': len(history),
                         'adopted_candidates': sum(row.get('adopted') is True for row in history)},
            'issue': 'The workflow recorded an unsuccessful operation.' if state.get('error') else None,
            'active': active, 'command': command,
            'created_at': _metric(receipt.get('created_at')),
            'updated_at': max(filter(None, (_metric(state.get('updated_at')), _metric(receipt.get('finished_at')),
                                             _metric(receipt.get('started_at')))), default=None),
        }

    def _environment_available(self):
        value = self.environment.get('HG_CONSOLE_DOMAIN_ENV_FILE')
        return not value or _readable(_absolute(value))

    def _prepare_create(self, body):
        """Inspect the submitted configuration without creating a run or starting work."""
        if not isinstance(body, dict) or set(body) - {'config', 'base_dir', 'base_harness', 'mode', 'title'}:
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
        try:
            from harnessgrad.customization.workflow.contracts import configuration, model_identity

            config = configuration(raw, base=base)
        except (ValueError, OSError, KeyError, TypeError, RuntimeError, RecursionError, OverflowError):
            return _error(400, 'bad-domain-config', 'The configuration does not match harnessgrad.domain.v1. Check its fields and input paths.',
                          field='config')
        harness = Path(config['harness'])
        if self._overlaps_run_root(harness):
            return _error(400, 'domain-harness-overlap', 'The Harness and domain run root must be separate directories.',
                          field='config.harness')
        inputs = [(harness, 'config.harness', True)]
        for group, rows in [('sources', config['sources']), ('data.imports', config['data'].get('imports', []))]:
            inputs.extend((Path(row['path']), f'config.{group}[{i}].path', False)
                          for i, row in enumerate(rows) if 'path' in row)
        if library := config.get('plugins', {}).get('library'):
            inputs.append((Path(library), 'config.plugins.library', True))
        for path, field, directory in inputs:
            if not _readable(path, directory=directory, domain_file=not directory):
                return _error(400, 'domain-input-unavailable', 'The declared input is unavailable on the Console host.', field=field)
        try:
            env = operator_environment(self.environment)
        except (OSError, ValueError):
            return _error(503, 'domain-environment-unavailable', 'The operator-configured domain environment file is unavailable.',
                          field='operator')
        if selected_base is not None:
            try:
                prepared = self._prepared_base_harness(selected_base, harness, env)
            except (OSError, ValueError, KeyError, TypeError, RuntimeError):
                return _error(400, 'domain-harness-unprepared',
                              'No prepared installation is available for the selected Base Harness on the Console host.',
                              field='config.harness')
            if self._overlaps_run_root(prepared):
                return _error(400, 'domain-harness-overlap', 'The Harness and domain run root must be separate directories.',
                              field='config.harness')
            config['harness'] = str(prepared)
        try:
            model_identity(env)
            if mode == 'run':
                _validate_run_models(config, env)
        except (ValueError, RuntimeError):
            return _error(503, 'domain-models-unavailable', 'Check the domain model names, endpoints and credentials in the operator configuration.',
                          field='operator')
        if mode == 'run':
            from harnessgrad.orchestration.readiness import sandbox_check

            if not shutil.which('git', path=env.get('PATH', os.defpath)) or not sandbox_check().ok:
                return _error(503, 'domain-platform-unavailable',
                              'Running the domain workflow requires Git and a working Bubblewrap sandbox on the Console host.',
                              field='operator')
        return 200, (config, mode, {'title': title, 'summary': _summary(config)})

    def preview(self, body):
        status, payload = self._prepare_create(body)
        return (200, {'ok': True}) if status == 200 else (status, payload)

    def create(self, body):
        status, payload = self._prepare_create(body)
        if status != 200:
            return status, payload
        config, mode, display = payload
        try:
            self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
            run = self.root / uuid.uuid4().hex
            run.mkdir(mode=0o700)
            control = _control_path(run)
            control.mkdir(parents=True, mode=0o700)
            (control / 'controller.lock').touch(mode=0o600, exist_ok=False)
            return self._submit(run, mode, {'config': config}, display=display)
        except _ERRORS:
            return _error(503, 'domain-create-failed', 'The Console could not reserve a domain run.')

    def action(self, run_id, action, body):
        if action not in ('step', 'resume', 'test'):
            return _error(404, 'domain-action-not-found', 'The domain action was not found.')
        fields = {'step': set(), 'resume': {'recovery_note'}, 'test': {'dataset', 'resume'}}
        if not isinstance(body, dict) or set(body) - fields[action]:
            return _error(400, 'bad-domain-action', 'The action contains unsupported fields.')
        if action == 'resume' and 'recovery_note' in body:
            note = body['recovery_note']
            if not isinstance(note, str) or not note.strip():
                return _error(400, 'bad-recovery-note', 'The optional recovery note must be nonempty text.')
        if action == 'test':
            try:
                _absolute(body.get('dataset'))
            except ValueError:
                return _error(400, 'bad-final-dataset', 'Enter an absolute final dataset path on the Console host.')
            if type(body.get('resume', False)) is not bool:
                return _error(400, 'bad-final-resume', 'Final test resume must be a boolean.')
        try:
            run = self._run(run_id)
            if run is None:
                return _error(404, 'domain-run-not-found', 'The domain run was not found.')
            return self._submit(run, action, body)
        except _ERRORS:
            return _error(503, 'domain-action-unavailable', 'The domain action could not be started.')

    def _submit(self, run, action, request, *, display=None):
        from harnessgrad.customization.workflow.contracts import digest
        from harnessgrad.customization.workflow.store import atomic

        control = _control_path(run)
        try:
            lease = _claim(control / 'controller.lock')
        except BlockingIOError:
            return _error(409, 'domain-run-active', 'Another action is active for this domain run.')
        try:
            previous = _read(control / 'command.json', default={})
            if action not in ('init', 'run'):
                problem = self._check_action(run, action, request)
                if problem:
                    return problem
                try:
                    if not self._environment_available():
                        raise ValueError('environment file unavailable')
                except (OSError, ValueError):
                    return _error(503, 'domain-environment-unavailable', 'The operator-configured domain environment file is unavailable.')
            now = time.time()
            if display is None:
                display = {key: previous[key] for key in ('title', 'summary') if key in previous}
            receipt = {'action': action, 'status': 'running', 'started_at': now,
                       'created_at': previous.get('created_at', now), 'request_sha256': digest(request), **display}
            atomic(control / 'request.json', request)
            atomic(control / 'command.json', receipt)
            try:
                log_fd = os.open(control / 'worker.log', os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
                with os.fdopen(log_fd, 'ab') as log:
                    process = subprocess.Popen(
                        [sys.executable, '-m', 'console.domain.workflow', str(run), str(lease)],
                        stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                        cwd=self.platform, env=self.environment, start_new_session=True, pass_fds=(lease,))
            except (OSError, ValueError):
                atomic(control / 'command.json', {**receipt, 'status': 'failed', 'failure': 'spawn',
                                                   'finished_at': time.time()})
                return _error(503, 'domain-controller-unavailable', 'The Console could not start the domain command.')
            threading.Thread(target=process.wait, daemon=True).start()
        finally:
            # Keep the open-file-description lock held by the detached controller.
            os.close(lease)
        status, detail = self.detail(run.name)
        return (202 if status == 200 else status), detail

    @staticmethod
    def _check_action(run, action, request):
        state = _read(run / 'state.json', default={})
        stage = state.get('stage')
        if stage is None:
            return _error(409, 'domain-not-initialized', 'Create a new domain run after correcting the initialization issue.')
        if action == 'test':
            if stage != 'frozen':
                return _error(409, 'domain-not-frozen', 'A final test requires a frozen domain run.')
            final = _read(run / 'final-test' / 'state.json', default={}).get('stage', 'not_run')
            if final == 'completed' or (final != 'running' and request.get('resume', False) != (final == 'incomplete')):
                return _error(409, 'domain-final-action-unavailable', 'Use resume only for an incomplete final test.')
        elif stage == 'frozen' or (stage == 'incomplete' and action == 'step'):
            return _error(409, 'domain-action-unavailable', 'This action is unavailable at the current workflow stage.')
        return None


def _worker(run, lease):
    """Keep the inherited lock for one CLI command and publish its private receipt."""
    from harnessgrad.customization.workflow.contracts import digest
    from harnessgrad.customization.workflow.store import atomic
    from harnessgrad.entrypoints.domain_customization import main

    control = _control_path(run)
    with os.fdopen(lease, 'rb'):
        receipt = _read(control / 'command.json')
        action = receipt['action']
        failure = 'initialization' if action in ('init', 'run') else 'execution'
        exit_code = 1
        try:
            request = _read(control / 'request.json')
            if digest(request) != receipt['request_sha256']:
                raise ValueError('the saved domain command inputs changed')
            env_file = os.environ.get('HG_CONSOLE_DOMAIN_ENV_FILE')
            if env_file and not _absolute(env_file).is_file():
                raise ValueError('operator domain environment file is unavailable')
            if action in ('init', 'run'):
                from harnessgrad.customization.workflow.engine import Workflow
                Workflow(run, env=operator_environment(os.environ)).initialize(request['config'])
            if action == 'init':
                exit_code = 0
            else:
                failure = 'execution'
                args = ['resume' if action == 'run' else action, '--run-dir', str(run)]
                if env_file:
                    args.extend(['--env-file', env_file])
                if action == 'resume' and 'recovery_note' in request:
                    args.append('--recovery-note=' + request['recovery_note'])
                if action == 'test':
                    args.extend(['--dataset', request['dataset']])
                    if request.get('resume'):
                        args.append('--resume')
                exit_code = main(args)
        except _ERRORS as exc:
            print(f'Domain command failed: {exc}', file=sys.stderr)
        finally:
            atomic(control / 'command.json', {**receipt, 'status': 'failed' if exit_code else 'completed',
                                               'failure': failure if exit_code else None, 'finished_at': time.time()})
        return exit_code


if __name__ == '__main__':
    raise SystemExit(_worker(Path(sys.argv[1]), int(sys.argv[2])))
