import json
from urllib.parse import parse_qs, urlsplit

import pytest

from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.research.providers import (
    KIMI_ENGINES,
    ZHIPU_ENGINES,
    make_provider_request,
    parse_provider_results,
)


QUERY = 'NOAA 海潮 & salinity'
KEY = 'offline-fixture-key'
URL = 'https://example.org/page'


@pytest.mark.parametrize(('provider', 'engine', 'url', 'payload'), [
    ('tavily', None, 'https://api.tavily.com/search',
     {'query': QUERY, 'search_depth': 'basic', 'include_published_date': True}),
    ('deepseek', None, 'https://api.deepseek.com/v1/tools/search', {'query': QUERY}),
    *((
        'zhipu', engine, 'https://open.bigmodel.cn/api/paas/v4/web_search',
        {'search_query': QUERY, 'search_engine': engine, 'search_intent': False},
    ) for engine in ZHIPU_ENGINES),
    ('kimi', 'basic', 'https://api.moonshot.cn/v1/tools/search', {'text_query': QUERY}),
    ('kimi', 'pro', 'https://api.moonshot.cn/v1/tools/search_pro', {'text_query': QUERY}),
])
def test_post_search_sends_a_query_to_the_official_endpoint(provider, engine, url, payload):
    request = make_provider_request(provider, QUERY, credential=KEY, engine=engine)
    assert request.full_url == url
    assert request.get_method() == 'POST'
    assert request.get_header('Authorization') == f'Bearer {KEY}'
    assert request.get_header('Content-type') == 'application/json'
    assert json.loads(request.data) == payload


def test_brave_search_authenticates_with_a_subscription_header():
    request = make_provider_request('brave', QUERY, credential=KEY)
    url = urlsplit(request.full_url)
    assert request.get_method() == 'GET'
    assert (url.scheme, url.hostname, url.path) == ('https', 'api.search.brave.com', '/res/v1/web/search')
    assert parse_qs(url.query) == {
        'q': [QUERY], 'result_filter': ['web'], 'text_decorations': ['false'], 'extra_snippets': ['true'],
    }
    assert request.get_header('X-subscription-token') == KEY
    assert request.get_header('Authorization') is None


def test_brave_llm_context_requests_source_metadata_using_a_subscription_header():
    request = make_provider_request('brave-context', QUERY, credential=KEY)
    assert request.get_method() == 'POST'
    assert request.full_url == 'https://api.search.brave.com/res/v1/llm/context'
    assert request.get_header('X-subscription-token') == KEY
    assert request.get_header('Authorization') is None
    assert request.get_header('Content-type') == 'application/json'
    assert json.loads(request.data) == {'q': QUERY, 'enable_source_metadata': True}


def test_brave_llm_context_keeps_passages_and_matches_source_metadata_by_url():
    other_url = 'https://second.example/ocean'
    snippets = ['A passage from the page', '{"table": ["station", "salinity"]}']
    source = {'hostname': 'example.org', 'site_name': 'Observatory',
              'age': ['January 2, 2026', '2026-01-02', 'this year', '2026-01-02T03:04:00Z'],
              'favicon': 'https://example.org/icon.png', 'description': 'Site description',
              'thumbnail': {'src': 'https://example.org/thumb.jpg', 'original': 'https://example.org/image.jpg'},
              'fetched_content_timestamp': 1_767_324_000}
    response = {
        'grounding': {
            'generic': [
                {'url': URL, 'title': 'Salinity', 'snippets': snippets},
                {'url': other_url, 'snippets': ['Independent passage']},
                {'url': URL, 'title': 'Duplicate'},
                {'url': 'file:///private'},
                {'url': ['not a URL']},
            ],
            'map': [],
        },
        'sources': {
            other_url: {'title': 'Tides', 'hostname': 'second.example'},
            URL: {**source, 'snippet': 'Most relevant passage'},
        },
    }
    assert parse_provider_results('brave-context', response) == [
        {'provider': 'brave-context', 'url': URL, 'title': 'Salinity',
         'content': 'Most relevant passage', 'snippets': snippets, **source},
        {'provider': 'brave-context', 'url': other_url, 'title': 'Tides',
         'content': 'Independent passage', 'snippets': ['Independent passage'], 'hostname': 'second.example'},
    ]


@pytest.mark.parametrize(('provider', 'engine', 'body', 'fields'), [
    ('tavily', None, {'results': [{'url': URL, 'title': 'T', 'content': 'C', 'score': 0.9,
                                 'published_date': '2026-01-02'}]},
     {'content': 'C', 'score': 0.9, 'publishedDate': '2026-01-02'}),
    ('brave', None, {'web': {'results': [{'url': URL, 'title': 'T', 'description': 'C',
                                         'extra_snippets': ['another excerpt'], 'page_age': '2026-01-02'}]}},
     {'content': 'C', 'extra_snippets': ['another excerpt'], 'page_age': '2026-01-02'}),
    ('zhipu', 'search_pro_sogou', {'search_result': [{'link': URL, 'title': 'T', 'content': 'C',
                                                    'media': 'Sogou example', 'publish_date': '2026-01-02'}]},
     {'content': 'C', 'media': 'Sogou example', 'publishedDate': '2026-01-02'}),
    ('deepseek', None, {'results': [{'url': URL, 'title': 'T', 'summary': 'C', 'snippet': 'short',
                                    'date': '2026-01-02', 'authority': 3, 'rerank_score': 1.5}]},
     {'content': 'C', 'snippet': 'short', 'publishedDate': '2026-01-02', 'authority': 3, 'rerank_score': 1.5}),
    ('kimi', 'basic', {'search_results': [{'url': URL, 'title': 'T', 'snippet': 'C', 'text': 'whole page',
                                          'date': '2026-01-02'}]},
     {'content': 'C', 'raw_content': 'whole page', 'publishedDate': '2026-01-02'}),
    ('kimi', 'pro', {'search_results': [{'url': URL, 'title': 'T', 'snippet': 'C',
                                        'chunks': [{'text': 'relevant passage', 'score': 1.4}]}]},
     {'content': 'C', 'chunks': [{'text': 'relevant passage', 'score': 1.4}]}),
])
def test_search_results_keep_provider_evidence(provider, engine, body, fields):
    expected = {'provider': provider, 'url': URL, 'title': 'T', **fields}
    if engine:
        expected['engine'] = engine
    assert parse_provider_results(provider, body, engine=engine) == [expected]


def test_results_preserve_first_provider_rank_and_skip_invalid_urls():
    hits = [
        {'url': 'https://example.org/top', 'content': 'top', 'score': 0.1},
        {'url': 'javascript:alert(1)', 'content': 'invalid scheme'},
        {'url': '/no-host', 'content': 'no host'},
        {'url': 'https://@example.org/page', 'content': 'credentials'},
        {'url': 'https://example.org:bad-port/page', 'content': 'invalid port'},
        {'url': 'https://example.org/top', 'content': 'duplicate'},
        {'url': 'https://example.org/bottom', 'content': 'bottom', 'score': 0.9},
    ]
    results = parse_provider_results('tavily', {'results': hits})
    assert [hit['content'] for hit in results] == ['top', 'bottom']


def test_empty_and_malformed_provider_results_are_distinct():
    assert parse_provider_results('brave', {'type': 'search', 'query': {'original': 'q'}}) == []
    assert parse_provider_results('brave', {'type': 'search', 'query': None, 'web': None}) == []
    assert parse_provider_results('zhipu', {'search_result': []}) == []
    assert parse_provider_results('brave-context', {'grounding': {'generic': [], 'map': []}}) == []
    with pytest.raises(ToolError, match='did not return a search results list'):
        parse_provider_results('brave', {'web': {'results': None}})
    with pytest.raises(ToolError, match='did not return a search results list'):
        parse_provider_results('brave-context', {'grounding': {'generic': None}})


@pytest.mark.parametrize('provider', ['brave', 'brave-context', 'zhipu', 'kimi', 'deepseek'])
def test_provider_error_message_is_not_forwarded(provider):
    with pytest.raises(ToolError, match='returned a search error') as excinfo:
        parse_provider_results(provider, {'error': {'message': f'request dump {KEY}'}})
    assert KEY not in str(excinfo.value)


def test_provider_engine_choices_and_invalid_credentials():
    assert tuple(ZHIPU_ENGINES.values()) == ('Search-Std', 'Search-Pro', 'Search-Pro-Sogou', 'Search-Pro-Quark')
    assert tuple(KIMI_ENGINES.values()) == ('联网搜索 Basic', '联网搜索 Pro')
    with pytest.raises(ToolError, match='search engine'):
        make_provider_request('zhipu', QUERY, credential=KEY, engine='unknown')
    invalid_key = KEY + '\nsecret'
    with pytest.raises(ToolError, match='invalid characters') as excinfo:
        make_provider_request('tavily', QUERY, credential=invalid_key)
    assert 'secret' not in str(excinfo.value)
