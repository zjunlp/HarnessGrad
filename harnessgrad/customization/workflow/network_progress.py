"""Keep the latest projected network event next to the job that produced it."""

from contextlib import ExitStack, contextmanager, suppress
import ipaddress
import json
import math
import os
import re
import uuid

from .contracts import identifier

CURRENT = 'network-current.json'
RESEARCH_KINDS = frozenset({'fetch', 'reference'})
_EVENTS = frozenset({
    'web_fetch', 'web_dns', 'web_connect', 'web_tls', 'web_proxy',
    'web_response', 'web_download', 'web_archive',
})
_STATUSES = frozenset({'started', 'progress', 'completed', 'failed', 'timeout', 'reused', 'interrupted', 'paused'})
_PHASES = frozenset({'policy', 'archive_lock', 'request', 'save', 'outline', 'cache', 'proxy', 'redirect'})
_ROUTES = frozenset({'direct', 'proxy'})
_DNS_NAME = re.compile(r'[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.?')


def timestamp(value):
    return type(value) in (int, float) and 0 <= value < math.inf


def _token(value, allowed):
    return isinstance(value, str) and value in allowed


def _host(value):
    if not isinstance(value, str) or len(value) > 253:
        return None
    if _DNS_NAME.fullmatch(value):
        return value
    try:
        return str(ipaddress.IPv6Address(value)) if '%' not in value else None
    except ValueError:
        return None


def project(value):
    """Validate the small public fields again when reading the snapshot."""
    if not isinstance(value, dict):
        return {}
    event, status, at = (value.get(key) for key in ('event', 'status', 'at'))
    if not (_token(event, _EVENTS) and _token(status, _STATUSES) and timestamp(at)):
        return {}
    result = {'event': event, 'status': status, 'at': at}
    if host := _host(value.get('host')):
        result['host'] = host
    for key, values in (('route', _ROUTES), ('phase', _PHASES)):
        if _token(value.get(key), values):
            result[key] = value[key]
    for key in ('bytes_received', 'bytes_total'):
        count = value.get(key)
        if type(count) is int and count >= 0:
            result[key] = count
    return result


def _save(directory, snapshot):
    # A current-view cache does not need fsync. Atomic replacement keeps pollers
    # from observing a partial record even if the worker is killed.
    temporary = f'.network-current-{uuid.uuid4().hex}'
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
    try:
        with os.fdopen(fd, 'w', encoding='ascii') as stream:
            json.dump(snapshot, stream, allow_nan=False, separators=(',', ':'))
        os.replace(temporary, CURRENT, src_dir_fd=directory, dst_dir_fd=directory)
    finally:
        with suppress(FileNotFoundError):
            os.unlink(temporary, dir_fd=directory)


@contextmanager
def observe(run, job_id, operation):
    """Provide a best-effort sink for one fetch or reference worker's safe events."""
    if operation not in RESEARCH_KINDS:
        yield None
        return
    with ExitStack() as opened:
        try:
            identifier(job_id)
            flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
            directory = os.open(run, flags)
            opened.callback(os.close, directory)
            for component in ('jobs', job_id):
                directory = os.open(component, flags, dir_fd=directory)
                opened.callback(os.close, directory)
        except (OSError, ValueError):
            yield None
            return

        def record(entry):
            fields = entry['fields']
            if entry.get('job') != job_id or fields.get('operation') != operation:
                return
            network = project({**fields, 'event': entry['event'], 'status': entry['status'], 'at': entry['at']})
            if network:
                with suppress(OSError):
                    _save(directory, {'job': job_id, 'kind': operation, 'network': network})

        yield record
