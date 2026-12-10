"""Offline background tool ownership, deadlines and partial results."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import sys
from threading import Event
import time

import pytest

from harnessgrad.customization.workflow import agents, timeline, tool_runtime, web_sources
from harnessgrad.customization.workflow.contracts import ToolError, WorkflowPaused, read_json
from harnessgrad.customization.workflow.model_tools import TOOL_HISTORY_BYTES
from harnessgrad.customization.workflow.store import atomic, lock
from harnessgrad.orchestration.readiness import sandbox_check
from test_domain_main_repair import ENV
from test_domain_web_research import Script, tool, tool_result


URL = 'https://docs.example/research'
SOURCE_ID = 'web-' + 'f' * 32


@pytest.fixture
def archived_page(tmp_path):
    job = tmp_path / 'jobs' / 'research'
    job.mkdir(parents=True)
    runtime = tool_runtime.ToolRuntime(tmp_path, job, 'build', web_policy={})
    source_dir = runtime.sources.root / SOURCE_ID
    source_dir.mkdir(parents=True)
    (source_dir / 'research.html').write_text('<h1>Measured observations</h1><p>42</p>', encoding='utf-8')
    atomic(source_dir / 'record.json', {
        'id': SOURCE_ID, 'title': 'Observations', 'origin': URL,
        'web': {'final_url': URL, 'content_type': 'text/html', 'bytes': 40, 'network_route': 'direct'},
        'artifact': {'id': SOURCE_ID, 'filename': 'research.html', 'kind': 'html', 'encoding': 'utf-8',
                     'path': f'/sources/{SOURCE_ID}/research.html'},
    })
    atomic(runtime.sources.root / 'urls.json', {
        f'direct {URL}': {'id': SOURCE_ID, 'redirects': [], 'final_url': URL},
    })
    try:
        yield runtime, source_dir
    finally:
        runtime.close_background_tasks()


def _start(runtime, name, arguments, **limits):
    return runtime.call('start_tool', {'tool': name, 'arguments': arguments, **limits}, timeout=10)['task_id']


def _status(runtime, task_id, *, wait=None):
    return runtime.call('tool_status', {'task_id': task_id, **({'wait_s': wait} if wait else {})}, timeout=10)


def _await_source(runtime, task_id):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        status = _status(runtime, task_id, wait=0.05)
        if 'source_id' in status and status.get('phase') == 'outline':
            return status
    pytest.fail('the archived source was not made available')


def test_open_keeps_partial_archive_and_other_tools_can_continue(archived_page):
    runtime, source = archived_page
    with timeline.bind(runtime.job_dir), lock(source / '.document.lock'):
        open_id = _start(runtime, 'open_url', {'url': URL})
        partial = _await_source(runtime, open_id)
        assert partial['status'] == 'running' and partial['source_id'] == SOURCE_ID
        assert partial['phase_status'] == 'started'

        download_id = _start(runtime, 'download_file', {'url': URL})
        delivery = _status(runtime, download_id, wait=5)
        assert delivery['status'] == 'completed'
        assert delivery['result']['source_id'] == SOURCE_ID

        cancelled = runtime.call('cancel_tool', {'task_id': open_id}, timeout=10)
        assert cancelled['status'] == 'cancelled' and cancelled['source_id'] == SOURCE_ID
        assert read_json(runtime.job_dir / 'tool-tasks' / open_id / 'result.json') == cancelled
        assert runtime._tool_tasks.active[open_id].process.poll() is not None
        assert runtime.research_sources[0]['id'] == SOURCE_ID
        assert not (source / 'document').exists()


def test_role_can_reply_and_close_unfinished_tools(archived_page):
    runtime, source = archived_page
    task_ids = []

    def reply(context):
        queued = tool_result(context, 'start_tool')
        task_ids.append(queued['task_id'])
        assert queued['status'] == 'queued'
        assert context['tool_time_remaining_s'] > 0
        return {'questions': {}}

    scripted = Script(lambda _: tool('start_tool', tool='open_url', arguments={'url': URL}), reply)
    with lock(source / '.document.lock'):
        result = agents.invoke('build', {}, timeout=5, env=ENV, client=scripted, tools=runtime)
        assert result['reply'] == {'questions': {}}
        task, = task_ids
        assert _status(runtime, task)['status'] == 'cancelled'
        assert runtime._tool_tasks.active[task].process.poll() is not None


def test_ordinary_web_calls_return_separate_handles_in_the_same_reply(archived_page):
    runtime, source = archived_page
    runtime.background_web = True
    task_ids = {}

    def wait_for_download(context):
        assert [name for name, _ in context.exchanges] == ['open_url', 'download_file']
        for name, exchange in context.exchanges:
            queued = exchange['result']
            assert queued['status'] == 'queued'
            assert queued['host'] == 'docs.example' and queued['network_route'] == 'direct'
            task_ids[name] = queued['task_id']
        assert task_ids['open_url'] != task_ids['download_file']
        return tool('tool_status', task_id=task_ids['download_file'], wait_s=5)

    def finish(context):
        result = tool_result(context, 'tool_status')
        assert result['status'] == 'completed' and result['result']['source_id'] == SOURCE_ID
        assert _status(runtime, task_ids['open_url'])['status'] == 'running'
        return {'questions': {}}

    script = Script(lambda _: (tool('open_url', url=URL), tool('download_file', url=URL)),
                    wait_for_download, finish)
    with lock(source / '.document.lock'):
        result = agents.invoke('build', {}, timeout=10, env=ENV, client=script, tools=runtime)
    assert result['reply'] == {'questions': {}}
    assert _status(runtime, task_ids['open_url'])['status'] == 'cancelled'
    assert len(script.calls) == 3


def test_waiting_for_a_background_fetch_can_be_paused(archived_page):
    runtime, source = archived_page
    with lock(source / '.document.lock'):
        open_id = _start(runtime, 'open_url', {'url': URL})
        _await_source(runtime, open_id)
        callbacks = iter((False, True))
        with pytest.raises(WorkflowPaused):
            runtime.call_for_model('tool_status', {'task_id': open_id, 'wait_s': 5}, timeout=10,
                                   pause_requested=lambda: next(callbacks))
        assert _status(runtime, open_id)['status'] == 'running'
        runtime.close_background_tasks()
        assert _status(runtime, open_id)['status'] == 'cancelled'
        assert runtime.research_sources[0]['id'] == SOURCE_ID


def test_next_batch_receives_web_route_results_without_url_credentials(tmp_path):
    first = tmp_path / 'jobs' / 'first'
    next_job = tmp_path / 'jobs' / 'next'
    next_job.mkdir(parents=True)
    for number, (url, proxy, details) in enumerate([
        (URL + '?signature=do-not-forward', False, {'status': 'timeout', 'phase': 'web_dns'}),
        (URL + '/other', False, {'status': 'failed', 'phase': 'web_tls'}),
        (URL + '/interrupted', False, {'phase': 'web_dns'}),
        (URL, True, {'status': 'completed', 'source_id': SOURCE_ID}),
        ('https://name:password@docs.example/private', True, {'status': 'failed', 'phase': 'web_connect'}),
    ]):
        directory = first / 'tool-tasks' / str(number)
        atomic(directory / 'request.json', {'tool': 'open_url', 'arguments': {'url': url, 'use_proxy': proxy},
                                             'started': number})
        atomic(directory / ('result.json' if 'status' in details else 'progress.json'), details)
    successor = tool_runtime.ToolRuntime(tmp_path, next_job, 'build', web_policy={}, research_jobs=[first.name])
    assert successor.previous_research['web_attempts'] == [
        {'host': 'docs.example', 'network_route': 'direct', 'outcome': 'interrupted', 'phase': 'web_dns', 'count': 3,
         'last_failure': {'outcome': 'failed', 'phase': 'web_tls'}},
        {'host': 'docs.example', 'network_route': 'proxy', 'outcome': 'acquired', 'source_id': SOURCE_ID,
         'last_source_id': SOURCE_ID, 'count': 1},
    ]


def test_background_deadline_and_role_permissions(archived_page):
    runtime, source = archived_page
    verifier = tool_runtime.ToolRuntime(runtime.run_root, runtime.job_dir, 'verify')
    with pytest.raises(ToolError, match='unavailable'):
        _start(verifier, 'open_url', {'url': URL})
    with pytest.raises(ToolError, match='cannot run in the background'):
        _start(runtime, 'save_draft', {})
    with pytest.raises(ToolError, match='not assigned'):
        _status(runtime, 'unknown')
    with lock(source / '.document.lock'):
        task = _start(runtime, 'open_url', {'url': URL, 'wait_s': 0.3}, timeout_s=5)
        expired = _status(runtime, task, wait=5)
        assert expired['status'] == 'timeout'
        assert runtime._tool_tasks.active[task].process.poll() is not None


def test_cancelled_shell_stops_writing_into_the_workspace(archived_page):
    if not sandbox_check().ok:
        pytest.skip('requires a working Bubblewrap sandbox')
    runtime, _ = archived_page
    (runtime.root / 'versions' / 'fixture').mkdir(parents=True)
    atomic(runtime.root / 'current.json', {
        'generation': 'fixture', 'base': str(Path(sys.executable).resolve().parents[1]),
    })
    task = _start(runtime, 'run_shell', {
        'command': 'printf started > started; /bin/sleep 1; printf late > late',
    })
    started = runtime.workspace / 'started'
    deadline = time.monotonic() + 5
    while not started.is_file() and time.monotonic() < deadline:
        progress = _status(runtime, task, wait=0.05)
        assert progress['status'] in ('running', 'queued'), progress
    assert started.read_text() == 'started'
    assert runtime.call('cancel_tool', {'task_id': task}, timeout=10)['status'] == 'cancelled'
    time.sleep(1)
    assert not (runtime.workspace / 'late').exists()


def test_independent_downloads_do_not_hold_the_archive_index_lock(tmp_path, monkeypatch):
    archive = web_sources.ResearchSources(tmp_path)
    slow_started, release_slow = Event(), Event()
    other = 'https://docs.example/other'

    def download(url, output, *, admit, timeout, proxy, progress):
        from types import SimpleNamespace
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


def test_oversized_tool_result_keeps_the_task_and_source_handles():
    exchange = {'tool_call': {'name': 'tool_status'}, 'result': {
        'source_id': SOURCE_ID, 'task_id': 'task', 'status': 'completed',
        'result': {'text': 'x' * TOOL_HISTORY_BYTES},
    }}
    compact, _ = agents._tool_history_record(exchange)
    assert compact['result'] == {'source_id': SOURCE_ID, 'task_id': 'task', 'status': 'completed'}
