"""Public progress events for Pi research jobs."""
import http.client
import io
from types import SimpleNamespace
import urllib.request

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import timeline
from harnessgrad.customization.workflow.research.worker import _execute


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
    staging = tmp_path / 'research-sources' / '.research-job-fixture'
    staging.mkdir(parents=True)

    def fetch(url):
        return _execute({'run_root': str(tmp_path), 'operation': 'fetch', 'job_id': 'fetch-job',
                         'policy': {'allowed_domains': ['docs.example']}, 'timeout': 5,
                         'staging': str(staging), 'arguments': {'url': url, 'use_proxy': True}})

    url = 'https://docs.example/data.bin'
    request = url + '?case=raw-private-query'
    result = fetch(request)
    assert fetch(request)['source'] == result['source']
    with pytest.raises(TimeoutError):
        fetch('https://docs.example/slow.bin')

    events = timeline.page(tmp_path)['events']
    phases = {(event['event'], event['status']) for event in events}
    assert {('web_dns', 'completed'), ('web_connect', 'completed'), ('web_proxy', 'completed'),
            ('web_tls', 'completed'), ('web_response', 'completed'), ('web_archive', 'reused'),
            ('web_download', 'completed'), ('web_download', 'timeout')} <= phases
    failed = next(event for event in events if event['event'] == 'web_download' and event['status'] == 'timeout')
    assert failed['job'] == 'fetch-job' and failed['fields']['operation'] == 'fetch'
    assert failed['fields']['host'] == 'docs.example' and failed['fields']['route'] == 'proxy'
    assert failed['fields']['bytes_received'] == failed['fields']['bytes_total'] == 4
    log = (tmp_path / timeline.FILENAME).read_text()
    assert all(value not in log for value in ('raw-private-query', 'synthetic network details', 'proxy.example'))
    saved = next(event for event in events if event['event'] == 'web_archive' and event['status'] == 'completed')
    assert saved['fields']['url'] == url and saved['fields']['filename'] == 'data.bin'
    assert len(list((tmp_path / 'research-sources').glob('web-*/record.json'))) == 1
