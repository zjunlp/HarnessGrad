"""Console's explicit native search test uses synthetic provider replies."""
from email.message import Message
from io import BytesIO
import json
from urllib.error import HTTPError

import pytest

from console.customization.model_probe import native_search_status, probe_native_search, probe_role
from methods import endpoint_client


OPENAI_URL = 'https://api.openai.com/v1'
GLM_URL = 'https://open.bigmodel.cn/api/paas/v4'
KEY = 'fixture-secret-key'


def _env(base_url=OPENAI_URL, model='gpt-5', wire_api='openai-responses', key=KEY):
    return {'HG_CUSTOMIZATION_BASE_URL': base_url, 'HG_CUSTOMIZATION_MODEL': model,
            'HG_CUSTOMIZATION_API_KEY': key, 'HG_CUSTOMIZATION_PI_WIRE_API': wire_api}


def _sse(*events):
    return b''.join(b'data: ' + json.dumps(event).encode() + b'\r\n\r\n' for event in events)


def _response_done():
    return {'type': 'response.completed', 'response': {'status': 'completed', 'output': [
        {'type': 'message', 'content': [{'type': 'output_text', 'text': 'https://wmo.int'}]},
    ]}}


@pytest.fixture
def upstream(monkeypatch):
    calls = []
    reply = {'body': b'', 'status': 200}

    class OfflineOpener:
        def open(self, request, *, timeout):
            assert timeout > 0
            calls.append((request.full_url, request.get_header('Authorization'), json.loads(request.data)))
            if reply['status'] != 200:
                raise HTTPError(request.full_url, reply['status'], 'provider body is private',
                                Message(), BytesIO(reply['body']))
            return BytesIO(reply['body'])

    monkeypatch.setattr(endpoint_client, 'build_opener', lambda *_: OfflineOpener())
    return calls, reply


def test_responses_probe_reads_streamed_search_item_absent_from_final_response(upstream):
    calls, reply = upstream
    search = {'type': 'response.output_item.done', 'item': {
        'type': 'web_search_call', 'id': 'ws_fixture', 'status': 'completed',
        'action': {'type': 'search', 'query': 'World Meteorological Organization',
                   'sources': [{'type': 'url', 'url': 'https://wmo.int', 'title': 'WMO'}]},
    }}
    reply['body'] = _sse(search, _response_done())
    status = native_search_status(_env())
    assert status['state'] == 'ready'
    assert not calls
    result = probe_native_search(_env())
    assert result['ok'] and result['protocol'] == 'responses'
    assert result['native_search']['state'] == 'succeeded'
    assert result['native_search']['source_count'] == 1
    assert KEY not in repr(result) and 'https://wmo.int' not in repr(result)
    [(url, authorization, body)] = calls
    assert url == f'{OPENAI_URL}/responses'
    assert authorization == f'Bearer {KEY}'
    assert body['model'] == 'gpt-5' and body['stream'] is True and body['store'] is False
    assert 'World Meteorological Organization' in body['input']
    local, search = body['tools']
    assert local['type'] == 'function' and local['name'] == 'local_test_function'
    assert search['type'] == 'web_search'
    assert body['tool_choice'] == {'type': 'web_search'}


def test_plain_model_reply_does_not_prove_native_search_works(upstream):
    calls, reply = upstream
    # The response contains an actual URL, but has no provider search metadata.
    reply['body'] = _sse(_response_done())
    result = probe_native_search(_env())
    assert not result['ok'] and 'code' not in result
    assert result['native_search']['state'] == 'not_observed'
    assert result['native_search']['reason'] == 'no_search_evidence'
    assert result['native_search']['source_count'] == 0
    assert len(calls) == 1


def test_chat_completions_probe_uses_glm_search_request(upstream):
    calls, reply = upstream
    reply['body'] = _sse(
        {'id': 'chat-fixture', 'choices': [], 'web_search': [{'link': 'https://wmo.int', 'title': 'WMO'}]},
        {'id': 'chat-fixture', 'choices': [
            {'index': 0, 'delta': {'content': 'https://wmo.int'}, 'finish_reason': 'stop'},
        ]},
    ) + b'data: [DONE]\r\n\r\n'
    env = _env(GLM_URL, 'glm-5.3-flash')
    del env['HG_CUSTOMIZATION_PI_WIRE_API']
    result = probe_native_search(env)
    assert result['protocol'] == 'chat_completions'
    assert result['ok'] and result['native_search']['state'] == 'succeeded'
    assert result['native_search']['source_count'] == 1
    [(url, authorization, body)] = calls
    assert url == f'{GLM_URL}/chat/completions'
    assert authorization == f'Bearer {KEY}'
    assert body['model'] == 'glm-5.3-flash' and body['stream'] is True
    local, tool = body['tools']
    assert local['type'] == 'function' and local['function']['name'] == 'local_test_function'
    assert tool['type'] == 'web_search' and tool['web_search']['require_search'] is True
    assert 'World Meteorological Organization' in body['messages'][0]['content']


@pytest.mark.parametrize('upstream_status, expected_code', [
    (401, 'authentication'), (404, 'model_unavailable'), (405, 'unsupported_protocol'),
    (429, 'rate_limited'), (503, 'unreachable'),
])
def test_provider_failures_redact_content_and_never_retry(upstream, upstream_status, expected_code):
    calls, reply = upstream
    reply.update(status=upstream_status, body=json.dumps({'error': f'private response {KEY}'}).encode())
    result = probe_native_search(_env())
    assert not result['ok'] and len(calls) == 1
    assert result['code'] == result['native_search']['reason'] == expected_code
    assert result['native_search']['state'] == 'failed'
    assert KEY not in repr(result) and 'private response' not in repr(result)


@pytest.mark.parametrize('tail', [(), ({'type': 'response.failed', 'error': {'message': KEY}},)])
def test_truncated_or_failed_response_is_not_search_success(upstream, tail):
    _, reply = upstream
    reply['body'] = _sse({'type': 'response.web_search_call.completed', 'item_id': 'ws_fixture'}, *tail)
    result = probe_native_search(_env())
    assert not result['ok']
    assert result['native_search']['state'] == 'failed'
    assert result['code'] == 'invalid_response' and KEY not in repr(result)


@pytest.mark.parametrize(('event', 'state', 'reason'), [
    ('in_progress', 'not_observed', 'no_search_evidence'), ('failed', 'failed', 'search_failed'),
])
def test_unfinished_or_failed_tool_does_not_count_as_success(upstream, event, state, reason):
    _, reply = upstream
    reply['body'] = _sse({'type': f'response.web_search_call.{event}', 'item_id': 'ws_fixture'}, _response_done())
    result = probe_native_search(_env())
    assert not result['ok']
    assert result['native_search']['state'] == state and result['native_search']['reason'] == reason


def test_unconfigured_and_unadapted_routes_make_no_request(upstream):
    calls, _ = upstream
    for env in ({}, _env(key=''), _env('https://unadapted.invalid/v1'), _env(wire_api='responses')):
        status = native_search_status(env)
        assert status['state'] in ('unconfigured', 'unadapted')
        assert probe_native_search(env)['native_search'] == status
    assert not calls


def test_native_role_probe_binds_unsaved_endpoint_protocol_and_secret(upstream):
    calls, reply = upstream
    reply['body'] = _sse(_response_done())

    class Workflow:
        def model_environment(self, *, saved_models):
            assert not saved_models
            return _env(GLM_URL, 'glm-5.3-flash', 'openai-completions')

    draft = {'check': 'native_search', 'base_url': OPENAI_URL,
             'model': 'gpt-5', 'wire_api': 'openai-responses'}
    status, result = probe_role(Workflow(), {}, 'customization', draft)
    assert status == 400 and result['error'] == 'api-key-required-for-different-base-url'
    assert not calls
    for side, body in [('domain_judge', draft), ('customization', {**draft, 'wire_api': 'other'})]:
        status, result = probe_role(Workflow(), {}, side, body)
        assert status == 200 and result['code'] == 'invalid_configuration'
        assert not calls

    status, result = probe_role(Workflow(), {}, 'customization', {**draft, 'api_key': 'draft-key'})
    assert status == 200 and result['native_search']['state'] == 'not_observed'
    assert result['protocol'] == 'responses'
    [(url, authorization, body)] = calls
    assert (url, authorization, body['model']) == (f'{OPENAI_URL}/responses', 'Bearer draft-key', 'gpt-5')
    assert 'draft-key' not in repr(result) and KEY not in repr(result)
