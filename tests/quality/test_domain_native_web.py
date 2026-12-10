"""Offline controls for in-band native search and provider evidence."""
from __future__ import annotations

from copy import deepcopy
import json
from time import monotonic

import pytest

from harnessgrad.customization.workflow import agents, native_web
from harnessgrad.customization.workflow.model_tools import TOOL_HISTORY_BYTES, ToolConversation
from harnessgrad.improvement.model import ModelReplyError
from methods.endpoint_client import EndpointError


QUERY = 'meter reading conventions'
URL = 'https://docs.example/meter'
TITLE = 'How to read a meter'
SYSTEM = 'You are writing development questions. Return a JSON object.'
PROMPT = '{"case":"Meter readings with an unknown quality flag"}'
ANSWER = json.dumps({'questions': [{'reference': 'private reference answer',
                                   'note': 'https://fabricated.example'}]})
API_KEY = 'synthetic-customization-key'
ALLOWED_DOMAINS = ['docs.example']
SNIPPET = 'Recorded field: PAR.\nReadings are calibrated in millivolts.'
SITE = 'Public Instrument Handbook'
DATE = '2026-10-13'
ICON = 'https://docs.example/favicon.ico'
SOURCE_METADATA = {
    'deepseek': {'snippet': SNIPPET, 'site_name': SITE, 'published_at': DATE, 'site_icon': ICON},
    'glm': {'content': SNIPPET, 'media': SITE, 'publish_date': DATE, 'icon': ICON, 'refer': 'ref_1'},
    'hy': {'snippet': SNIPPET, 'site': SITE, 'index': 1},
}


def client_for(base_url, model):
    return native_web.with_web_search(base_url, API_KEY, model, timeout=5, allowed_domains=ALLOWED_DOMAINS)


def complete(client, model):
    return client.complete(model=model, temperature=0.0, messages=[
        {'role': 'system', 'content': SYSTEM}, {'role': 'user', 'content': PROMPT},
    ], deadline=monotonic() + 5)


def responses_receipt(*, titled=True, singular_query=False):
    source = {'type': 'url', 'url': URL}
    if titled:
        source['title'] = TITLE
    action = {'type': 'search', 'sources': [source]}
    action.update({'query': QUERY} if singular_query else {'queries': [QUERY]})
    return {'status': 'completed', 'output': [
        {'type': 'web_search_call', 'status': 'completed', 'id': 'ws_synthetic', 'action': action},
        {'type': 'message', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': ANSWER}]},
    ], 'usage': {'input_tokens': 7, 'output_tokens': 3, 'total_tokens': 10}}


def chat_receipt(*, message_fields=None, **response_fields):
    return {'choices': [{'finish_reason': 'stop', 'message': {
        'role': 'assistant', 'content': ANSWER, **(message_fields or {}),
    }}], 'usage': {'prompt_tokens': 7, 'completion_tokens': 3, 'total_tokens': 10}, **response_fields}


ROUTES = [
    pytest.param('openai', 'https://api.openai.com/v1', 'gpt-6-luna', 'responses',
                 responses_receipt(), id='openai'),
    pytest.param('deepseek', 'https://api.deepseek.com/v1', 'deepseek-flash', 'chat/completions',
                 chat_receipt(message_fields={'server_tool_calls': [{'index': 0, 'calls': [{
                     'type': 'deepseek_web_search', 'kind': 'search', 'status': 'completed',
                     'action': {'type': 'search', 'queries': [QUERY]},
                     'sources': [{'url': URL, 'title': TITLE, **SOURCE_METADATA['deepseek']}],
                 }]}]}), id='deepseek'),
    pytest.param('qwen', 'https://workspace-test.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
                 'qwen4-max', 'responses', responses_receipt(titled=False), id='qwen'),
    pytest.param('kimi', 'https://api.moonshot.ai/v1', 'kimi-k3.1-pro', 'responses',
                 responses_receipt(singular_query=True), id='kimi'),
    pytest.param('glm', 'https://open.bigmodel.cn/api/paas/v4', 'glm-5.2', 'chat/completions',
                 chat_receipt(web_search=[{'link': URL, 'title': TITLE, **SOURCE_METADATA['glm']}]), id='glm'),
    pytest.param('hy', 'https://tokenhub.tencentmaas.com/v1', 'hy3', 'chat/completions',
                 chat_receipt(message_fields={'search_results': [{'url': URL, 'name': TITLE,
                                                                   **SOURCE_METADATA['hy']}]}),
                 id='hy'),
]


@pytest.mark.parametrize('provider,base_url,model,expected_path,receipt', ROUTES)
def test_official_request_includes_builder_messages_and_native_search(
        monkeypatch, provider, base_url, model, expected_path, receipt):
    requests = []

    def request_json(self, *, path, body, deadline):
        requests.append((path, body))
        assert monotonic() < deadline <= monotonic() + 5
        return {'id': 'synthetic-response', 'model': model, **deepcopy(receipt)}, 2

    monkeypatch.setattr(native_web.Client, 'request_json', request_json)
    client = client_for(base_url, model)
    completion = complete(client, model)
    result = client.search_result

    (path, body), = requests
    assert path.lstrip('/') == expected_path
    assert body['model'] == model
    assert SYSTEM in repr(body)
    assert PROMPT in repr(body)
    assert 'docs.example' in repr(body)
    if provider == 'hy':
        assert body['web_search_options']['enable'] is True
    else:
        configured_tool, = body['tools']
        assert configured_tool['type'] == ('deepseek_web_search' if provider == 'deepseek' else 'web_search')
        if provider == 'glm':
            assert configured_tool['web_search']['enable'] is True
            assert configured_tool['web_search']['search_result'] is True
    if provider in ('openai', 'kimi'):
        assert 'web_search_call.action.sources' in body['include']
    if provider == 'openai':
        assert body.get('tool_choice', 'auto') == 'auto'
        assert configured_tool['filters'] == {'allowed_domains': ALLOWED_DOMAINS}

    assert result['provider'] == provider
    source, = result['results']
    assert source['url'] == URL
    assert isinstance(source['title'], str)
    if provider != 'qwen':
        assert source['title'] == TITLE
    if provider in ('openai', 'deepseek', 'qwen', 'kimi'):
        assert result['queries'] == [QUERY]
    assert completion.choices[0].message.content == ANSWER
    assert 'private reference answer' not in repr(result)
    assert 'fabricated.example' not in repr(result)
    assert 'generated_answer' not in result
    if provider in SOURCE_METADATA:
        assert source['snippet'] == SNIPPET
        assert source['site_name'] == SITE
        assert any(SOURCE_METADATA[provider].items() <= row.items() for row in source['provider_metadata'])
    else:
        assert 'snippet' not in source
        assert 'site_name' not in source
    if provider in ('deepseek', 'glm'):
        assert source['published_at'] == DATE
        assert source['site_icon'] == ICON
    else:
        assert 'published_at' not in source
        assert 'site_icon' not in source
    assert completion.usage.prompt_tokens == 7
    assert completion.usage.completion_tokens == 3
    assert completion.transport_attempts == 2
    assert completion.unknown_transport_attempts == 1


@pytest.mark.parametrize('base_url,model', [
    ('https://relay.example/v1', 'gpt-6-luna'),
    ('https://api.openai.com.relay.example/v1', 'gpt-6-luna'),
    ('http://api.openai.com/v1', 'gpt-6-luna'),
    ('https://api.openai.com:8443/v1', 'gpt-6-luna'),
    ('https://tokenhub.tencentmaas.com/v1', 'deepseek-flash'),
    ('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'kimi-k3'),
])
def test_unofficial_or_mismatched_route_has_no_native_search_adapter(monkeypatch, base_url, model):
    def unexpectedly_requested(*args, **kwargs):
        pytest.fail('native search sent a request to an invalid provider route')

    monkeypatch.setattr(native_web.Client, 'request_json', unexpectedly_requested)
    assert client_for(base_url, model) is None


@pytest.mark.parametrize('provider,base_url,model,expected_path,receipt', ROUTES)
def test_builder_can_reply_with_native_search_available(
        monkeypatch, provider, base_url, model, expected_path, receipt):
    if expected_path == 'responses':
        receipt = {'status': 'completed', 'output': [receipt['output'][-1]], 'usage': receipt['usage']}
    else:
        receipt = chat_receipt()

    def request_json(self, *, path, body, deadline):
        return {'id': 'synthetic-response', 'model': model, **receipt}, 1

    monkeypatch.setattr(native_web.Client, 'request_json', request_json)
    client = client_for(base_url, model)
    completion = complete(client, model)
    assert completion.choices[0].message.content == ANSWER
    assert completion.transport_attempts == 1
    assert client.search_result is None


@pytest.mark.parametrize('status,action', [('failed', 'search'), ('completed', 'open_page')])
def test_unsuccessful_search_actions_do_not_prevent_a_valid_builder_reply(monkeypatch, status, action):
    receipt = responses_receipt()
    receipt['output'][0].update(status=status, action={**receipt['output'][0]['action'], 'type': action})

    def request_json(self, *, path, body, deadline):
        return {'model': body['model'], **receipt}, 1

    monkeypatch.setattr(native_web.Client, 'request_json', request_json)
    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    assert complete(client, 'gpt-6-luna').choices[0].message.content == ANSWER
    assert client.search_result is None


def test_failed_role_response_reports_safe_transport_diagnostics(monkeypatch):
    payload = {'status': 'failed', 'error': {'message': f'provider details: {API_KEY}'}}
    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (payload, 2))
    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    with pytest.raises(EndpointError) as raised:
        complete(client, 'gpt-6-luna')
    assert raised.value.response_received is True
    assert raised.value.attempts == 2
    assert API_KEY not in str(raised.value)
    assert 'provider details' not in str(raised.value)
    assert client.search_result is None


def test_completed_search_can_report_zero_sources_and_reset_on_next_reply(monkeypatch):
    receipt = responses_receipt()
    receipt['output'][0]['action']['sources'] = []

    def request_json(self, *, path, body, deadline):
        return {'model': body['model'], **receipt}, 1

    monkeypatch.setattr(native_web.Client, 'request_json', request_json)
    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    complete(client, 'gpt-6-luna')
    assert client.search_result['queries'] == [QUERY]
    assert client.search_result['results'] == []

    receipt['output'].pop(0)
    complete(client, 'gpt-6-luna')
    assert client.search_result is None


def test_responses_prefer_the_marked_final_message_after_search(monkeypatch):
    receipt = responses_receipt()
    search, final = receipt['output']
    final['phase'] = 'final_answer'
    old_final = deepcopy(final)
    old_final['content'][0]['text'] = '{"earlier":true}'
    unmarked = deepcopy(final)
    del unmarked['phase']
    unmarked['content'][0]['text'] = '{"later":true}'
    receipt['output'] = [old_final, search, final, unmarked]
    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (receipt, 1))

    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    assert complete(client, 'gpt-6-luna').choices[0].message.content == ANSWER


def test_responses_skip_earlier_commentary_and_incomplete_messages(monkeypatch):
    receipt = responses_receipt()
    search, earlier = receipt['output']
    commentary = {**earlier, 'phase': 'commentary', 'status': 'completed'}
    partial = {**earlier, 'status': 'in_progress'}
    receipt['output'] = [earlier, search, commentary, partial]
    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (receipt, 1))

    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    assert complete(client, 'gpt-6-luna').choices[0].message.content == ''
    assert client.search_result['queries'] == [QUERY]
    assert [source['url'] for source in client.search_result['results']] == [URL]


def test_native_search_preserves_long_titles_and_all_candidates(monkeypatch):
    receipt = responses_receipt()
    title = 'Public report with a long title ' + 'extended ' * 50
    returned = [{'url': f'{URL}/{index}', 'title': title.strip()} for index in range(45)]
    receipt['output'][0]['action']['sources'] = returned
    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (receipt, 1))

    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    complete(client, 'gpt-6-luna')
    assert [{key: row[key] for key in ('url', 'title')} for row in client.search_result['results']] == returned


@pytest.mark.parametrize('provider', ['qwen', 'glm'])
def test_native_search_and_local_functions_share_a_request_and_continue(monkeypatch, provider):
    names = ('open_url', 'download_file', 'run_shell')
    specs = [{'name': name, 'parameters': {'type': 'object'}} for name in names]
    requested = [{'name': name, 'arguments': json.dumps({'url': URL})} for name in names[:2]]
    call_ids = ('call_open', 'call_download')
    reasoning = 'reasoning fixture for continuation only'
    if provider == 'qwen':
        model, base_url = 'qwen4-35b-a3b', 'https://dashscope.aliyuncs.com/compatible-mode/v1'
        final = responses_receipt()
        search = final['output'][0]
        thought = {'type': 'reasoning', 'id': 'reasoning_fixture', 'summary': []}
        original = [{'type': 'function_call', 'call_id': call_id, **function}
                    for call_id, function in zip(call_ids, requested)]
        receipt = {**final, 'output': [thought, search, *original]}
    else:
        model, base_url = 'glm-5.3-flash', 'https://open.bigmodel.cn/api/paas/v4'
        final = chat_receipt()
        original = [{'type': 'function', 'id': call_id, 'function': function}
                    for call_id, function in zip(call_ids, requested)]
        receipt = chat_receipt(message_fields={'content': None, 'tool_calls': original,
                                               'reasoning_content': reasoning},
                               web_search=[{'link': URL, 'title': TITLE}])
    responses = iter((receipt, final))
    requests = []

    def request(self, *, path, body, deadline):
        requests.append((path, body))
        return next(responses), 1

    monkeypatch.setattr(native_web.Client, 'request_json', request)
    conversation = ToolConversation(specs)
    client = native_web.with_web_search(base_url, API_KEY, model, timeout=5,
                                        allowed_domains=ALLOWED_DOMAINS, conversation=conversation)
    first = complete(client, model)
    assert [(call.id, call.name) for call in first.function_calls] == list(zip(call_ids, names))
    assert client.search_result['results'][0]['url'] == URL
    assert reasoning not in repr(first) and reasoning not in repr(client.search_result)
    results = {'call_open': {'result': {'source_id': 'web-fixture'}},
               'call_download': {'result': {'filename': 'meter.pdf'}}}
    conversation.add_results(results)
    assert complete(client, model).choices[0].message.content == ANSWER
    (path, initial), (next_path, continued) = requests
    assert path == next_path and initial['tools'][0]['type'] == 'web_search'
    if provider == 'qwen':
        assert path == 'responses' and continued['store'] is False
        assert initial['tools'][1:] == [{'type': 'function', **spec} for spec in specs]
        assert continued['input'][-6:-4] == [thought, search]
        assert continued['input'][-4::2] == original
        for item, call_id in zip(continued['input'][-3::2], call_ids):
            assert item['type'] == 'function_call_output' and item['call_id'] == call_id
            assert json.loads(item['output']) == results[call_id]
    else:
        assert path == 'chat/completions'
        assert initial['tools'][1:] == [{'type': 'function', 'function': spec} for spec in specs]
        assistant, *outputs = continued['messages'][-3:]
        assert assistant == {'role': 'assistant', 'content': None, 'reasoning_content': reasoning,
                             'tool_calls': original}
        for item, call_id in zip(outputs, call_ids):
            assert item['role'] == 'tool' and item['tool_call_id'] == call_id
            assert json.loads(item['content']) == results[call_id]


@pytest.mark.parametrize(('finish_reason', 'incomplete_reason'), [
    ('length', 'max_output_tokens'), ('content_filter', 'content_filter'),
])
def test_chat_incomplete_tool_turn_does_not_execute_a_valid_call(monkeypatch, finish_reason, incomplete_reason):
    class RejectIncompleteTools:
        web_policy = {'allowed_domains': ALLOWED_DOMAINS}
        definitions = ({'name': 'run_shell', 'parameters': {'type': 'object'}},)

        def call(self, *args, **kwargs):
            pytest.fail('an incomplete provider reply must not trigger a local tool')

    receipt = chat_receipt(message_fields={'content': None, 'tool_calls': [{
        'type': 'function', 'id': 'call_shell',
        'function': {'name': 'run_shell', 'arguments': '{"command":"pwd"}'},
    }]})
    receipt['choices'][0]['finish_reason'] = finish_reason
    requests = []

    def request(self, *, path, body, deadline):
        requests.append((path, body))
        return receipt, 1

    monkeypatch.setattr(native_web.Client, 'request_json', request)
    with pytest.raises(ModelReplyError) as rejected:
        agents.invoke('build', {}, timeout=5, tools=RejectIncompleteTools(), env={
            'HG_CUSTOMIZATION_BASE_URL': 'https://open.bigmodel.cn/api/paas/v4',
            'HG_CUSTOMIZATION_API_KEY': API_KEY,
            'HG_CUSTOMIZATION_MODEL': 'glm-5.3-flash',
        })

    (path, body), = requests
    assert path == 'chat/completions'
    assert body['tools'][1]['function']['name'] == 'run_shell'
    assert rejected.value.diagnostics['failure'] == 'incomplete_response'
    assert rejected.value.diagnostics['finish_reason'] == finish_reason
    assert rejected.value.diagnostics['incomplete_reason'] == incomplete_reason
    assert rejected.value.usage['logical_calls'] == 1


def test_parallel_results_share_the_continuation_budget_without_losing_call_ids():
    conversation = ToolConversation([{'name': 'open_url', 'parameters': {'type': 'object'}}])
    original = [{'type': 'function_call', 'name': 'open_url', 'call_id': call_id,
                 'arguments': json.dumps({'url': URL})} for call_id in ('call_first', 'call_second')]
    calls = conversation.capture('responses', {'output': original})
    results = {call.id: {'result': {'text': '海' * (TOOL_HISTORY_BYTES // 4)}} for call in calls}
    assert all(len(json.dumps(result, ensure_ascii=False).encode()) < TOOL_HISTORY_BYTES
               for result in results.values())
    assert len(json.dumps(results, ensure_ascii=False).encode()) > TOOL_HISTORY_BYTES

    conversation.add_results(results)
    body = {'input': []}
    conversation.prepare('responses', body)

    history = body['input']
    assert len(json.dumps(history, ensure_ascii=False).encode()) <= TOOL_HISTORY_BYTES
    assert history[::2] == original
    assert [item['type'] for item in history[1::2]] == ['function_call_output'] * len(calls)
    assert [item['call_id'] for item in history[1::2]] == [call.id for call in calls]
    first, second = [json.loads(item['output']) for item in history[1::2]]
    assert first == results[calls[0].id]
    assert 'error' in second


def test_duplicate_citations_preserve_distinct_positions_and_result_metadata(monkeypatch):
    receipt = responses_receipt()
    citations = [
        {'type': 'url_citation', 'url': URL, 'title': TITLE, 'start_index': 0, 'end_index': 7},
        {'type': 'url_citation', 'url': URL, 'title': TITLE, 'start_index': 11, 'end_index': 19},
    ]
    part = receipt['output'][1]['content'][0]
    part['annotations'] = [*citations, citations[0]]
    other_snippet = 'The sensor description also lists accuracy tolerances.'
    sources = receipt['output'][0]['action']['sources']
    sources[0].update(snippet=SNIPPET, rank=1)
    sources.append({'url': URL, 'title': TITLE, 'snippet': other_snippet, 'rank': 2})

    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (receipt, 1))
    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    complete(client, 'gpt-6-luna')

    source, = client.search_result['results']
    assert source['snippet'] == SNIPPET
    assert [(row['rank'], row['snippet']) for row in source['provider_metadata']] == [
        (1, SNIPPET), (2, other_snippet)]
    assert [(row['start_index'], row['end_index']) for row in source['citations']] == [(0, 7), (11, 19)]


def test_citations_can_be_located_in_each_builder_reply_part(monkeypatch):
    receipt = responses_receipt()
    first, second = '温盐剖面。', 'Station A reports the missing values.'
    receipt['output'][1]['content'] = [
        {'type': 'output_text', 'text': first, 'annotations': [
            {'type': 'url_citation', 'url': URL, 'title': TITLE, 'start_index': 0, 'end_index': 2},
        ]},
        {'type': 'text', 'text': second, 'annotations': [
            {'type': 'url_citation', 'url': URL, 'title': TITLE, 'start_index': 0, 'end_index': 9},
        ]},
    ]
    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (receipt, 1))
    client = client_for('https://api.openai.com/v1', 'gpt-6-luna')
    completion = complete(client, 'gpt-6-luna')

    content = completion.choices[0].message.content
    citations = client.search_result['results'][0]['citations']
    assert [content[row['answer_offset'] + row['start_index']:
                    row['answer_offset'] + row['end_index']] for row in citations] == ['温盐', 'Station A']


def test_native_search_excludes_credentials_and_non_display_data_from_preserved_response(monkeypatch):
    receipt = chat_receipt(message_fields={
        'content': ANSWER,
        'reasoning_content': 'private-provider-reasoning',
        'server_tool_calls': [{
            'reasoning_content': 'private-step-reasoning',
            'calls': [{
                'type': 'deepseek_web_search', 'status': 'completed',
                'action': {'type': 'search', 'queries': [QUERY]},
                'signature': 'opaque-tool-signature',
                'sources': [{'url': URL, 'title': TITLE, 'snippet': SNIPPET,
                             'signature': 'opaque-source-signature',
                             'encrypted_content': 'opaque-encrypted-source',
                             'site_name': f'Bad metadata: {API_KEY}'}],
            }],
        }],
    })
    monkeypatch.setattr(native_web.Client, 'request_json', lambda *args, **kwargs: (receipt, 1))
    client = client_for('https://api.deepseek.com/v1', 'deepseek-flash')
    complete(client, 'deepseek-flash')

    source, = client.search_result['results']
    assert source['url'] == URL
    assert source['snippet'] == SNIPPET
    exposed = repr(client.search_result)
    for value in (API_KEY, 'private-provider-reasoning', 'private-step-reasoning',
                  'opaque-tool-signature', 'opaque-source-signature', 'opaque-encrypted-source'):
        assert value not in exposed
