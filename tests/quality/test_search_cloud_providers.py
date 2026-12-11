"""Offline coverage for the official Alibaba and Tencent search APIs."""

import json

import pytest

from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.research import cloud_providers as cloud


@pytest.mark.parametrize('host', [
    'tenant.platform-cn-shanghai.opensearch.aliyuncs.com',
    'tenant.platform-eu-central-1-vpc.opensearch.aliyuncs.com',
])
def test_aliyun_uses_the_workspaces_first_party_origin_and_key(host):
    request = cloud.make_provider_request('aliyun', '潮位记录', credential='fixture-aliyun',
                                          url=host, workspace='ocean archives')

    assert request.get_method() == 'POST'
    assert request.full_url == f'https://{host}/v3/openapi/workspaces/ocean%20archives/web-search/ops-web-search-001'
    assert request.get_header('Authorization') == 'Bearer fixture-aliyun'
    assert request.get_header('Content-type') == 'application/json; charset=UTF-8'
    assert json.loads(request.data) == {'query': '潮位记录'}


@pytest.mark.parametrize('url', [
    'http://tenant.opensearch.aliyuncs.com',
    'https://tenant.opensearch.aliyuncs.com.example.net',
    'https://opensearch.aliyuncs.com',
    'https://127.0.0.1',
    'https://fixture-secret@tenant.opensearch.aliyuncs.com',
    'https://tenant.opensearch.aliyuncs.com:8000',
    'https://tenant.opensearch.aliyuncs.com/search',
    'https://tenant.opensearch.aliyuncs.com?key=fixture-secret',
    'https://tenant.opensearch.aliyuncs.com#fragment',
])
def test_aliyun_rejects_non_workspace_or_unencrypted_origins_without_echoing_input(url):
    with pytest.raises(ToolError, match='official HTTPS workspace endpoint') as caught:
        cloud.aliyun_endpoint(url)
    assert 'fixture-secret' not in str(caught.value)


@pytest.mark.parametrize('workspace', ['', '..', '../other', 'folder\\other', '%2e%2e'])
def test_aliyun_workspace_is_one_path_segment(workspace):
    with pytest.raises(ToolError, match='valid workspace name'):
        cloud.aliyun_workspace(workspace)


def test_aliyun_keeps_snippet_content_and_date_from_the_nested_response():
    result = {'title': 'Tides', 'link': 'https://example.test/tides', 'snippet': 'Summary',
              'content': 'Detailed context', 'meta_info': {'publishedTime': '2026-11-24T00:00:00Z'}}
    assert cloud.parse_provider_results('aliyun', {'result': {'search_result': [result, result]}}) == [{
        'title': 'Tides', 'url': 'https://example.test/tides', 'content': 'Summary',
        'raw_content': 'Detailed context', 'publishedDate': '2026-11-24T00:00:00Z', 'provider': 'aliyun',
    }]
    assert cloud.parse_provider_results('aliyun', {'result': {'search_result': []}}) == []


def test_tencent_uses_yuanbao_service_key_without_cloud_signing_credentials():
    request = cloud.make_provider_request('tencent', '潮位记录', credential='fixture-tencent')

    assert request.get_method() == 'POST'
    assert request.full_url == 'https://api.wsa.cloud.tencent.com/SearchPro'
    assert request.get_header('Authorization') == 'Bearer fixture-tencent'
    assert request.get_header('X-tc-action') is None
    assert json.loads(request.data) == {'Query': '潮位记录'}


def test_tencent_decodes_pages_and_keeps_each_excerpt_in_provider_order():
    first = {'url': 'https://example.test/second', 'title': 'Tides', 'date': '2026-11-24 12:00:00',
             'passage': 'Static snippet', 'content': 'Dynamic snippet', 'site': 'Example', 'score': .5}
    second = {'url': 'https://example.test/first', 'passage': 'Brief fixture'}
    contents = {'Response': {'Pages': [json.dumps(first), 'malformed', json.dumps(second)]}}
    results = cloud.parse_provider_results('tencent', contents)

    assert [item['url'] for item in results] == [first['url'], second['url']]
    assert results[0] == {'url': first['url'], 'title': 'Tides', 'publishedDate': first['date'],
                          'snippet': 'Static snippet', 'content': 'Dynamic snippet', 'site': 'Example',
                          'score': .5, 'provider': 'tencent'}
    assert results[1]['content'] == 'Brief fixture'
    assert cloud.parse_provider_results('tencent', {'Response': {'Pages': []}}) == []
    with pytest.raises(ToolError, match='readable search results'):
        cloud.parse_provider_results('tencent', {'Response': {'Pages': ['malformed']}})


@pytest.mark.parametrize(('provider', 'body', 'message'), [
    ('aliyun', {'code': 'InvalidParameter', 'message': 'fixture-secret'}, 'rejected the search request'),
    ('tencent', {'Response': {'Error': {'Code': 'UnauthorizedOperation', 'Message': 'fixture-secret'}}},
     'rejected the API key'),
])
def test_cloud_provider_errors_do_not_expose_the_returned_request_details(provider, body, message):
    with pytest.raises(ToolError, match=message) as caught:
        cloud.parse_provider_results(provider, body)
    assert 'fixture-secret' not in str(caught.value)
