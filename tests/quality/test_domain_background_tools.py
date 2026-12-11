"""Cancellable host-side acquisition and concurrent source archive writes."""
from concurrent.futures import ThreadPoolExecutor
import json
from threading import Event
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow import web_sources
from harnessgrad.customization.workflow.contracts import WorkflowPaused
from harnessgrad.customization.workflow.research import worker
from harnessgrad.customization.workflow.store import lock

URL = 'https://docs.example/research'


def test_independent_downloads_do_not_hold_the_archive_index_lock(tmp_path, monkeypatch):
    archive = web_sources.ResearchSources(tmp_path)
    slow_started, release_slow = Event(), Event()
    other = 'https://docs.example/other'

    def download(url, output, *, admit, timeout, proxy, progress):
        admit(url)
        if url == URL:
            slow_started.set()
            assert release_slow.wait(5)
        output.write(b'plain evidence')
        return SimpleNamespace(url=url, status=200, bytes_written=14, content_type='text/plain',
                               content_disposition='')

    monkeypatch.setattr(web_sources, 'download_page', download)
    with ThreadPoolExecutor(max_workers=2) as tasks:
        slow = tasks.submit(archive.acquire, URL, timeout=10)
        try:
            assert slow_started.wait(2)
            quick = tasks.submit(archive.acquire, other, timeout=10)
            assert quick.result(timeout=2)['origin'] == other and not slow.done()
        finally:
            release_slow.set()
        assert slow.result(timeout=5)['origin'] == URL
    assert set(json.loads((archive.root / 'urls.json').read_text())) == {f'direct {URL}', f'direct {other}'}


def test_fetch_deadline_also_bounds_archive_lock(tmp_path, monkeypatch):
    archive = web_sources.ResearchSources(tmp_path)
    now = [100.0]
    monkeypatch.setattr(web_sources.time, 'monotonic', lambda: now[0])
    monkeypatch.setattr(web_sources.time, 'sleep', lambda duration: now.__setitem__(0, now[0] + duration))
    monkeypatch.setattr(archive, '_download', lambda *a, **k: pytest.fail('locked archive started a request'))
    with lock(archive.root / '.lock'):
        with pytest.raises(TimeoutError):
            archive.acquire(URL, timeout=1)
    assert now[0] == pytest.approx(101)


def test_pause_stops_an_active_research_process_and_removes_staging(tmp_path, monkeypatch):
    children = []
    popen = worker.subprocess.Popen

    def block_offline(argv, **kwargs):
        child = popen([argv[0], '-c', 'import time; time.sleep(60)'], **kwargs)
        children.append(child)
        return child

    monkeypatch.setattr(worker.subprocess, 'Popen', block_offline)
    with pytest.raises(WorkflowPaused):
        worker.run('fetch', {'url': URL}, run_root=tmp_path, env={}, timeout=10,
                   cancelled=lambda: bool(children))

    child, = children
    assert child.poll() is not None
    assert not list((tmp_path / 'research-sources').iterdir())
