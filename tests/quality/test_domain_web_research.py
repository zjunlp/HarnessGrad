"""Offline coverage of Pi's host-side public search and source archive."""
from io import BytesIO
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import threading
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest

from eval.service import web_gateway
from harnessgrad.customization.workflow import research
from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.research import worker
from harnessgrad.customization.workflow.research.config import (
    SEARCH_ENGINE_ENV, SEARCH_PROVIDER_ENV, active_native_search, independent_search_capability,
)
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
    assert service.search(query) == {'query': query, 'results': hits, 'provider': 'searxng'}


def test_search_service_switch_does_not_reuse_or_expose_credentials(tmp_path, monkeypatch):
    server = {research.SEARCH_URL_ENV: 'https://search.example/agent?token=private-route',
              research.SEARCH_KEY_ENV: 'server-search-credential'}
    assert research.search_settings(server)['url'] == 'https://search.example/agent'
    assert 'private-route' not in json.dumps(research.search_binding(server))
    different = research.search_environment(server, {'provider': 'searxng', 'url': 'https://other.example'})
    assert research.SEARCH_KEY_ENV not in different
    changed_query = research.search_environment(server, {'provider': 'searxng',
                                                         'url': 'https://search.example/agent?tenant=other'})
    assert research.SEARCH_KEY_ENV not in changed_query
    retained = research.search_environment(server, {'provider': 'searxng'})
    assert retained[research.SEARCH_KEY_ENV] == server[research.SEARCH_KEY_ENV]
    env = research.search_environment(server, {'provider': 'zhipu', 'engine': 'search_pro_quark'})
    assert research.SEARCH_KEY_ENV not in env and not research.search_capability(env)
    env = research.search_environment(env, {'provider': 'zhipu', 'api_key': 'quark-search-credential'})
    preferred = research.search_binding(env)
    previous = research.search_binding({**env, SEARCH_ENGINE_ENV: 'search_pro_sogou'})
    assert preferred != previous and preferred == {'provider': 'zhipu', 'engine': 'search_pro_quark'}
    assert research.search_settings(env)['label'].endswith('(Search-Pro-Quark)')

    service = research.Research(tmp_path, env=env, timeout=5)
    monkeypatch.setattr(research, 'build_opener', lambda *_: pytest.fail('called before binding validation'))
    with pytest.raises(ToolError, match='search service changed'):
        service.search('tides', search_service=previous)
    hits = [{'link': GUIDE, 'title': 'Tides', 'content': 'quark-search-credential in error fixture'}]

    def open_search(request, *, timeout):
        assert request.full_url == 'https://open.bigmodel.cn/api/paas/v4/web_search'
        assert request.get_header('Authorization') == 'Bearer quark-search-credential'
        assert json.loads(request.data)['search_engine'] == 'search_pro_quark'
        return BytesIO(json.dumps({'search_result': hits}).encode())

    monkeypatch.setattr(research, 'build_opener', lambda *_: SimpleNamespace(open=open_search))
    result = service.search('tides', search_service=preferred)
    assert result['engine'] == 'search_pro_quark' and result['results'][0]['url'] == GUIDE
    assert 'quark-search-credential' not in json.dumps(result)


def test_search_settings_preserve_default_cli_behavior_and_validate_selection():
    assert research.search_settings({})['configured'] is False
    assert not research.search_capability({research.SEARCH_URL_ENV: 'https://search.example',
                                           SEARCH_PROVIDER_ENV: 'disabled'})
    assert not research.search_capability({research.SEARCH_URL_ENV: 'https://search.example',
                                           SEARCH_PROVIDER_ENV: 'unknown'})
    assert {entry['id'] for entry in research.search_providers()} == {
        'native', 'searxng', 'tavily', 'brave', 'brave-context', 'zhipu', 'deepseek', 'aliyun', 'tencent', 'kimi',
        'minimax', 'stepfun', 'doubao-custom', 'doubao-global', 'baidu',
    }
    with pytest.raises(ToolError, match='must select an engine'):
        research.search_environment({}, {'provider': 'zhipu', 'engine': 'pro'})
    with pytest.raises(ToolError, match='does not accept'):
        research.search_environment({}, {'provider': 'brave', 'url': 'https://other.example'})


def test_native_search_is_not_dispatched_as_an_independent_search(tmp_path, monkeypatch):
    env = research.search_environment({
        SEARCH_PROVIDER_ENV: 'brave',
        research.SEARCH_KEY_ENV: 'independent-secret-fixture',
        'HG_CUSTOMIZATION_BASE_URL': 'https://api.openai.com/v1',
        'HG_CUSTOMIZATION_MODEL': 'gpt-6-luna',
        'HG_CUSTOMIZATION_API_KEY': 'model-secret-fixture',
        'HG_CUSTOMIZATION_PI_WIRE_API': 'openai-responses',
    }, {'provider': 'native'})
    assert research.SEARCH_KEY_ENV not in env
    assert active_native_search(env).provider == 'openai'
    assert research.search_capability(env) and not independent_search_capability(env)
    assert research.search_settings(env)['configured'] is True
    assert research.search_settings(env)['api_key_set'] is False
    service = research.Research(tmp_path, env=env, timeout=5)
    monkeypatch.setattr(research, 'build_opener', lambda *_: pytest.fail('attempted independent search'))
    with pytest.raises(ToolError, match='workflow model request'):
        service.search('tides')

    relay = dict(env, HG_CUSTOMIZATION_BASE_URL='https://relay.example/v1')
    assert active_native_search(relay) is None
    assert not research.search_capability(relay)


def test_brave_context_search_keeps_all_source_passages(tmp_path, monkeypatch):
    key = 'fixture-context-subscription-key'
    env = {SEARCH_PROVIDER_ENV: 'brave-context', research.SEARCH_KEY_ENV: key}
    service = research.Research(tmp_path, env=env, timeout=5)
    response = {
        'grounding': {'generic': [{'url': GUIDE, 'title': 'Tides', 'snippets': [
            'Tidal datums use local reference levels.', f'Another passage with {key}',
        ]}], 'map': []},
        'sources': {GUIDE: {'title': 'Tides', 'hostname': 'docs.example',
                            'snippet': 'Tidal datums use local reference levels.'}},
    }

    def open_search(request, *, timeout):
        assert request.full_url == 'https://api.search.brave.com/res/v1/llm/context'
        assert request.get_header('X-subscription-token') == key
        assert json.loads(request.data)['q'] == 'tidal datum'
        assert timeout == 5
        return BytesIO(json.dumps(response).encode())

    monkeypatch.setattr(research, 'build_opener', lambda *_: SimpleNamespace(open=open_search))
    with pytest.raises(ToolError, match='search service changed'):
        service.search('tidal datum', search_service={'provider': 'brave'})
    result = service.search('tidal datum', search_service=research.search_binding(env))
    assert result['provider'] == 'brave-context'
    hit, = result['results']
    assert hit['url'] == GUIDE and hit['title'] == 'Tides'
    assert hit['content'] == 'Tidal datums use local reference levels.'
    assert hit['snippets'][0] == hit['content']
    assert hit['snippets'][1].startswith('Another passage with ')
    assert key not in json.dumps(result)


@pytest.mark.parametrize(('provider', 'engine', 'host', 'path', 'response'), [
    ('minimax', 'global', 'api.minimax.io', '/v1/coding_plan/search',
     {'organic': [{'link': GUIDE, 'title': 'Tides', 'snippet': 'Fixture'}],
      'related_searches': [{'query': 'tide datum'}]}),
    ('stepfun', '', 'api.stepfun.com', '/v1/search',
     {'results': [{'url': GUIDE, 'title': 'Tides', 'snippet': 'Fixture', 'content': 'Longer excerpt'}]}),
    ('doubao-custom', '', 'open.feedcoopapi.com', '/search_api/web_search',
     {'Result': {'WebResults': [{'Url': GUIDE, 'Title': 'Tides', 'Snippet': 'Fixture'}]}}),
    ('doubao-global', '', 'open.feedcoopapi.com', '/search_api/global_search',
     {'Result': {'ErrorCode': 0, 'Documents': [
         {'Url': GUIDE, 'Title': 'Tides', 'Snippet': [{'Type': 'text', 'Text': 'Fixture'}]},
     ]}}),
    ('baidu', 'pro', 'qianfan.baidubce.com', '/v2/ai_search/web_search',
     {'references': [{'url': GUIDE, 'title': 'Tides', 'snippet': 'Fixture'}]}),
])
def test_search_routes_to_the_selected_additional_provider(
    tmp_path, monkeypatch, provider, engine, host, path, response,
):
    env = {SEARCH_PROVIDER_ENV: provider, research.SEARCH_KEY_ENV: 'fixture-search-credential',
           SEARCH_ENGINE_ENV: engine, 'HG_CUSTOMIZATION_MODEL': 'model-from-another-provider'}
    service = research.Research(tmp_path, env=env, timeout=5)

    def open_search(request, *, timeout):
        target = urlsplit(request.full_url)
        assert (target.scheme, target.netloc, target.path) == ('https', host, path)
        assert request.get_header('Authorization') == 'Bearer fixture-search-credential'
        assert 'model' not in json.loads(request.data)
        assert timeout == 5
        return BytesIO(json.dumps(response).encode())

    monkeypatch.setattr(research, 'build_opener', lambda *_: SimpleNamespace(open=open_search))
    result = service.search('tides', search_service=research.search_binding(env))
    assert result['provider'] == provider
    assert result.get('engine', '') == engine
    assert [(hit['url'], hit['content']) for hit in result['results']] == [(GUIDE, 'Fixture')]
    if provider == 'minimax':
        assert result['related_searches'] == ['tide datum']


def test_minimax_credential_is_scoped_to_region():
    key = 'fixture-cn-search-key'
    env = {SEARCH_PROVIDER_ENV: 'minimax', research.SEARCH_KEY_ENV: key}
    assert research.search_settings(env)['engine'] == 'cn'
    assert research.search_environment(env, {'provider': 'minimax', 'engine': 'cn'})[research.SEARCH_KEY_ENV] == key
    env = research.search_environment(env, {'provider': 'minimax', 'engine': 'global'})
    assert research.SEARCH_KEY_ENV not in env and not research.search_capability(env)
    env = research.search_environment(env, {'provider': 'minimax', 'api_key': 'fixture-global-search-key'})
    assert research.search_binding(env) == {'provider': 'minimax', 'engine': 'global'}


def test_search_worker_receives_selected_service_configuration(tmp_path):
    class SearchFixture(BaseHTTPRequestHandler):
        def do_GET(self):
            if (self.path != '/search?q=fixture&format=json'
                    or self.headers.get('Authorization') != 'Bearer loopback-credential'):
                self.send_error(400)
                return
            data = json.dumps({'results': [{'url': GUIDE, 'title': 'Fixture'}]}).encode()
            self.send_response(200)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(data)

    with HTTPServer(('127.0.0.1', 0), SearchFixture) as server:
        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            env = {SEARCH_PROVIDER_ENV: 'searxng', research.SEARCH_URL_ENV: f'http://127.0.0.1:{server.server_port}',
                   research.SEARCH_KEY_ENV: 'loopback-credential'}
            result = worker.run('search', {'query': 'fixture', 'search_service': research.search_binding(env)},
                                run_root=tmp_path, env=env, timeout=5)
        finally:
            server.shutdown()
            thread.join()
    assert result['provider'] == 'searxng' and result['results'][0]['url'] == GUIDE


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
