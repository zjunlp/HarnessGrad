"""Offline coverage for the worker's compact tool and reference activity."""
import http.client
import io
import json
import sys
import time
from types import SimpleNamespace
import urllib.request

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import timeline, tool_runtime, worker
from harnessgrad.customization.workflow.activity import record_activity
from harnessgrad.customization.workflow.store import atomic


class Response(io.BytesIO):
    code = status = 200
    msg = 'OK'
    headers = {'Content-Type': 'application/octet-stream'}
    length = 4

    def __init__(self, *, stalls=False):
        super().__init__(b'data')
        self.stalls = stalls

    def info(self):
        return self.headers

    def read1(self, length):
        if self.stalls and self.tell():
            raise TimeoutError('synthetic network details')
        return super().read1(length)


def test_web_fetch_records_network_phases_and_preserves_partial_byte_count(tmp_path, monkeypatch):
    monkeypatch.setattr(web_gateway, '_resolve_stream_ips', lambda *_args: ['93.184.216.34'])
    connection = SimpleNamespace(settimeout=lambda _remaining: None, close=lambda: None,
                                 shutdown=lambda _mode: None)
    connection.dup = lambda: connection
    monkeypatch.setattr(web_gateway, '_connect_pinned', lambda *_args: connection)
    monkeypatch.setattr(web_gateway.ssl, 'create_default_context', lambda: SimpleNamespace(
        wrap_socket=lambda sock, **_options: sock))
    monkeypatch.setattr(http.client.HTTPConnection, '_tunnel', lambda _client: None)
    responses = iter([Response(), Response(stalls=True)])
    monkeypatch.setattr(http.client.HTTPConnection, 'getresponse', lambda _client: next(responses))

    def open_response(_handler, connect, request, **_options):
        http = connect(request.host, timeout=request.timeout)
        http.connect()
        return http.getresponse()

    monkeypatch.setattr(urllib.request.AbstractHTTPHandler, 'do_open', open_response)
    monkeypatch.setenv('HG_CUSTOMIZATION_WEB_PROXY', 'http://proxy.example:18080')
    job = tmp_path / 'jobs' / 'build-job'
    job.mkdir(parents=True)
    runtime = tool_runtime.ToolRuntime(tmp_path, job, 'build', web_policy={'allowed_domains': ['docs.example']})
    arguments = {'url': 'https://docs.example/data.bin?case=raw-private-query', 'use_proxy': True}
    with timeline.bind(job, role='build'):
        result = runtime.call('download_file', arguments, timeout=5)
        assert runtime.call('download_file', arguments, timeout=5)['source_id'] == result['source_id']
        with pytest.raises(TimeoutError):
            runtime.call('download_file', {**arguments, 'url': 'https://docs.example/slow.bin'}, timeout=5)

    events = timeline.page(tmp_path)['events']
    phases = {(event['event'], event['status']) for event in events}
    assert {('web_dns', 'completed'), ('web_connect', 'completed'), ('web_proxy', 'completed'),
            ('web_tls', 'completed'), ('web_response', 'completed'), ('web_archive', 'reused'),
            ('web_download', 'completed'), ('web_download', 'timeout')} <= phases
    failed = next(event for event in events if event['event'] == 'web_download' and event['status'] == 'timeout')
    assert failed['job'] == 'build-job' and failed['fields']['role'] == 'build'
    assert failed['fields']['host'] == 'docs.example' and failed['fields']['route'] == 'proxy'
    assert failed['fields']['bytes_received'] == failed['fields']['bytes_total'] == 4
    log = (tmp_path / timeline.FILENAME).read_text()
    assert all(value not in log for value in ('raw-private-query', 'synthetic network details', 'proxy.example', 'data.bin'))
    assert len(list((job / 'acquired-sources').glob('*.json'))) == 1


def test_worker_logs_reference_success_failure_and_reuse_without_input_text(tmp_path):
    sources = [{'id': 'supplied', 'text': 'private fixture text'},
               {'id': 'unreadable', 'path': str(tmp_path / 'private-name.csv')}]
    for job_id in ('first-job', 'second-job'):
        job = tmp_path / 'jobs' / job_id
        atomic(job / 'request.json', {'kind': 'sources', 'payload': {'timeout': 5, 'sources': sources}})
        assert worker.main([str(job)]) == 0

    events = timeline.page(tmp_path)['events']
    assert {(event['job'], event['status']) for event in events if event['event'] == 'job'} == {
        ('first-job', 'started'), ('second-job', 'started')}
    assert {(event['job'], event['status']) for event in events if event['event'] == 'reference'} >= {
        ('first-job', 'completed'), ('first-job', 'failed'), ('second-job', 'reused')}
    failed = next(event for event in events if event['event'] == 'reference' and event['status'] == 'failed')
    assert failed['fields']['reason_code'] == 'unavailable_local'
    log = (tmp_path / timeline.FILENAME).read_text()
    assert 'private fixture text' not in log and 'private-name.csv' not in log


def test_timed_out_process_keeps_bounded_redacted_output_in_private_journal(tmp_path, monkeypatch):
    job = tmp_path / 'jobs' / 'shell-job'
    job.mkdir(parents=True)
    secret = 'synthetic-local-api-key'
    monkeypatch.setattr(tool_runtime, 'MAX_OUTPUT_BYTES', 64)
    command = ('import sys, time; '
               f'print("local-output {secret} " + "Z" * 100, flush=True); '
               'print("diagnostic-output", file=sys.stderr, flush=True); time.sleep(30)')
    with record_activity(job, env={'HG_CUSTOMIZATION_API_KEY': secret}):
        with pytest.raises(tool_runtime.ToolError, match='tool execution deadline exceeded'):
            with tool_runtime._tool_phase('shell', phase='execute'):
                tool_runtime._capture([sys.executable, '-c', command], time.monotonic() + 0.75)

    private = [json.loads(line) for line in (job / 'activity.jsonl').read_text().splitlines()]
    receipt, = private
    assert receipt['event'] == 'local_process_output' and receipt['status'] == 'timeout'
    assert 'local-output <redacted>' in receipt['stdout'] and receipt['stdout_truncated']
    assert receipt['stderr'] == 'diagnostic-output\n' and not receipt['stderr_truncated']
    assert secret not in str(receipt)
    public = timeline.page(tmp_path)['events']
    assert [(event['event'], event['status']) for event in public] == [('shell', 'timeout'), ('shell', 'started')]
    assert 'local-output' not in str(public) and secret not in str(public)
