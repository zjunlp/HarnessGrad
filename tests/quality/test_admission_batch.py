"""No models. Check scan boundaries with explicit events rather than timing."""
from concurrent.futures import ThreadPoolExecutor
import threading
import time
from types import SimpleNamespace

import pytest

from eval.containers import admission_batch as batch


def wait_for_group(n):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        with batch._lock:
            if sum(group.users for group in batch._groups.values()) == n:
                return
        time.sleep(.001)
    pytest.fail('check group did not form')


@pytest.mark.parametrize('fails', [False, True])
def test_shared_scan_has_closed_membership_and_no_persistent_cache(monkeypatch, fails):
    opened = threading.Event()
    release = threading.Event()
    calls = []

    def scan():
        calls.append(len(calls) + 1)
        if len(calls) == 1:
            opened.set()
            assert release.wait(5)
            if fails:
                raise ValueError('changed dependency')
        return {'scan': [len(calls)]}

    def gather(_):
        if not calls:
            wait_for_group(6)

    monkeypatch.setattr(batch, 'sleep', gather)
    with ThreadPoolExecutor(max_workers=8) as pool:
        group = [pool.submit(batch._batch, 'fixture', scan) for _ in range(6)]
        assert opened.wait(5)
        late = [pool.submit(batch._batch, 'fixture', scan) for _ in range(2)]
        wait_for_group(8)
        release.set()
        if fails:
            for fut in group:
                with pytest.raises(ValueError, match='changed dependency'):
                    fut.result(timeout=5)
        else:
            results = [f.result(timeout=5) for f in group]
            results[0]['scan'].append('changed')
            assert all(item == {'scan': [1]} for item in results[1:])
        assert [f.result(timeout=5) for f in late] == [{'scan': [2]}] * 2
    assert not batch._groups
    assert batch._batch('fixture', scan) == {'scan': [3]}


def test_contexts_do_not_mix(tmp_path):
    barrier = threading.Barrier(4)

    def check(repo, env, *, forbidden):
        barrier.wait(timeout=5)
        return repo, env['selector'], forbidden

    provider = SimpleNamespace(resolve=check, __file__='synthetic')
    cases = [(tmp_path, 'a', ()), (tmp_path, 'b', ()),
             (tmp_path / 'other', 'a', ()), (tmp_path, 'a', (tmp_path,))]
    with ThreadPoolExecutor(max_workers=4) as pool:
        calls = [pool.submit(batch.resolve, provider, p, {'selector': v}, x) for p, v, x in cases]
        assert [f.result(timeout=5) for f in calls] == cases
    assert not batch._groups
