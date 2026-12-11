"""Durable run state, locking and pause requests."""
from __future__ import annotations

from contextlib import contextmanager, suppress
import fcntl
import os
from pathlib import Path
import tempfile
import time

from .contracts import encode, read_json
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


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)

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

    def progress(self, jid):
        path = self.root / 'jobs' / jid / 'progress.json'
        return read_json(path) if path.exists() else {}
