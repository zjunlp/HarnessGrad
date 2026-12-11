"""Offline coverage for MiniMax M Plan and StepFun independent search."""

import json

import pytest

from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.research import minimax_step as search


@pytest.mark.parametrize(('region', 'host'), [
    (None, 'api.minimax.cn'),
    ('cn', 'api.minimax.cn'),
    ('global', 'api.minimax.io'),
])
def test_minimax_uses_the_first_party_endpoint_for_the_m_plan_key_region(region, host):
    request = search.make_provider_request('minimax', '潮位记录', credential='fixture-key', region=region)

    assert request.full_url == f'https://{host}/v1/coding_plan/search'
    assert request.get_method() == 'POST'
    assert request.get_header('Authorization') == 'Bearer fixture-key'
    assert request.get_header('Content-type') == 'application/json'
    assert json.loads(request.data) == {'q': '潮位记录'}


def test_stepfun_uses_a_standalone_query_and_vendor_default_count():
    request = search.make_provider_request('stepfun', '潮位记录', credential='fixture-key')

    assert request.full_url == 'https://api.stepfun.com/v1/search'
    assert request.get_method() == 'POST'
    assert request.get_header('Authorization') == 'Bearer fixture-key'
    assert request.get_header('Content-type') == 'application/json'
    assert json.loads(request.data) == {'query': '潮位记录'}


def test_minimax_never_sends_its_key_to_an_arbitrary_origin():
    with pytest.raises(ToolError, match='select the MiniMax M Plan API key region'):
        search.make_provider_request('minimax', 'keywords', credential='fixture-key',
                                     region='https://example.test')


@pytest.mark.parametrize('provider', ['minimax', 'stepfun'])
@pytest.mark.parametrize('credential', [None, '', 'fixture-key\nforged-header'])
def test_a_valid_bearer_key_is_needed(provider, credential):
    with pytest.raises(ToolError, match='API key') as caught:
        search.make_provider_request(provider, 'keywords', credential=credential)
    assert 'fixture-key' not in str(caught.value)


def test_minimax_keeps_ranked_organic_results_and_related_query_suggestions():
    first = {'title': 'Tides', 'link': 'https://example.test/tides',
             'snippet': 'Tide-gauge measurements', 'date': '2026-10-31'}
    second = {'title': 'NOAA observations', 'link': 'https://example.test/noaa'}
    body = {'organic': [first, {'link': 'data:text/html,fixture'}, second, first],
            'related_searches': [{'query': 'tide gauge'}, {'query': None}, {'query': ' '}, {'query': 'sea level'}],
            'base_resp': {'status_code': 0, 'status_msg': 'success'}}

    assert search.parse_provider_results('minimax', body) == [
        {'url': first['link'], 'title': 'Tides', 'content': 'Tide-gauge measurements',
         'publishedDate': '2026-10-31', 'provider': 'minimax'},
        {'url': second['link'], 'title': 'NOAA observations', 'provider': 'minimax'},
    ]
    assert search.search_metadata('minimax', body) == {'related_searches': ['tide gauge', 'sea level']}
    assert search.search_metadata('minimax', {'organic': []}) == {}
    assert search.parse_provider_results('minimax', {'organic': []}) == []


def test_stepfun_keeps_snippets_full_text_and_index_time_separately():
    body = {'query': '潮位记录', 'category': '', 'results': [
        {'url': 'https://example.test/tides', 'title': 'Tides', 'position': 1, 'time': '2026-11-02T00:00:00',
         'snippet': 'Summary', 'content': 'Full text from the index'},
        {'url': 'https://example.test/tide-gauges', 'title': 'Tide gauges', 'position': 2, 'content': 'Full text'},
    ]}

    assert search.parse_provider_results('stepfun', body) == [
        {'url': 'https://example.test/tides', 'title': 'Tides', 'position': 1, 'indexedAt': '2026-11-02T00:00:00',
         'content': 'Summary', 'raw_content': 'Full text from the index', 'provider': 'stepfun'},
        {'url': 'https://example.test/tide-gauges', 'title': 'Tide gauges', 'position': 2,
         'content': 'Full text', 'raw_content': 'Full text', 'provider': 'stepfun'},
    ]
    assert search.search_metadata('stepfun', body) == {}
    assert search.parse_provider_results('stepfun', {'results': []}) == []


@pytest.mark.parametrize(('provider', 'body', 'message'), [
    ('minimax', {'base_resp': {'status_code': 1004, 'status_msg': 'fixture-key'}}, 'rejected the M Plan API key'),
    ('minimax', {'base_resp': {'status_code': 2038, 'status_msg': 'fixture-key'}}, 'real-name verification'),
    ('minimax', {'base_resp': {'status_code': 1000, 'status_msg': 'fixture-key'}}, 'returned a search error'),
    ('stepfun', {'error': {'message': 'fixture-key'}}, 'returned a search error'),
    ('stepfun', {'malformed': 'fixture-key'}, 'did not return a search results list'),
])
def test_vendor_errors_do_not_echo_provider_messages(provider, body, message):
    with pytest.raises(ToolError, match=message) as caught:
        search.parse_provider_results(provider, body)
    assert 'fixture-key' not in str(caught.value)
