"""Offline coverage of Pi's host-side public search and source archive."""
from io import BytesIO
import json
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import research
from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.customization.workflow.web_sources import ResearchSources, configured_download_root

HOST = 'https://docs.example'
POLICY = {'allowed_domains': ['docs.example']}
GUIDE = HOST + '/portal/meter'


class Response(BytesIO):
    def __init__(self, status, body, headers):
        super().__init__(body)
        self.code, self.length, self.headers = status, len(body), headers


def bind_http(monkeypatch, pages):
    connections = []

    def opened(request, *, timeout):
        target = request.full_url
        connections.append(target)
        status, contents, headers = pages[target]
        return Response(status, contents, headers)

    monkeypatch.setattr(web_gateway, '_public_target', lambda *_args: ('docs.example', 443, '93.184.216.34'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', lambda *_: SimpleNamespace(open=opened))
    return connections


def test_search_keeps_ranked_results_and_does_not_fetch_links(tmp_path, monkeypatch):
    env = {research.SEARCH_URL_ENV: 'https://search.example/public?language=en&q=stale',
           research.SEARCH_KEY_ENV: 'fixture-credential'}
    service = research.Research(tmp_path, env=env, timeout=5)
    query = 'tide & depth'
    hits = [{'title': f'Document {i}', 'url': f'{HOST}/{i}', 'content': 'A whole sentence.',
             'engine': 'synthetic', 'score': i, 'publishedDate': '2026-11-01'} for i in range(3)]
    response = {'results': [*hits, hits[1], {'url': 'file:///local'}, {'url': 'https://x:y@docs.example'}]}

    def search(request, *, timeout):
        target = urlsplit(request.full_url)
        assert target.netloc == 'search.example' and target.path == '/public/search'
        assert parse_qs(target.query) == {'language': ['en'], 'q': [query], 'format': ['json']}
        assert request.get_header('Authorization') == 'Bearer fixture-credential'
        assert timeout == 5
        return BytesIO(json.dumps(response).encode())

    monkeypatch.setattr(research, 'build_opener', lambda *_: SimpleNamespace(open=search))
    monkeypatch.setattr(service.archive, 'acquire', lambda *a, **kw: pytest.fail('search initiated a fetch'))
    assert service.search(query) == {'query': query, 'results': hits}


def test_fetch_remains_available_without_a_search_service(tmp_path, monkeypatch):
    service = research.Research(tmp_path, env={}, timeout=5)
    connections = bind_http(monkeypatch, {GUIDE: (200, b'public data', {'Content-Type': 'text/plain'})})
    with pytest.raises(ToolError, match='HG_CUSTOMIZATION_SEARCH_URL'):
        service.search('depth')
    assert service.fetch(GUIDE)['result']['status'] == 'readable'
    assert connections == [GUIDE]


def test_relative_download_root_is_rejected(tmp_path):
    with pytest.raises(ValueError, match='HG_CUSTOMIZATION_DOWNLOAD_DIR must be an absolute directory'):
        with configured_download_root(tmp_path, 'run', 'relative-downloads', harness_root=tmp_path / 'base'):
            pytest.fail('relative download directory was accepted')


def test_external_archive_is_released_if_initialization_fails(tmp_path):
    downloads = tmp_path / 'downloads'
    archive = tmp_path / 'research-sources'
    with pytest.raises(OSError, match='synthetic initialization error'):
        with configured_download_root(tmp_path, 'run', downloads, harness_root=tmp_path / 'base'):
            assert archive.resolve() == downloads / 'run'
            raise OSError('synthetic initialization error')
    assert not archive.is_symlink()
    assert not list(downloads.iterdir())


def test_open_reports_unrendered_pages_separately_from_access_denial(tmp_path, monkeypatch):
    restricted = HOST + '/restricted'
    script_only = b'<html><head><title>Observations</title></head><body><div id="app"></div><script>init()</script></body></html>'
    connections = bind_http(monkeypatch, {
        GUIDE: (200, script_only, {'Content-Type': 'text/html'}),
        restricted: (403, b'Sign in', {'Content-Type': 'text/html'}),
    })
    service = research.Research(tmp_path, env={}, timeout=5, policy=POLICY)

    result = service.fetch(GUIDE)['result']
    assert result['status'] == 'no_readable_content'
    assert result['sections'] == []
    assert service.archive.original(result['source_id']).read_bytes() == script_only
    with pytest.raises(ToolError, match='403.*access was denied'):
        service.fetch(restricted)
    assert connections == [GUIDE, restricted]


def test_reused_http_fetch_checks_each_hop_before_connecting(tmp_path, monkeypatch):
    start = HOST + '/start'
    final = HOST + '/data/public%20report.txt'
    rejected = HOST + '/rejected'
    connections = bind_http(monkeypatch, {
        start: (302, b'', {'Location': final}),
        final: (200, b'public data', {'Content-Type': 'text/plain'}),
        rejected: (302, b'', {'Location': 'https://other.example/private'}),
    })
    sources = ResearchSources(tmp_path, POLICY)
    source = sources.acquire(start, timeout=5)
    assert connections == [start, final]
    assert source['web']['final_url'] == final
    original = sources.original(source['id'])
    assert original.name == 'public report.txt'
    assert original.read_bytes() == b'public data'

    with pytest.raises(ToolError):
        sources.acquire(rejected, timeout=5)
    assert connections == [start, final, rejected]


@pytest.mark.parametrize(('headers', 'filename'), [
    ({'Content-Type': 'application/pdf',
      'Content-Disposition': "attachment; filename=paper.pdf; filename*=UTF-8''%E6%B5%B7%E6%B4%8B.pdf"}, '海洋.pdf'),
    ({'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename=README'}, 'README'),
    ({'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="../record.json"'},
     'download.pdf'),
    ({'Content-Type': 'application/pdf'}, 'download.pdf'),
])
def test_source_filenames_from_response_headers(tmp_path, monkeypatch, headers, filename):
    url = HOST + '/'
    body = b'%PDF-1.7 synthetic'
    bind_http(monkeypatch, {url: (200, body, headers)})
    sources = ResearchSources(tmp_path, POLICY)

    source = sources.acquire(url, timeout=5)

    recovered = ResearchSources(tmp_path, POLICY)
    original = recovered.original(source['id'])
    assert original.name == filename
    assert original.read_bytes() == body
    artifact = recovered.record(source['id'])['artifact']
    assert artifact['filename'] == filename
    assert artifact['path'] == f"/sources/{source['id']}/{filename}"


def test_source_archive_requires_a_filename_in_its_record(tmp_path):
    source_id = 'web-' + 'a' * 32
    directory = tmp_path / 'research-sources' / source_id
    directory.mkdir(parents=True)
    artifact = {'id': source_id, 'kind': 'file', 'path': f'/sources/{source_id}/original', 'encoding': None}
    atomic(directory / 'record.json', {'id': source_id, 'artifact': artifact})
    original = directory / 'original'
    original.write_bytes(b'Stored source data')

    with pytest.raises(ToolError, match='invalid filename in web source record'):
        ResearchSources(tmp_path).original(source_id)


def test_cached_url_rechecks_its_own_redirect_chain(tmp_path, monkeypatch):
    alias = HOST + '/alias'
    hop = 'https://collection.example/link'
    final = HOST + '/original'
    connections = bind_http(monkeypatch, {
        final: (200, b'public data', {'Content-Type': 'text/plain'}),
        alias: (302, b'', {'Location': hop}),
        hop: (302, b'', {'Location': final}),
    })
    broad = ResearchSources(tmp_path, {'allowed_domains': ['docs.example', 'collection.example']})
    original = broad.acquire(final, timeout=5)
    assert broad.acquire(alias, timeout=5)['id'] == original['id']
    expected = [final, alias, hop, final]
    assert connections == expected

    narrow = ResearchSources(tmp_path, POLICY)
    with pytest.raises(ToolError, match='outside the approved domains'):
        narrow.acquire(alias, timeout=5)
    assert narrow.acquire(final, timeout=5)['id'] == original['id']
    assert connections == expected


def test_download_tool_publishes_large_files_and_cleans_up_truncated_transfers(tmp_path, monkeypatch):
    run_root = tmp_path / 'run'
    service = research.Research(run_root, env={}, timeout=15, policy=POLICY)
    base_url = 'https://docs.example'
    size = 16 * 1024 * 1024 + 1

    class Response:
        code = 200

        def __init__(self, declared, available):
            self.headers = {'Content-Type': 'application/octet-stream', 'Content-Length': str(declared)}
            self.length = declared
            self.available = available

        def assert_origins(self):
            root = run_root / 'research-sources'
            assert all(path.stat().st_size == size for path in root.glob('web-*/complete.bin'))

        def __enter__(self):
            return self

        def __exit__(self, *error):
            self.assert_origins()

        def read1(self, requested):
            self.assert_origins()
            count = min(requested, self.available)
            self.available -= count
            self.length -= count
            return b'\xff' * count

    complete = Response(size, size)
    truncated = Response(65_538, 65_537)
    responses = {f'{base_url}/complete.bin': complete, f'{base_url}/truncated.bin': truncated}
    monkeypatch.setattr(web_gateway, '_public_target', lambda *_args: ('docs.example', 443, '203.0.113.1'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', lambda *_: SimpleNamespace(
        open=lambda request, **_: responses[request.full_url]))

    result = service.fetch(f'{base_url}/complete.bin')['result']
    source_id = result['source_id']
    assert result['status'] == 'file' and result['bytes'] == size
    assert result['path'] == f'/sources/{source_id}/complete.bin'
    original = service.archive.original(source_id)
    assert original.stat().st_size == size
    with original.open('rb') as stream:
        assert stream.read(1) == b'\xff'
        stream.seek(-1, 2)
        assert stream.read() == b'\xff'

    def payload_files():
        return {item for item in run_root.rglob('*') if item.is_file() and '.url-locks' not in item.parts}

    files_before = payload_files()
    with pytest.raises(ToolError):
        service.fetch(f'{base_url}/truncated.bin')
    assert truncated.available == 0
    assert payload_files() == files_before


@pytest.mark.parametrize('configured', [False, True], ids=['no-proxy', 'configured-proxy'])
def test_builder_selects_the_customization_proxy_per_request(tmp_path, monkeypatch, configured):
    legacy_proxy = 'http://legacy-proxy.example:8080'
    customization_proxy = 'http://customization-proxy.example:8080'
    monkeypatch.setenv('HG_WEB_PROXY', legacy_proxy)
    if configured:
        monkeypatch.setenv('HG_CUSTOMIZATION_WEB_PROXY', customization_proxy)
    else:
        monkeypatch.delenv('HG_CUSTOMIZATION_WEB_PROXY', raising=False)
    url = f'{HOST}/references/reading.html'
    connections = []

    def opener(host, port, address, proxy):
        def open_request(request, *, timeout):
            connections.append((request.full_url, proxy))
            return Response(200, b'<h1>Fixture</h1><p>A published reference.</p>',
                            {'Content-Type': 'text/html; charset=utf-8'})

        return SimpleNamespace(open=open_request)

    monkeypatch.setattr(web_gateway, '_public_target', lambda *_args: ('docs.example', 443, '93.184.216.34'))
    monkeypatch.setattr(web_gateway, '_fetch_opener', opener)
    service = research.Research(tmp_path, env={}, timeout=5, policy=POLICY)
    direct = service.fetch(url)['result']
    assert connections == [(url, None)]
    assert direct['network_route'] == 'direct'
    if not configured:
        with pytest.raises(ToolError, match='no customization web proxy'):
            service.fetch(url, use_proxy=True)
        assert connections == [(url, None)]
        return

    proxied = service.fetch(url, use_proxy=True)['result']
    assert proxied['source_id'] != direct['source_id']
    assert service.fetch(url, use_proxy=False)['result']['source_id'] == direct['source_id']
    assert service.fetch(url, use_proxy=True)['result']['source_id'] == proxied['source_id']
    with pytest.raises(ToolError, match='boolean'):
        service.fetch(url, use_proxy='true')
    assert connections == [(url, None), (url, customization_proxy)]
    archive = service.archive.record(proxied['source_id'])
    assert archive['web']['network_route'] == 'proxy'
    assert customization_proxy not in json.dumps(archive)
