"""Atomic run state and durable, reconnectable subprocess jobs (Linux)."""
from __future__ import annotations

from contextlib import contextmanager, suppress
import fcntl
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

from .contracts import digest, encode, read_json
from . import public_summary, timeline

_PAUSE_FILE = 'pause.json'


def atomic(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.write-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            output.write(encode(value) + '\n')
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


@contextmanager
def lock(path, *, blocking=True):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        try:
            yield
        finally:
            fcntl.flock(stream, fcntl.LOCK_UN)


def process_identity(pid):
    try:
        fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
        if fields[0] == 'Z':
            return None
        return {'pid': pid, 'start': fields[19],
                'boot': Path('/proc/sys/kernel/random/boot_id').read_text().strip()}
    except (OSError, IndexError):
        return None


def alive(identity):
    return bool(identity and process_identity(identity['pid']) == identity)


def group_active(pgid):
    if not isinstance(pgid, int) or pgid <= 1:
        return False
    for path in Path('/proc').glob('[0-9]*/stat'):
        try:
            fields = path.read_text().rsplit(')', 1)[1].split()
            if fields[0] != 'Z' and int(fields[2]) == pgid:
                return True
        except (OSError, ValueError, IndexError):
            continue
    return False


def job_fields(state, request):
    kind = request['kind']
    payload = request['payload']
    context = payload.get('context', {})
    fields = {'job': request['id'], 'role': payload.get('role', kind),
              'operation': state.get('awaiting') or kind}
    if scenarios := context.get('planned_scenarios'):
        fields['scenario_ids'] = [item['id'] for item in scenarios]
        batches = state.get('data_plan', {}).get('batches', [])
        if batches:
            selected = set(fields['scenario_ids'])
            for position, batch in enumerate(batches, start=1):
                if selected.issubset(batch):
                    fields.update(batch=position, batch_count=len(batches))
                    break
    if kind == 'sources' and isinstance(sources := payload.get('sources'), list):
        fields['total'] = len(sources)
        if fields['operation'] == 'retry_reference' and len(sources) == 1 and isinstance(sources[0], dict):
            fields['source_id'] = sources[0].get('id')
    elif questions := payload.get('questions') or context.get('questions'):
        fields['total'] = len(questions)
    elif type(context.get('count')) is int:
        fields['total'] = context['count']
    if context.get('purpose') in ('initial', 'train', 'validation'):
        fields['purpose'] = context['purpose']
    return fields


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._worker_process = None

    def read(self):
        return read_json(self.root / 'state.json')

    def save(self, state):
        state['updated_at'] = time.time()
        path = self.root / 'state.json'
        atomic(path, state)
        # The authoritative state is durable independently of this read cache.
        with suppress(OSError, ValueError, KeyError, TypeError, AttributeError, OverflowError):
            atomic(self.root / public_summary.SUMMARY_FILE, {
                'state_revision': public_summary.state_revision(path),
                'summary': public_summary.build(state),
            })

    @contextmanager
    def transaction(self):
        with lock(self.root / '.scheduler.lock'):
            yield

    def request_pause(self):
        """Signal the scheduler and workers without waiting for the scheduler lock."""
        with lock(self.root / '.pause.lock'):
            if self.pause_requested():
                return False
            atomic(self.root / _PAUSE_FILE, {'requested_at': time.time()})
            timeline.record('workflow', 'pausing', directory=self.root, code='pause_requested')
        return True

    def pause_requested(self):
        return (self.root / _PAUSE_FILE).is_file()

    def clear_pause(self):
        with lock(self.root / '.pause.lock'):
            (self.root / _PAUSE_FILE).unlink(missing_ok=True)

    def event(self, state, kind, **fields):
        state['events'].append({'sequence': len(state['events']), 'time': time.time(),
                                'kind': kind, **fields})

    def submit(self, state, kind, payload, *, env, launch=True, linked_job=None):
        """Persist the request before launch. A worker owns its execution lock.

        The next controller can dispatch a queued request or reconnect to its
        worker. Known startup failures are consumed as results.
        """
        jid = uuid.uuid4().hex
        directory = self.root / 'jobs' / jid
        payload = dict(payload)
        reference = state.get('reference_retry', {})
        if (kind == 'sources' and state.get('awaiting') == 'retry_reference'
                and not reference.get('requested_by_main')):
            payload['explicit_reference_operation'] = True
        if state.get('implementation_sha256'):
            payload['implementation_sha256'] = state['implementation_sha256']
        request = {'id': jid, 'kind': kind, 'payload': payload}
        atomic(directory / 'request.json', request)
        state['pending'] = {'id': jid, 'kind': kind, 'input_sha256': digest(request)}
        self.event(state, 'submitted', job=jid, operation=kind)
        self.save(state)
        fields = job_fields(state, request)
        timeline.record('job', 'scheduled', directory=self.root, linked_job=linked_job, **fields)
        if launch:
            self._start(state['pending'], env=env, fields=fields)

    def _start(self, pending, *, env, fields, code=None):
        timeline.record('job', 'launching', directory=self.root, code=code, **fields)
        self.launch(pending['id'], input_sha256=pending['input_sha256'], env=env)

    @staticmethod
    def _record_start_failure(directory, input_sha256, error, **details):
        result = {'status': 'failed', 'error': error, 'input_sha256': input_sha256,
                  'diagnostics': {'failure': 'worker_start_failed', 'phase': 'startup',
                                  'log_path': f'jobs/{directory.name}/worker.log', **details}}
        atomic(directory / 'result.json', result)
        return result

    def launch(self, jid, *, input_sha256, env):
        directory = self.root / 'jobs' / jid
        try:
            with (directory / 'worker.log').open('ab') as log:
                process = subprocess.Popen(
                    [sys.executable, '-m', 'harnessgrad.customization.workflow.worker', str(directory), input_sha256],
                    stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                    start_new_session=True, env=env)
        except (OSError, ValueError) as exc:
            self._record_start_failure(directory, input_sha256, 'worker process could not be started',
                                       error_type=type(exc).__name__)
            return
        self._worker_process = (jid, process)
        exit_code = process.poll()
        # The worker writes its own authoritative identity under its lock.
        atomic(directory / 'launch.json', {'pid': process.pid,
                                           'process': process_identity(process.pid) if exit_code is None else None,
                                           'at': time.time(),
                                           **({'exit_code': exit_code} if exit_code is not None else {})})

    def checked_request(self, pending):
        request = self._read_job_record(pending['id'], 'request')
        if digest(request) != pending['input_sha256']:
            timeline.record('job', 'failed', directory=self.root, job=pending['id'], code='job_input_changed')
            raise ValueError('job input changed after scheduling')
        return request

    def _checked_result(self, pending):
        result = self._read_job_record(pending['id'], 'result')
        if result.get('input_sha256') != pending['input_sha256']:
            timeline.record('job', 'failed', directory=self.root, job=pending['id'], code='job_result_mismatch')
            raise ValueError('job result belongs to different inputs')
        return result

    def resume_paused(self, state, request, *, env, payload=None):
        """Submit a successor under the scheduler lock, keeping the paused worker's receipts."""
        pending = state['pending']
        jid = pending['id']
        with lock(self.root / 'jobs' / jid / '.execution.lock', blocking=False):
            checked = self.checked_request(pending)
            if checked != request or self._checked_result(pending)['status'] != 'paused':
                raise ValueError('only a verified paused job can resume')
            if self.pause_requested():
                return False
            payload = dict(checked['payload'] if payload is None else payload)
            if checked['kind'] == 'agent' and checked['payload'].get('role') == 'build':
                tool_policy = dict(payload['tool_policy']) if 'tool_policy' in payload else None
                if tool_policy is not None:
                    tool_policy['research_jobs'] = list(dict.fromkeys((*tool_policy.get('research_jobs', ()), jid)))
                    payload['tool_policy'] = tool_policy
            self.event(state, 'job_resumed', previous_job=jid, operation=checked['kind'])
            timeline.record('job', 'resumed', directory=self.root, **job_fields(state, checked))
            self.submit(state, checked['kind'], payload, env=env, linked_job=jid)
            return True

    def _read_job_record(self, jid, name):
        try:
            return read_json(self.root / 'jobs' / jid / (name + '.json'))
        except (OSError, ValueError) as exc:
            timeline.record('job', 'failed', directory=self.root, job=jid,
                            code=f'job_{name}_unreadable', error_type=type(exc).__name__)
            raise

    def poll(self, state, *, env, before_relaunch=None, allow_relaunch=True):
        """Return a verified request and result when the job finishes."""
        pending = state['pending']
        jid = pending['id']
        directory = self.root / 'jobs' / jid
        launch = directory / 'launch.json'
        process = self._worker_process[1] if self._worker_process and self._worker_process[0] == jid else None
        launched = None
        exit_code = None
        # The spawned worker can still be starting up before it takes the lock.
        if launch.exists() and not (directory / 'started.json').exists() and not (directory / 'result.json').exists():
            launched = self._read_job_record(jid, 'launch')
            if process is not None:
                exit_code = process.poll()
                if exit_code is None:
                    return None
            else:
                exit_code = launched.get('exit_code')
                if exit_code is None and alive(launched.get('process')):
                    return None
        try:
            with lock(directory / '.execution.lock', blocking=False):
                if (directory / 'result.json').exists():
                    request = self.checked_request(pending)
                    if process is not None:
                        self._worker_process = None
                    return request, self._checked_result(pending)
                if (directory / 'started.json').exists():
                    started = self._read_job_record(pending['id'], 'started')
                    if alive(started.get('process')) or group_active(started.get('pgid')):
                        # A surviving child may still be executing. Do not launch a
                        # duplicate after the parent worker loses its file lock.
                        return None
                    # Lost worker: never silently repeat an unknown side effect.
                    return self.checked_request(pending), {
                        'status': 'interrupted', 'error': 'worker ended without a result',
                        'progress': self.progress(jid), 'worker': started}
                if launched is not None:
                    request = self.checked_request(pending)
                    details = {'exit_code': exit_code} if type(exit_code) is int else {}
                    result = self._record_start_failure(directory, pending['input_sha256'],
                                                        'worker exited before starting the job', **details)
                    if process is not None:
                        self._worker_process = None
                    return request, result
                reference = state.get('reference_retry')
                explicit_reference = reference and not reference.get('requested_by_main')
                if not allow_relaunch or (self.pause_requested() and not explicit_reference):
                    return 'paused'
                if before_relaunch is not None:
                    before_relaunch()
                request = self.checked_request(pending)
                self._start(pending, env=env, fields=job_fields(state, request), code='deferred_launch')
        except BlockingIOError:
            pass
        return None

    def progress(self, jid):
        path = self.root / 'jobs' / jid / 'progress.json'
        return read_json(path) if path.exists() else {}

    def result(self, jid):
        return read_json(self.root / 'jobs' / jid / 'result.json')
