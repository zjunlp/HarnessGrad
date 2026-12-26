"""Share overlapping host checks without caching an admission after its scan."""
from __future__ import annotations

from concurrent.futures import Future
from copy import deepcopy
import os
from threading import Lock
from time import sleep


class _Group:
    def __init__(self):
        self.scan = Lock()
        self.pending = None
        self.users = 0


_lock = Lock()
_groups = {}


def _batch(key, scan):
    # A caller arriving during a scan queues for a NEW scan. Even a post-run
    # check racing with another task's launch must see all prior mutations.
    with _lock:
        group = _groups.get(key)
        if group is None:
            group = _groups[key] = _Group()
        group.users += 1
        leader = group.pending is None
        if leader:
            group.pending = Future()
        pending = group.pending
    try:
        if leader:
            try:
                with group.scan:
                    # Collect simultaneous arrivals. Close membership BEFORE
                    # opening the first file, not when the first reader returns.
                    sleep(0.015)
                    with _lock:
                        group.pending = None
                    pending.set_result(scan())
            except BaseException as exc:
                with _lock:
                    if group.pending is pending:
                        group.pending = None
                pending.set_exception(exc)
        return deepcopy(pending.result())
    finally:
        with _lock:
            group.users -= 1
            if not group.users:
                del _groups[key]


def resolve(provider, repo, environment, forbidden):
    """Use the trusted resolver unchanged. Scope is one process and one launch context."""
    env = dict(environment)
    # The key lives in memory only. Do not log process environment or paths.
    key = (os.getpid(), provider.__file__, repo, forbidden, os.getcwd(), frozenset(env.items()))
    return _batch(key, lambda: provider.resolve(repo, env, forbidden=forbidden))
