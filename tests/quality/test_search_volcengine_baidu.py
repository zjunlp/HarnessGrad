import json

import pytest

from harnessgrad.customization.workflow.contracts import ToolError
from harnessgrad.customization.workflow.research.volcengine_baidu import (
    make_provider_request,
    parse_provider_results,
)


@pytest.mark.parametrize(('provider', 'path', 'extra'), [
    ('doubao-custom', 'web_search', {'Filter': {'NeedUrl': True}}),
    ('doubao-global', 'global_search', {}),
])
def test_doubao_uses_the_selected_standalone_endpoint(provider, path, extra):
    request = make_provider_request(provider, '潮位', credential='search-key')

    assert request.get_method() == 'POST'
    assert request.full_url == f'https://open.feedcoopapi.com/search_api/{path}'
    assert request.get_header('Authorization') == 'Bearer search-key'
    assert json.loads(request.data) == {'Query': '潮位', 'SearchType': 'web', **extra}


@pytest.mark.parametrize(('engine', 'edition'), [
    (None, 'standard'), ('standard', 'standard'), ('turbo', 'turbo'), ('pro', 'pro'),
])
def test_baidu_uses_qianfan_key_and_selected_search_edition(engine, edition):
    request = make_provider_request('baidu', '潮位', credential='search-key', engine=engine)

    assert request.get_method() == 'POST'
    assert request.full_url == 'https://qianfan.baidubce.com/v2/ai_search/web_search'
    assert request.get_header('Authorization') == 'Bearer search-key'
    assert json.loads(request.data) == {
        'messages': [{'role': 'user', 'content': '潮位'}],
        'search_source': 'baidu_search_v2',
        'edition': edition,
    }


def test_doubao_custom_preserves_summary_snippet_and_metadata():
    results = parse_provider_results('doubao-custom', {
        'ResponseMetadata': {'RequestId': 'request'},
        'Result': {'ResultCount': 4, 'WebResults': [
            {'Url': 'https://example.org/tides', 'Title': 'Tides', 'SiteName': 'Observatory',
             'Summary': 'Detailed excerpt', 'Snippet': 'Short excerpt', 'Content': 'Full content',
             'PublishTime': '2026-04-02T12:00:00+08:00', 'SortId': 1, 'RankScore': 0.9,
             'AuthInfoLevel': 1, 'AuthInfoDes': '非常权威'},
            {'Url': 'https://example.org/tides', 'Title': 'Duplicate'},
            {'Title': 'Card without a URL'},
            {'Url': 'https://example.org/salinities', 'Title': 'Salinities', 'Snippet': 'Short excerpt'},
        ]},
    })

    assert results == [
        {'url': 'https://example.org/tides', 'title': 'Tides', 'content': 'Detailed excerpt',
         'snippet': 'Short excerpt', 'raw_content': 'Full content',
         'publishedDate': '2026-04-02T12:00:00+08:00', 'site': 'Observatory',
         'rank': 1, 'score': 0.9, 'authority': '非常权威', 'authority_level': 1,
         'provider': 'doubao-custom'},
        {'url': 'https://example.org/salinities', 'title': 'Salinities', 'content': 'Short excerpt',
         'snippet': 'Short excerpt', 'provider': 'doubao-custom'},
    ]


def test_doubao_global_combines_text_snippets_and_keeps_document_and_host_metadata():
    snippets = [
        {'Type': 'text', 'Text': 'First excerpt'},
        {'Type': 'image', 'Image': {'ImageUrl': 'https://example.org/tides.png'}},
        {'Type': 'text', 'Text': 'Second excerpt'},
    ]
    results = parse_provider_results('doubao-global', {
        'ResponseMetadata': {'RequestId': 'request'},
        'Result': {'TotalDocCount': 125, 'ErrorCode': 0, 'ErrorMsg': '', 'Documents': [
            {'Url': 'https://example.org/tides.pdf', 'Title': 'Tides', 'Rank': 0, 'Snippet': snippets,
             'DocumentInfo': {'PublishTime': '2026-04-02', 'Filetype': 'pdf'},
             'HostInfo': {'Hostname': 'example.org', 'IconUrl': 'https://example.org/icon.png',
                          'AuthorityLevel': 'very_high'}},
        ]},
    })
    assert results == [
        {'url': 'https://example.org/tides.pdf', 'title': 'Tides', 'content': 'First excerpt\nSecond excerpt',
         'snippets': snippets, 'rank': 0, 'publishedDate': '2026-04-02', 'filetype': 'pdf',
         'site': 'example.org', 'favicon': 'https://example.org/icon.png', 'authority_level': 'very_high',
         'provider': 'doubao-global'},
    ]


def test_baidu_preserves_excerpt_and_source_metadata_for_web_hits():
    results = parse_provider_results('baidu', {'request_id': 'request', 'references': [
        {'url': 'https://example.org/tides', 'title': 'Tides', 'web_anchor': 'Tides page',
         'snippet': 'Excerpt', 'content': 'Full content', 'date': '2026-04-02', 'type': 'web',
         'website': 'Observatory', 'icon': 'https://example.org/icon.png',
         'rerank_score': 0.9, 'authority_score': 0.8},
        {'url': 'https://example.org/tides.pdf', 'title': 'Tides PDF', 'content': 'Content only'},
        {'url': 'https://example.org/tides.png', 'title': 'Tides image', 'type': 'image'},
    ]}, engine='turbo')

    assert results == [
        {'url': 'https://example.org/tides', 'title': 'Tides', 'web_anchor': 'Tides page',
         'content': 'Excerpt', 'raw_content': 'Full content', 'publishedDate': '2026-04-02',
         'type': 'web', 'site': 'Observatory', 'favicon': 'https://example.org/icon.png',
         'rerank_score': 0.9, 'authority_score': 0.8, 'provider': 'baidu', 'engine': 'turbo'},
        {'url': 'https://example.org/tides.pdf', 'title': 'Tides PDF', 'content': 'Content only',
         'provider': 'baidu', 'engine': 'turbo'},
    ]


@pytest.mark.parametrize(('provider', 'body'), [
    ('doubao-custom', {'Result': {'ResultCount': 0, 'WebResults': None}}),
    ('doubao-global', {'Result': {'TotalDocCount': 0, 'ErrorCode': 0, 'ErrorMsg': ''}}),
    ('baidu', {'request_id': 'request', 'references': []}),
    ('baidu', {'request_id': 'request'}),
])
def test_no_hits_are_not_provider_errors(provider, body):
    assert parse_provider_results(provider, body) == []


@pytest.mark.parametrize(('provider', 'body'), [
    ('doubao-custom', {'ResponseMetadata': {'Error': {'Message': 'DO NOT LOG'}}, 'Result': None}),
    ('doubao-global', {'Result': {'ErrorCode': 10400, 'ErrorMsg': 'DO NOT LOG', 'Documents': []}}),
    ('baidu', {'request_id': 'request', 'code': 'InvalidArgument', 'message': 'DO NOT LOG'}),
])
def test_provider_error_text_does_not_leak(provider, body):
    with pytest.raises(ToolError, match='returned a search error') as error:
        parse_provider_results(provider, body)
    assert 'DO NOT LOG' not in str(error.value)


@pytest.mark.parametrize(('provider', 'body'), [
    ('doubao-custom', {'Result': {'ResultCount': 1}}),
    ('doubao-global', {'Result': {'TotalDocCount': 3, 'Documents': {}}}),
    ('baidu', {'request_id': 'request', 'references': {}}),
])
def test_malformed_success_is_not_reported_as_no_hits(provider, body):
    with pytest.raises(ToolError, match='did not return a search results list'):
        parse_provider_results(provider, body)


def test_request_rejects_bad_key_and_unknown_edition_without_echoing_them():
    with pytest.raises(ToolError, match='invalid characters'):
        make_provider_request('doubao-global', 'tide', credential='key\nleak')
    with pytest.raises(ToolError, match='requires an API key'):
        make_provider_request('doubao-custom', 'tide', credential='')
    with pytest.raises(ToolError, match='supported 百度搜索 edition'):
        make_provider_request('baidu', 'tide', credential='search-key', engine='unknown')
