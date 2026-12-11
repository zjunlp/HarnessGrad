import json

import pytest

from harnessgrad.customization.workflow.research.native_events import NativeEvidence, search_outcome


URL = 'https://example.org/tides'
OTHER = 'https://example.net/salinity'


@pytest.mark.parametrize('provider', ['openai', 'kimi', 'qwen', 'glm', 'hy', 'deepseek'])
def test_responses_reports_actions_and_sources_without_reading_assistant_text(provider):
    evidence = NativeEvidence(provider)
    evidence.feed({
        'output': [
            {'type': 'web_search_call', 'id': 'search-private', 'status': 'completed',
             'action': {'type': 'search', 'queries': ['tide tables', 'tidal current'], 'query': 'tide tables',
                        'sources': [{'type': 'url', 'url': URL, 'title': 'Tide tables', 'snippet': 'Tidal data'}]}},
            {'type': 'message', 'role': 'assistant', 'content': [
                {'type': 'output_text', 'text': 'ignored https://example.com/unstructured',
                 'annotations': [{'type': 'url_citation', 'url': URL, 'title': 'Tide tables',
                                  'start_index': 0, 'end_index': 7},
                                 {'type': 'url_citation', 'url': OTHER, 'title': 'Salinity'}]}]},
        ],
    })
    assert evidence.result() == {
        'observed': True,
        'sources': [
            {'url': URL, 'title': 'Tide tables', 'snippet': 'Tidal data', 'content': 'Tidal data',
             'citations': [{'start_index': 0, 'end_index': 7}]},
            {'url': OTHER, 'title': 'Salinity'},
        ],
        'actions': [
            {'type': 'search', 'status': 'completed', 'queries': ['tide tables', 'tidal current'],
             'source_urls': [URL]},
        ],
    }


def test_responses_keeps_searches_and_citations_from_partial_streams():
    evidence = NativeEvidence('openai')
    first = {'id': 'search-1', 'type': 'web_search_call', 'action': {'type': 'search', 'query': 'tide'}}
    second = {'id': 'search-2', 'type': 'web_search_call', 'action': {'type': 'search', 'query': 'tide'}}
    evidence.feed({'type': 'response.output_item.added', 'output_index': 0, 'item': first})
    evidence.feed({'type': 'response.output_item.added', 'output_index': 1, 'item': second})
    evidence.feed({'type': 'response.web_search_call.searching', 'item_id': 'search-1', 'output_index': 0})
    assert evidence.result()['actions'][0]['status'] == 'searching'
    evidence.feed({'type': 'response.web_search_call.completed', 'item_id': 'search-1', 'output_index': 0})
    evidence.feed({'type': 'response.output_item.done', 'output_index': 0, 'item': {
        **first, 'status': 'completed',
        'action': {'type': 'search', 'query': 'tide', 'sources': [{'url': URL, 'title': 'Tides'}]},
    }})
    evidence.feed({'type': 'response.web_search_call.searching', 'item_id': 'search-1', 'output_index': 0})
    evidence.feed({'type': 'response.web_search_call.in_progress', 'item_id': 'search-2', 'output_index': 1})
    evidence.feed({'type': 'response.output_text.annotation.added', 'output_index': 2, 'annotation': {
        'type': 'url_citation', 'url': URL, 'title': 'Tides', 'start_index': 3, 'end_index': 6,
    }})
    assert evidence.result() == {
        'observed': True,
        'actions': [
            {'type': 'search', 'queries': ['tide'], 'status': 'completed', 'source_urls': [URL]},
            {'type': 'search', 'queries': ['tide'], 'status': 'in_progress'},
        ],
        'sources': [{'url': URL, 'title': 'Tides', 'citations': [{'start_index': 3, 'end_index': 6}]}],
    }
    # Terminal response repeats the output and can omit the streamed call ID.
    evidence.feed({'type': 'response.incomplete', 'response': {'output': [
        {key: value for key, value in first.items() if key != 'id'},
        {**second, 'status': 'incomplete'},
    ]}})
    assert len(evidence.result()['actions']) == 2
    assert evidence.result()['actions'][0]['status'] == 'completed'
    assert evidence.result()['actions'][1]['status'] == 'incomplete'
    assert len(evidence.result()['sources']) == 1


def test_deepseek_chat_uses_documented_progress_events_and_final_call_steps():
    evidence = NativeEvidence('deepseek')
    first = {'index': 0, 'id': 'call-1', 'type': 'deepseek_web_search', 'kind': 'deep_search',
             'action': {'type': 'search', 'queries': ['bathymetry']}}
    second = {'index': 1, 'id': 'call-2', 'type': 'deepseek_web_search', 'kind': 'deep_search',
              'action': {'type': 'open_page', 'url': OTHER}}
    hit = {'url': URL, 'title': 'Tides', 'snippet': 'A tide table', 'site_name': 'NOAA',
           'published_at': '2026-12-01', 'site_icon': 'https://example.org/logo'}
    completed = {**first, 'status': 'completed', 'sources': [hit]}
    failed = {**second, 'status': 'failed', 'error': {'code': 'url_not_accessible', 'message': 'Private error dump'}}
    for phase, call in [('call_started', first), ('call_started', second), ('call_completed', completed),
                        ('call_completed', failed)]:
        evidence.feed({'choices': [{'index': 0, 'delta': {'reasoning_content': 'Do not publish'},
                                    'server_tool_event': {'type': phase, 'step': 0, 'call': call}}]})
    assert len(evidence.result()['actions']) == 2
    evidence.feed({'choices': [{'index': 0, 'finish_reason': 'stop', 'delta': {
        'annotations': [{'type': 'url_citation', 'url_citation': {'url': URL, 'title': 'Tides', 'start_index': 1,
                                                                'end_index': 2}}],
        'server_tool_calls': [{'index': 0, 'reasoning_content': 'Private reasoning', 'calls': [
            {**completed, 'signature': 'Private continuation signature'}, failed,
        ]}],
    }}], 'usage': {'server_tool_use': {'tool_search': 1, 'tool_fetch': 1}}})
    assert evidence.result() == {
        'observed': True,
        'actions': [
            {'type': 'search', 'kind': 'deep_search', 'status': 'completed', 'queries': ['bathymetry'],
             'source_urls': [URL]},
            {'type': 'open_page', 'kind': 'deep_search', 'status': 'failed', 'url': OTHER,
             'error_code': 'url_not_accessible'},
        ],
        'sources': [{**hit, 'content': 'A tide table', 'citations': [{'start_index': 1, 'end_index': 2}]}],
        'usage': {'search_requests': 1, 'fetch_requests': 1},
    }


def test_deepseek_responses_separates_page_display_from_continuation():
    evidence = NativeEvidence('deepseek')
    evidence.feed({'type': 'response.output_item.done', 'output_index': 1, 'item': {
        'type': 'web_search_call', 'kind': 'read_link', 'status': 'completed',
        'action': {'type': 'open_page', 'url': OTHER},
        'page': {'url': OTHER, 'title': 'Salinity', 'published_at': '2026-12-01'},
        'signature': 'opaque-signature', 'encrypted_content': 'opaque-reasoning',
    }})
    assert evidence.result() == {
        'observed': True, 'sources': [{'url': OTHER, 'title': 'Salinity', 'published_at': '2026-12-01'}],
        'actions': [{'type': 'open_page', 'kind': 'read_link', 'url': OTHER, 'status': 'completed',
                     'source_urls': [OTHER]}],
    }


@pytest.mark.parametrize(('provider', 'payload', 'source', 'usage'), [
    ('glm', {'web_search': [{'link': URL, 'title': 'Tides', 'content': 'High tide', 'media': 'NOAA',
                            'publish_date': '2026-12-01', 'refer': '[ref_1]'}]},
     {'url': URL, 'title': 'Tides', 'content': 'High tide', 'site_name': 'NOAA', 'published_at': '2026-12-01',
      'refer': '[ref_1]'}, {}),
    ('hy', {'choices': [{'message': {'search_results': [
        {'index': 1, 'url': URL, 'name': 'Tides', 'snippet': 'High tide', 'site': 'NOAA'},
    ]}}], 'usage': {'tool_usage': {'web_search_call': 2}}},
     {'url': URL, 'title': 'Tides', 'snippet': 'High tide', 'content': 'High tide', 'site_name': 'NOAA',
      'index': 1}, {'search_requests': 2}),
    ('mimo', {'choices': [{'delta': {'annotations': [
        {'type': 'url_citation', 'url': URL, 'title': 'Tides', 'summary': 'High tide', 'site_name': 'NOAA',
         'publish_time': '2026-12-01', 'logo_url': 'https://example.org/logo'},
    ]}}], 'usage': {'web_search_usage': {'tool_usage': 3, 'page_usage': 2}}},
     {'url': URL, 'title': 'Tides', 'snippet': 'High tide', 'content': 'High tide', 'site_name': 'NOAA',
      'published_at': '2026-12-01', 'site_icon': 'https://example.org/logo'},
     {'search_requests': 3, 'page_requests': 2}),
])
def test_chat_uses_provider_metadata_and_keeps_its_excerpts(provider, payload, source, usage):
    evidence = NativeEvidence(provider)
    evidence.feed(payload)
    assert evidence.result() == {'observed': True, 'sources': [source], 'actions': [],
                                 **({'usage': usage} if usage else {})}


def test_reports_usage_without_fabricating_a_source_or_action():
    evidence = NativeEvidence('qwen')
    evidence.feed({'type': 'response.completed', 'response': {
        'tool_usage': {'web_search': {'num_requests': 2}},
        'usage': {'x_tools': {'web_search': {'count': 2}}},
    }})
    assert evidence.result() == {'observed': True, 'sources': [], 'actions': [],
                                 'usage': {'search_requests': 2, 'search_intents': 2}}

    evidence = NativeEvidence('openai')
    evidence.feed({'type': 'response.web_search_call.completed', 'item_id': 'ws_0', 'output_index': 0})
    assert evidence.result() == {'observed': True, 'sources': [],
                                 'actions': [{'type': 'search', 'status': 'completed'}]}


def test_qwen_search_intent_does_not_confirm_retrieval():
    evidence = NativeEvidence('qwen')
    evidence.feed({'usage': {'x_tools': {'search': {'count': 1}}}})
    assert evidence.result() == {'observed': False, 'sources': [], 'actions': [],
                                 'usage': {'search_intents': 1}}


def test_search_announced_without_completion_is_not_a_success():
    evidence = NativeEvidence('openai')
    item = {'type': 'web_search_call', 'id': 'ws_0'}
    evidence.feed({'type': 'response.output_item.added', 'output_index': 0, 'item': item})
    assert search_outcome(evidence.result()) == 'incomplete'
    evidence.feed({'type': 'response.output_item.done', 'output_index': 0, 'item': item})
    assert search_outcome(evidence.result()) == 'completed'


def test_glm_responses_retains_additional_links_and_search_result_display_fields():
    evidence = NativeEvidence('glm')
    evidence.feed({'output': [{'type': 'web_search_call', 'status': 'completed', 'action': {
        'type': 'search', 'queries': ['tides'], 'source': [URL, 'provider-data', OTHER],
    }, 'result': [
        {'link': URL, 'title': 'Tides', 'content': 'Tidal chart', 'authorization': 'opaque'},
    ]}]})
    assert evidence.result() == {
        'observed': True, 'sources': [{'url': URL, 'title': 'Tides', 'content': 'Tidal chart'}, {'url': OTHER}],
        'actions': [{'type': 'search', 'queries': ['tides'], 'status': 'completed', 'source_urls': [URL, OTHER]}],
    }


@pytest.mark.parametrize('provider', ['ling', 'openai', 'mimo', 'glm'])
def test_no_observed_search_from_prose_requests_reasoning_or_local_tool_calls(provider):
    evidence = NativeEvidence(provider)
    evidence.feed({
        'tools': [{'type': 'web_search'}],
        'enable_search': True,
        'choices': [{'delta': {'content': f'I searched and found {URL}', 'tool_calls': [
            {'type': 'function', 'function': {'name': 'search_web', 'arguments': '{"query": "a"}'}},
        ]}}],
        'output': [
            {'type': 'function_call', 'name': 'search_web', 'arguments': '{}'},
            {'type': 'tool_search_call', 'status': 'completed'},
            {'type': 'reasoning', 'content': [{'type': 'reasoning_text', 'text': URL}]},
        ],
    })
    assert evidence.result() == {'observed': False, 'sources': [], 'actions': []}


def test_projects_safe_source_links_and_does_not_preserve_opaque_payload():
    evidence = NativeEvidence('deepseek', credential='secret-123')
    safe_url = 'https://example.org/tides?station=493#daily'
    evidence.feed({'output': [{'type': 'web_search_call', 'id': 'private-call-id',
                              'status': 'completed', 'action': {
        'type': 'search', 'query': 'test includes secret-123', 'sources': [
            {'url': 'https://EXAMPLE.org:443/tides?station=493&access_token=value#daily',
             'title': 'https://EXAMPLE.org:443/tides?station=493&access_token=value#daily',
             'snippet': 'drop secret-123 here', 'signature': 'opaque signature', 'unknown': 'raw unknown metadata',
             'encrypted_content': 'encrypted', 'site_icon': 'javascript:alert(1)'},
            {'url': safe_url, 'title': 'Tide reference'},
            *({'url': url} for url in ['file:///a', 'http://127.0.0.1/', 'https://a.internal/',
                                       'https://1.2.3.999/', 'https://＠example.org/x', 'http://user:pass@example.org/',
                                       'https://%65xample.org/', 'https://example.org/secret%2D123',
                                       'https://example.org:bad-port/', 'https://example.org/\x00']),
        ],
    }}]})
    assert evidence.result()['sources'] == [{'url': safe_url, 'title': 'Tide reference'}]
    assert evidence.result()['actions'] == [{'type': 'search', 'status': 'completed', 'source_urls': [safe_url]}]
    serialized = json.dumps(evidence.result())
    for private in ('private-call-id', 'opaque signature', 'raw unknown metadata', 'secret-123', 'access_token'):
        assert private not in serialized


def test_unexpected_shapes_are_ignored_and_result_is_a_snapshot():
    evidence = NativeEvidence('deepseek')
    for value in (None, [], 'plain text', {'type': ['response.completed']}, {'choices': 'invalid'}, {
        'output': [[], {'type': 'message', 'role': 'assistant', 'content': {'annotations': 'invalid'}}],
        'usage': {'server_tool_use': {'tool_search': True, 'tool_fetch': -1, 'tool_image_search': []}},
    }):
        evidence.feed(value)
    assert not evidence.result()['observed']
    evidence.feed({'type': 'response.web_search_call.completed', 'item_id': 'ws_0', 'output_index': 0})
    result = evidence.result()
    result['actions'].clear()
    assert len(evidence.result()['actions']) == 1
