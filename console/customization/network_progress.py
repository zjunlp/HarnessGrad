"""Read the latest projected event for a running fetch or reference job."""

import json
from pathlib import Path

from harnessgrad.customization.workflow.contracts import identifier
from harnessgrad.customization.workflow.network_progress import CURRENT, RESEARCH_KINDS, project, timestamp

from .records import read_bytes


def _read(run, path):
    # A snapshot holds one event, an optional DNS hostname and byte counts.
    value = json.loads(read_bytes(run, path, limit=1024))
    return value if isinstance(value, dict) else {}


def current(run, job_id):
    """Read only this job's compact snapshot. The caller selects active research jobs."""
    try:
        directory = Path('jobs') / identifier(job_id)
        saved = _read(run, directory / CURRENT)
        kind = saved.get('kind')
        if saved.get('job') != job_id or not isinstance(kind, str) or kind not in RESEARCH_KINDS:
            return {}
        network = project(saved.get('network'))
        if not network:
            return {}
        try:
            started = _read(run, directory / 'started.json').get('at')
        except FileNotFoundError:
            started = None
        if timestamp(started) and network['at'] < started:
            return {}
        return {'network': network}
    except (OSError, ValueError, RecursionError):
        return {}
