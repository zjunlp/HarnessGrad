"""Compact run activity shared by workers and safe to project to Console."""
from __future__ import annotations

from collections.abc import Callable, Mapping
from contextlib import closing, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
import fcntl
import json
import logging
import math
import os
from pathlib import Path
import re
import stat
import time
from urllib.parse import urlsplit, urlunsplit

FILENAME = 'timeline.jsonl'
INCOMPLETE_MARKER = '.timeline-incomplete'
_PAGE_SIZE = 40
_READ_BLOCK = 8192
_LOG = logging.getLogger(__name__)
_TOKEN = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.:@+-]*\Z')
_SEGMENTED_TOKEN = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.:@+-]*(?:/[a-zA-Z0-9][a-zA-Z0-9_.:@+-]*)*\Z')
_STATUS = frozenset({
    'scheduled', 'queued', 'launching', 'started', 'progress', 'completed', 'failed',
    'timeout', 'skipped', 'reused', 'rejected', 'retrying', 'interrupted', 'pausing',
    'paused', 'resumed', 'cancelled', 'incomplete', 'partial', 'ready',
})
_TEXT_FIELDS = frozenset({
    'action', 'artifact_id', 'batch_id', 'code', 'command_id', 'error_type', 'failure', 'finish_reason',
    'envelope', 'host', 'json_error', 'kind', 'linked_job', 'model', 'operation', 'phase', 'plugin_ref',
    'protocol', 'provider', 'purpose', 'reason_code', 'ref', 'retry_of', 'role', 'route',
    'repair_kind', 'scenario_id', 'search_id', 'source_id', 'split', 'task_id', 'tool', 'tool_call_id', 'verdict',
})
_LIST_FIELDS = frozenset({'scenario_ids', 'source_ids', 'search_ids', 'tool_call_ids'})
_NUMBER_FIELDS = frozenset({
    'accepted', 'approved', 'attempt', 'batch', 'batch_count', 'bytes_received', 'bytes_total',
    'cache_read_tokens', 'cache_write_tokens',
    'call', 'call_count', 'call_index', 'column', 'completed', 'completion_tokens', 'control',
    'count', 'drafted', 'elapsed_s', 'failed', 'filtered_count', 'index', 'invocation', 'line', 'phase',
    'prompt_tokens', 'query_count', 'rejected',
    'remaining_s', 'repair_count', 'request_bytes', 'result_count', 'reused', 'score',
    'signal', 'skipped', 'started_at', 'status_code', 'submitted', 'timeout_s',
    'tool_history_count', 'tool_history_omitted', 'total', 'total_tokens', 'train', 'transport_attempts',
    'uncached_input_tokens',
    'trial', 'turn', 'validation', 'wait_s', 'exit_code',
})
_BOOL_FIELDS = frozenset({'cached', 'format_repair', 'native_search_enabled', 'response_received'})


@dataclass(frozen=True)
class _Destination:
    root: Path
    fields: Mapping
    secrets: re.Pattern[str] | None
    on_record: Callable[[dict], None] | None


_destination: ContextVar[_Destination | None] = ContextVar('customization_timeline_destination', default=None)


def _location(directory):
    path = Path(directory)
    if path.parent.name == 'jobs':
        return path.parent.parent, path.name
    return path, None


def _for_directory(directory, fields, env=None, on_record=None):
    from .activity import _secret_pattern

    root, job = _location(directory)
    current = _destination.get()
    same_run = current is not None and current.root == root
    inherited = dict(current.fields) if same_run else {}
    if job is not None:
        inherited['job'] = job
    secrets = current.secrets if same_run and env is None else _secret_pattern(os.environ if env is None else env)
    observer = current.on_record if same_run and on_record is None else on_record
    return _Destination(root, {**inherited, **fields}, secrets, observer)


@contextmanager
def bind(directory, *, env=None, on_record=None, **fields):
    """Associate nested operations with a run and, optionally, a job."""
    reset = _destination.set(_for_directory(directory, fields, env, on_record))
    try:
        yield
    finally:
        _destination.reset(reset)


@contextmanager
def tags(**fields):
    """Associate nested events with the same scenario, role, or attempt."""
    destination = _destination.get()
    if destination is None:
        yield
        return
    reset = _destination.set(_Destination(destination.root, {**destination.fields, **fields},
                                         destination.secrets, destination.on_record))
    try:
        yield
    finally:
        _destination.reset(reset)


def _text(key, value, secrets=None):
    pattern = _SEGMENTED_TOKEN if key in ('model', 'plugin_ref', 'ref') else _TOKEN
    return isinstance(value, str) and pattern.fullmatch(value) and (secrets is None or not secrets.search(value))


def _fields(fields, secrets=None):
    projected = {}
    for key, value in fields.items():
        if key == 'url' and isinstance(value, str):
            try:
                parts = urlsplit(value)
                public = urlunsplit((parts.scheme, parts.netloc, parts.path, '', ''))
                if (parts.scheme == 'https' and parts.hostname and not (parts.username or parts.password)
                        and not any(ord(character) <= 32 for character in public)
                        and (secrets is None or not secrets.search(public))):
                    projected[key] = public
            except ValueError:
                continue
        elif (key == 'filename' and isinstance(value, str) and value not in ('', '.', '..')
              and not any(character in value for character in ('/', '\\'))
              and all(ord(character) >= 32 for character in value)
              and (secrets is None or not secrets.search(value))):
            projected[key] = value
        elif key in _TEXT_FIELDS and _text(key, value, secrets):
            projected[key] = value
        elif key in _NUMBER_FIELDS and type(value) in (int, float) and math.isfinite(value):
            projected[key] = value
        elif key in _BOOL_FIELDS and type(value) is bool:
            projected[key] = value
        elif key in _LIST_FIELDS and isinstance(value, (list, tuple)):
            projected[key] = [item for item in value if _text(key, item, secrets)]
    return projected


def _append(path, line):
    flags = os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(path, flags, 0o600), 'rb+', buffering=0) as stream:
        fd = stream.fileno()
        metadata = os.fstat(fd)
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o077 or metadata.st_nlink != 1:
            raise OSError('expected a private regular timeline')
        fcntl.flock(fd, fcntl.LOCK_EX)
        size = os.fstat(fd).st_size
        # Terminate a partial record left by a stopped process before appending.
        if size and os.pread(fd, 1, size - 1) != b'\n':
            line = b'\n' + line
        remaining = memoryview(line)
        while remaining:
            written = os.write(fd, remaining)
            if not written:
                raise OSError('timeline append made no progress')
            remaining = remaining[written:]


def _degraded(root, error):
    try:
        # Warn once per run. A broken activity log must not stop customization.
        (root / INCOMPLETE_MARKER).touch(mode=0o600, exist_ok=False)
    except FileExistsError:
        return
    except OSError:
        pass
    _LOG.warning('Could not record customization timeline (%s).', type(error).__name__)


def record(event, status, *, directory=None, **fields):
    """Append an internal event label and redact fields derived from external data."""
    destination = _destination.get() if directory is None else _for_directory(directory, {})
    if destination is None:
        return
    try:
        # Event labels come from the runtime, independent of configured credentials.
        if not _text('event', event) or status not in _STATUS:
            raise ValueError('invalid activity event')
        values = {**destination.fields, **fields}
        job = values.pop('job', None)
        entry = {'event': event, 'status': status, 'at': time.time(), 'fields': _fields(values, destination.secrets)}
        if _text('job', job, destination.secrets):
            entry['job'] = job
        line = (json.dumps(entry, ensure_ascii=True, allow_nan=False, separators=(',', ':')) + '\n').encode('ascii')
        _append(destination.root / FILENAME, line)
    except (OSError, ValueError, TypeError, OverflowError) as exc:
        _degraded(destination.root, exc)
    else:
        if destination.on_record is not None:
            destination.on_record(entry)


@contextmanager
def span(event, *, directory=None, **fields):
    """Record start and elapsed outcome. The caller may set safe outcome fields."""
    started = time.monotonic()
    record(event, 'started', directory=directory, **fields)
    outcome = {}
    try:
        yield outcome
    except BaseException as exc:
        from .contracts import WorkflowPaused

        status = ('interrupted' if not isinstance(exc, Exception) else
                  'paused' if isinstance(exc, WorkflowPaused) else
                  'timeout' if isinstance(exc, TimeoutError) else 'failed')
        details = {**fields, **outcome, 'elapsed_s': time.monotonic() - started}
        override = details.pop('status', None)
        if override in ('failed', 'timeout', 'interrupted', 'paused'):
            status = override
        details.setdefault('error_type', type(exc).__name__)
        record(event, status, directory=directory, **details)
        raise
    else:
        status = outcome.get('status', 'completed')
        details = {**fields, **outcome, 'elapsed_s': time.monotonic() - started}
        details.pop('status', None)
        record(event, status, directory=directory, **details)


def _reverse_lines(stream, end):
    """Read complete records from the tail, with byte offsets as stable cursors."""
    prefix = b''
    complete = False
    position = end
    while position:
        block = min(position, _READ_BLOCK)
        position -= block
        stream.seek(position)
        data = stream.read(block) + prefix
        first, *lines = data.split(b'\n')
        offset = position + len(data)
        for line in reversed(lines):
            offset -= len(line)
            if complete and line:
                yield offset, line
            complete = True
            offset -= 1
        prefix = first
    if complete and prefix:
        yield 0, prefix


def _public_entry(offset, line):
    value = json.loads(line)
    if not isinstance(value, dict):
        raise ValueError('expected a timeline object')
    event, status, at = (value.get(key) for key in ('event', 'status', 'at'))
    fields = value.get('fields')
    if (not _text('event', event) or not isinstance(status, str) or status not in _STATUS or
            type(at) not in (float, int) or not math.isfinite(at) or not isinstance(fields, dict)):
        raise ValueError('invalid timeline entry')
    result = {'id': offset, 'event': event, 'status': status, 'at': at, 'fields': _fields(fields)}
    if _text('job', value.get('job')):
        result['job'] = value['job']
    return result


def _entries(root, before, result):
    root = Path(root)
    result.update(available=False, incomplete=(root / INCOMPLETE_MARKER).exists())
    try:
        fd = os.open(root / FILENAME, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return
    except OSError:
        result['incomplete'] = True
        return
    with os.fdopen(fd, 'rb') as stream:
        try:
            metadata = os.fstat(stream.fileno())
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_mode & 0o077 or metadata.st_nlink != 1:
                result['incomplete'] = True
                return
            result['available'] = True
            end = metadata.st_size if before is None else min(metadata.st_size, before)
            for offset, line in _reverse_lines(stream, end):
                try:
                    entry = _public_entry(offset, line)
                except (UnicodeError, ValueError, TypeError, RecursionError, OverflowError):
                    result['incomplete'] = True
                    continue
                yield entry
        except OSError:
            result['incomplete'] = True


def events(root):
    """Iterate compact, validated entries newest first without reading detail artifacts."""
    yield from _entries(root, None, {})


def _read(root, *, before=None, limit):
    result = {'events': [], 'before': None}
    with closing(_entries(root, before, result)) as entries:
        for entry in entries:
            if len(result['events']) == limit:
                result['before'] = result['events'][-1]['id']
                break
            result['events'].append(entry)
    return result


def page(root, *, before=None):
    return _read(root, before=before, limit=_PAGE_SIZE)


def latest(root):
    recent = _read(root, limit=1)
    return {'latest': next(iter(recent['events']), None), 'available': recent['available'],
            'incomplete': recent['incomplete']}
