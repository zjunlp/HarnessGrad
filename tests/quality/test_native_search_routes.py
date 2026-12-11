"""Offline contract tests for the documented native search request formats."""
from copy import deepcopy

import pytest

from harnessgrad.customization.workflow.research.native import native_match, native_request


CHAT = 'openai-completions'
RESPONSES = 'openai-responses'
WEB_TOOL = {'type': 'web_search'}
SEE_SOURCES = {'include': ['web_search_call.action.sources']}


@pytest.mark.parametrize(
    ('url', 'model', 'protocol', 'provider', 'tool', 'fields'),
    [
        ('https://api.openai.com/v1', 'gpt-6-luna', RESPONSES, 'openai', WEB_TOOL, SEE_SOURCES),
        ('https://api.deepseek.com', 'deepseek-flash', RESPONSES, 'deepseek',
         {'type': 'deepseek_web_search'}, {}),
        ('https://api.deepseek.com/v1', 'deepseek-flash', CHAT, 'deepseek',
         {'type': 'deepseek_web_search'}, {}),
        ('https://api.deepseek.com', 'deepseek-v4-pro', RESPONSES, 'deepseek', WEB_TOOL, {}),
        ('https://ws-example.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen4-35b-a3b',
         RESPONSES, 'qwen', WEB_TOOL, {}),
        ('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen3.7-flash', CHAT, 'qwen',
         None, {'enable_search': True, 'include_tool_usage': True}),
        ('https://api.moonshot.cn/v1/', 'kimi-k3.1-pro', RESPONSES, 'kimi', WEB_TOOL, SEE_SOURCES),
        ('https://api.moonshot.ai/v1', 'kimi-k3', RESPONSES, 'kimi', WEB_TOOL, SEE_SOURCES),
        ('https://open.bigmodel.cn/api/v1', 'glm-5.3-flash', RESPONSES, 'glm', WEB_TOOL, {}),
        ('https://open.bigmodel.cn/api/paas/v4', 'glm-5.3', CHAT, 'glm',
         {**WEB_TOOL, 'web_search': {'enable': True, 'search_result': True, 'search_engine': 'search_std'}}, {}),
        ('https://api.z.ai/api/paas/v4', 'glm-5.3', CHAT, 'glm',
         {**WEB_TOOL, 'web_search': {'enable': True, 'search_result': True, 'search_engine': 'search_pro_jina'}}, {}),
        ('https://tokenhub.tencentmaas.com/v1', 'hy4', RESPONSES, 'hy', WEB_TOOL, {}),
        ('https://tokenhub.tencentmaas.com/v1', 'hy4', CHAT, 'hy', None, {'web_search_options': {'enable': True}}),
        ('https://api.xiaomimimo.com/v1', 'mimo-v2.6-pro', CHAT, 'mimo', WEB_TOOL, {}),
        ('https://api.ant-ling.com/v1', 'Ling-3.1-flash', CHAT, 'ling', None, {'enable_search': True}),
    ],
)
def test_native_request_preserves_existing_function_and_model(url, model, protocol, provider, tool, fields):
    match = native_match(url, model, protocol)
    assert (match.state, match.provider, match.wire_api, match.reason) == ('ready', provider, protocol, '')
    assert match.label and match.docs.startswith('https://')
    function = {'name': 'fetch_source', 'parameters': {'type': 'object'}}
    function = ({'type': 'function', **function} if protocol == RESPONSES
                else {'type': 'function', 'function': function})
    original = {'model': model, 'tools': [function], 'tool_choice': 'auto', 'stream': True}
    before = deepcopy(original)
    expected = {**original, 'tools': [function, tool] if tool else [function], **fields}
    payload = native_request(match, original)
    assert payload == expected
    assert native_request(match, payload) == expected
    assert original == before


@pytest.mark.parametrize(
    ('url', 'model', 'protocol', 'state'),
    [
        ('https://api.openai.com/v1', 'gpt-6-luna', CHAT, 'unsupported'),
        ('https://api.openai.com/v1', 'gpt-5-search-api', CHAT, 'unadapted'),
        ('https://api.openai.com/v1', 'gpt-6-luna', 'anthropic-messages', 'unadapted'),
        ('https://api.deepseek.com', 'deepseek-v4-pro', CHAT, 'unsupported'),
        ('https://dashscope.aliyuncs.com/compatible-mode/v1', 'deepseek-v4.1-flash-1017', RESPONSES, 'unadapted'),
        ('https://dashscope-us.aliyuncs.com/compatible-mode/v1', 'qwen3.7-flash', RESPONSES, 'unadapted'),
        ('https://dashscope-intl.aliyuncs.com/compatible-mode/v1', 'qwen4-max', CHAT, 'unadapted'),
        ('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-max', RESPONSES, 'unsupported'),
        ('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen4-not-a-model', RESPONSES, 'unadapted'),
        ('https://api.moonshot.cn/v1', 'kimi-k3', CHAT, 'unsupported'),
        ('https://open.bigmodel.cn/api/paas/v4', 'glm-5.3-flash', RESPONSES, 'unsupported'),
        ('https://api.z.ai/api/paas/v4', 'glm-5.3-flash', RESPONSES, 'unadapted'),
        ('https://tokenhub.tencentmaas.com/v1', 'glm-5.3', RESPONSES, 'unadapted'),
        ('https://tokenhub.tencentmaas.com/v1', 'hy4-flash', RESPONSES, 'unsupported'),
        ('https://api.xiaomimimo.com/v1', 'mimo-v2.6-pro', RESPONSES, 'unsupported'),
        ('https://token-plan-cn.xiaomimimo.com/v1', 'mimo-v2.6-pro', CHAT, 'unadapted'),
        ('https://api.ant-ling.com/v1', 'Ling-3.1-flash', RESPONSES, 'unadapted'),
    ],
)
def test_unadapted_or_unsupported_routes_leave_request_alone(url, model, protocol, state):
    match = native_match(url, model, protocol)
    assert match.state == state
    assert match.reason
    body = {'model': model, 'tools': [], 'stream': True}
    assert native_request(match, body, probe=True) == body


@pytest.mark.parametrize('url', [
    'http://api.openai.com/v1',
    'https://api.openai.com.example.org/v1',
    'https://example.org/v1',
    'https://api.openai.com:8443/v1',
    'https://api.openai.com:bad/v1',
    'https://api.openai.com/v1?private=value',
    'https://api.openai.com/v1#fragment',
    'https://name@api.openai.com/v1',
    'https://api.openai.com/proxy/v1',
])
def test_do_not_send_openai_tools_to_relay_or_malformed_endpoint(url):
    match = native_match(url, 'gpt-6-luna', RESPONSES)
    assert match.state == 'unadapted'
    assert match.reason == 'unrecognized_endpoint'


def test_openai_probe_can_require_search_and_preserves_existing_includes():
    match = native_match('https://api.openai.com/v1', 'gpt-6.2-sol', RESPONSES)
    request = {'tools': [{**WEB_TOOL, 'search_context_size': 'low'}], 'include': ['reasoning.encrypted_content']}
    before = deepcopy(request)
    probe = native_request(match, request, probe=True)
    assert probe['include'] == ['reasoning.encrypted_content', 'web_search_call.action.sources']
    assert probe['tools'] == request['tools']
    assert probe['tool_choice'] == WEB_TOOL
    assert 'tool_choice' not in native_request(match, request)
    assert request == before


@pytest.mark.parametrize(
    ('url', 'model'),
    [
        ('https://api.ant-ling.com/v1', 'Ling-3.1-flash'),
        ('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen4-35b-a3b'),
    ],
)
def test_probe_can_force_search_using_search_options(url, model):
    match = native_match(url, model, CHAT)
    request = {'search_options': {'forced_search': False}}
    assert native_request(match, request)['search_options'] == {'forced_search': False}
    assert native_request(match, request, probe=True)['search_options'] == {'forced_search': True}
    assert request['search_options'] == {'forced_search': False}


def test_glm_chat_and_mimo_force_only_for_probe():
    glm = native_match('https://open.bigmodel.cn/api/paas/v4', 'glm-5.3', CHAT)
    mimo = native_match('https://api.xiaomimimo.com/v1', 'mimo-v2.6-pro', CHAT)
    assert 'require_search' not in native_request(glm, {})['tools'][0]['web_search']
    assert native_request(glm, {}, probe=True)['tools'][0]['web_search']['search_intent'] is False
    assert native_request(glm, {}, probe=True)['tools'][0]['web_search']['require_search'] is True
    assert 'force_search' not in native_request(mimo, {})['tools'][0]
    assert native_request(mimo, {}, probe=True)['tools'][0]['force_search'] is True


def test_native_probes_leave_unforced_providers_in_auto_mode():
    for url, model in [
        ('https://api.deepseek.com', 'deepseek-flash'),
        ('https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen4-35b-a3b'),
        ('https://api.moonshot.cn/v1', 'kimi-k3.1-pro'),
        ('https://open.bigmodel.cn/api/v1', 'glm-5.3'),
        ('https://tokenhub.tencentmaas.com/v1', 'hy4'),
    ]:
        match = native_match(url, model, RESPONSES)
        assert match.state == 'ready'
        assert native_request(match, {'tool_choice': 'auto'}, probe=True) == native_request(
            match, {'tool_choice': 'auto'}
        )
