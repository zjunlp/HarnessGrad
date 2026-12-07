"""Atomic run state and durable, reconnectable subprocess jobs (Linux)."""
from __future__ import annotations

from contextlib import contextmanager
import fcntl
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

from .contracts import digest, encode, read_json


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


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)

    def read(self):
        return read_json(self.root / 'state.json')

    def save(self, state):
        state['updated_at'] = time.time()
        atomic(self.root / 'state.json', state)

    @contextmanager
    def transaction(self):
        with lock(self.root / '.scheduler.lock'):
            yield

    def event(self, state, kind, **fields):
        state['events'].append({'sequence': len(state['events']), 'time': time.time(),
                                'kind': kind, **fields})

    def submit(self, state, kind, payload, *, env):
        """Persist the request before launch. A worker owns its execution lock.

        Relaunch after a scheduler crash is safe: only one worker can acquire the
        job lock, and a completed result is checked before running any operation.
        """
        jid = uuid.uuid4().hex
        directory = self.root / 'jobs' / jid
        payload = dict(payload)
        if state.get('implementation_sha256'):
            payload['implementation_sha256'] = state['implementation_sha256']
        request = {'id': jid, 'kind': kind, 'payload': payload}
        atomic(directory / 'request.json', request)
        state['pending'] = {'id': jid, 'kind': kind, 'input_sha256': digest(request)}
        self.event(state, 'submitted', job=jid, operation=kind)
        self.save(state)
        self.launch(jid, input_sha256=state['pending']['input_sha256'], env=env)

    def launch(self, jid, *, input_sha256, env):
        directory = self.root / 'jobs' / jid
        with (directory / 'worker.log').open('ab') as log:
            process = subprocess.Popen(
                [sys.executable, '-m', 'harnessgrad.customization.workflow.worker', str(directory), input_sha256],
                stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                start_new_session=True, env=env)
        # The worker writes its own authoritative identity under its lock.
        atomic(directory / 'launch.json', {'pid': process.pid, 'process': process_identity(process.pid),
                                           'at': time.time()})

    def checked_request(self, pending):
        request = read_json(self.root / 'jobs' / pending['id'] / 'request.json')
        if digest(request) != pending['input_sha256']:
            raise ValueError('job input changed after scheduling')
        return request

    def poll(self, state, *, env, launch_missing=True, before_relaunch=None):
        """Return a verified request and result when the job finishes."""
        pending = state['pending']
        directory = self.root / 'jobs' / pending['id']
        launch = directory / 'launch.json'
        # The spawned worker can still be starting up before it takes the lock.
        if launch.exists() and not (directory / 'started.json').exists() and not (directory / 'result.json').exists():
            if alive(read_json(launch).get('process')):
                return None
        try:
            with lock(directory / '.execution.lock', blocking=False):
                if (directory / 'result.json').exists():
                    request = self.checked_request(pending)
                    result = read_json(directory / 'result.json')
                    if result.get('input_sha256') != pending['input_sha256']:
                        raise ValueError('job result belongs to different inputs')
                    return request, result
                if (directory / 'started.json').exists():
                    started = read_json(directory / 'started.json')
                    if alive(started.get('process')) or group_active(started.get('pgid')):
                        # A surviving child may still be executing. Do not launch a
                        # duplicate after the parent worker loses its file lock.
                        return None
                    # Lost worker: never silently repeat an unknown side effect.
                    return self.checked_request(pending), {
                        'status': 'interrupted', 'error': 'worker ended without a result',
                        'progress': self.progress(pending['id']), 'worker': started}
                if launch_missing:
                    if before_relaunch is not None:
                        before_relaunch()
                    self.checked_request(pending)
                    self.launch(pending['id'], input_sha256=pending['input_sha256'], env=env)
        except BlockingIOError:
            pass
        return None

    def progress(self, jid):
        path = self.root / 'jobs' / jid / 'progress.json'
        return read_json(path) if path.exists() else {}

    def result(self, jid):
        return read_json(self.root / 'jobs' / jid / 'result.json')
