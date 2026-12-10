"""Private, append-only activity records owned by one workflow worker."""
from __future__ import annotations

from collections.abc import Mapping
from contextlib import contextmanager
from contextvars import ContextVar
import json
import logging
import os
from pathlib import Path
import re
import stat
import time


_SCHEMA = 'harnessgrad.workflow.activity.v1'
_SECRET_NAME = re.compile(
    r'(?:^|_)(?:KEY|APIKEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?|AUTHORIZATION|COOKIES?)(?:_|$)', re.I)
_LOG = logging.getLogger(__name__)


def _secret_pattern(env: Mapping[str, str]) -> re.Pattern[str] | None:
    spellings = set()
    for name, value in env.items():
        if value and _SECRET_NAME.search(name):
            spellings.add(value)
            spellings.update(json.dumps(value, ensure_ascii=mode)[1:-1] for mode in (True, False))
    if spellings:
        return re.compile('|'.join(re.escape(value) for value in sorted(spellings, key=lambda value: (-len(value), value))))
    return None


def _redact(value, pattern: re.Pattern[str]):
    if isinstance(value, str):
        return pattern.sub('<redacted>', value)
    if isinstance(value, dict):
        return {_redact(key, pattern): _redact(item, pattern) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_redact(item, pattern) for item in value]
    return value


class Activity:
    def __init__(self, directory: Path, env: Mapping[str, str]):
        self._path = directory / 'activity.jsonl'
        self._pattern = _secret_pattern(env)
        self._sequence = 0
        self._invocation = 0
        self._warned = False
        self._may_have_partial_line = False
        self._fd: int | None = None

    def _open(self) -> int:
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(self._path, flags, 0o600)
        try:
            mode = os.fstat(fd).st_mode
            if not stat.S_ISREG(mode) or mode & (stat.S_IRWXG | stat.S_IRWXO):
                raise OSError('expected a private regular activity file')
        except OSError:
            os.close(fd)
            raise
        return fd

    def _warn(self, error: Exception) -> None:
        if not self._warned:
            from .timeline import record

            self._warned = True
            _LOG.warning('Could not record workflow activity (%s).', type(error).__name__)
            record('journal', 'failed', code='private_log_write_failed', error_type=type(error).__name__)

    def _close(self) -> None:
        if self._fd is not None:
            try:
                os.close(self._fd)
            except OSError as exc:
                self._warn(exc)
            self._fd = None

    def next_invocation(self) -> int:
        self._invocation += 1
        return self._invocation

    def write(self, event: str, *, invocation: int | None = None, **fields) -> None:
        # A failed append can leave bytes behind. Never reuse its sequence.
        self._sequence += 1
        try:
            if self._pattern is not None:
                fields = _redact(fields, self._pattern)
            record = {**fields, 'schema': _SCHEMA, 'event': event, 'sequence': self._sequence, 'timestamp': time.time()}
            if invocation is not None:
                record['invocation'] = invocation
            line = json.dumps(record, ensure_ascii=True, allow_nan=False) + '\n'
            if self._fd is None:
                self._fd = self._open()
            if self._may_have_partial_line:
                line = '\n' + line
            self._may_have_partial_line = True
            remaining = memoryview(line.encode('ascii'))
            while remaining:
                written = os.write(self._fd, remaining)
                if not written:
                    raise OSError('activity write made no progress')
                remaining = remaining[written:]
            self._may_have_partial_line = False
        except (OSError, ValueError, TypeError, RecursionError, OverflowError) as exc:
            self._warn(exc)


_CURRENT: ContextVar[Activity | None] = ContextVar('workflow_activity', default=None)


@contextmanager
def record_activity(directory: Path, *, env: Mapping[str, str]):
    from .timeline import bind

    journal = Activity(directory, env)
    token = _CURRENT.set(journal)
    try:
        with bind(directory, env=env):
            try:
                yield journal
            finally:
                journal._close()
    finally:
        _CURRENT.reset(token)


def current_activity() -> Activity | None:
    return _CURRENT.get()
