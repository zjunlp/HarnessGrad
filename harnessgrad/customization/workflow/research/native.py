"""Hosted web search request formats for documented first-party model routes."""
from __future__ import annotations

from dataclasses import dataclass
import re
from urllib.parse import urlsplit


_RESPONSES = 'openai-responses'
_CHAT = 'openai-completions'


@dataclass(frozen=True)
class NativeMatch:
    state: str
    provider: str = ''
    label: str = ''
    reason: str = ''
    docs: str = ''
    variant: str = ''
    wire_api: str = ''


_PROVIDERS = {
    'openai': ('OpenAI', 'https://developers.openai.com/api/docs/guides/tools-web-search'),
    'deepseek': ('DeepSeek', 'https://api-docs.deepseek.com/guides/web_tools/'),
    'qwen': ('Qwen', 'https://help.aliyun.com/zh/model-studio/web-search/'),
    'kimi': ('Kimi', 'https://platform.kimi.com/docs/api/responses'),
    'glm': ('GLM', 'https://docs.bigmodel.cn/cn/guide/tools/web-search'),
    'hy': ('腾讯混元', 'https://cloud.tencent.com/document/product/1823/132358'),
    'mimo': ('小米 MiMo', 'https://mimo.mi.com/docs/en-US/quick-start/usage-guide/text-generation/tool-calling/web-search'),
    'ling': ('蚂蚁百灵', 'https://developer.ant-ling.com/zh-CN/docs/api-reference/chat/openai'),
}

_OPENAI_MODELS = frozenset({
    'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna',
    'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5',
})
# The legacy IDs still route to the documented deepseek-flash model on this host.
_DEEPSEEK_FLASH_MODELS = frozenset({'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'})
_QWEN_SHARED = frozenset({
    'dashscope.aliyuncs.com', 'dashscope-intl.aliyuncs.com', 'dashscope-us.aliyuncs.com',
    'cn-hongkong.dashscope.aliyuncs.com',
})
_QWEN_WORKSPACE = re.compile(
    r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.(cn-beijing|ap-southeast-1|cn-hongkong|'
    r'ap-northeast-1|eu-central-1|us-east-1)\.maas\.aliyuncs\.com'
)
_QWEN_RESPONSES_HOSTS = _QWEN_SHARED - {'dashscope-us.aliyuncs.com'}
_QWEN_RESPONSES_REGIONS = {'cn-beijing', 'ap-southeast-1', 'cn-hongkong'}
_QWEN_STANDARD_MODELS = frozenset({
    'qwen4-max', 'qwen4-35b-a3b', 'qwen3.8-max', 'qwen3.8-max-0902', 'qwen3.8-flash',
    'qwen3.8-2.4t-a95b', 'qwen3.8-27b', 'qwen3.7-max', 'qwen3.7-max-preview',
    'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.6-plus', 'qwen3.6-flash', 'qwen3.6-35b-a3b',
    'qwen3.5-plus', 'qwen3.5-flash', 'qwen3.5-397b-a17b', 'qwen3.5-122b-a10b',
    'qwen3.5-27b', 'qwen3.5-35b-a3b', 'qwen-plus', 'qwen-flash',
})
_KIMI_MODELS = frozenset({'kimi-k3', 'kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed'})
_GLM_MODELS = frozenset({'glm-5.4', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.2'})
_MIMO_MODELS = frozenset({'mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro-ultraspeed'})
_LING_MODELS = frozenset({
    'ling-3.2-flash', 'ling-3.2-air', 'ling-3.1-flash',
    'ling-3.0-flash-vl', 'ling-3.0-flash', 'ling-3.0-tiny',
})


def _match(provider, wire_api, variant='', *, state='ready', reason='', docs=None):
    label, default_docs = _PROVIDERS[provider]
    return NativeMatch(state, provider, label, reason, docs or default_docs, variant, wire_api)


def _model_in_catalog(model, models):
    # Some API providers additionally publish date-stamped snapshots of their aliases.
    unsnapped = re.sub(r'-\d{4}-\d{2}-\d{2}$', '', model)
    return unsnapped in models


def native_match(base_url, model, wire_api) -> NativeMatch:
    """Match the configured base URL, model ID, and model request protocol together."""
    if not isinstance(base_url, str) or not isinstance(model, str) or not model.strip():
        return NativeMatch('unadapted', reason='model_not_configured')
    if not isinstance(wire_api, str):
        return NativeMatch('unadapted', reason='unrecognized_protocol')
    wire_api = {'responses': _RESPONSES, 'chat-completions': _CHAT,
                'chat_completions': _CHAT}.get(wire_api, wire_api)
    if wire_api not in (_CHAT, _RESPONSES):
        return NativeMatch('unadapted', reason='unrecognized_protocol', wire_api=wire_api)
    model = model.strip().lower()
    try:
        endpoint = urlsplit(base_url)
        host = endpoint.hostname or ''
        if (endpoint.scheme != 'https' or endpoint.port not in (None, 443)
                or endpoint.username is not None or endpoint.password is not None
                or endpoint.query or endpoint.fragment or any(x.isspace() for x in base_url)):
            raise ValueError
    except ValueError:
        return NativeMatch('unadapted', reason='unrecognized_endpoint', wire_api=wire_api)
    path = endpoint.path.rstrip('/')
    variant = ''
    docs = None
    known_model = False
    if host == 'api.openai.com' and path == '/v1':
        provider = 'openai'
        known_model = _model_in_catalog(model, _OPENAI_MODELS)
        if known_model and wire_api == _RESPONSES:
            variant = 'openai_responses'
        if model == 'gpt-5-search-api':
            # The specialized Chat model searches on every call.
            return _match(provider, wire_api, state='unadapted', reason='specialized_search_model')
    elif host == 'api.deepseek.com' and path in ('', '/v1'):
        provider = 'deepseek'
        known_model = model in _DEEPSEEK_FLASH_MODELS or model == 'deepseek-v4-pro'
        if model in _DEEPSEEK_FLASH_MODELS:
            variant = 'deepseek_flash_responses' if wire_api == _RESPONSES else 'deepseek_flash_chat'
        elif model == 'deepseek-v4-pro' and wire_api == _RESPONSES:
            variant = 'deepseek_pro_responses'
            docs = 'https://api-docs.deepseek.com/guides/responses_api/'
    elif path == '/compatible-mode/v1' and (host in _QWEN_SHARED or _QWEN_WORKSPACE.fullmatch(host)):
        provider = 'qwen'
        workspace = _QWEN_WORKSPACE.fullmatch(host)
        if host.startswith(('token-plan.', 'trial.')):
            return _match(provider, wire_api, state='unadapted', reason='unrecognized_endpoint')
        standard_model = _model_in_catalog(model, _QWEN_STANDARD_MODELS)
        max_model = _model_in_catalog(model, {'qwen-max'})
        if wire_api == _RESPONSES:
            if not (host in _QWEN_RESPONSES_HOSTS or workspace and workspace[1] in _QWEN_RESPONSES_REGIONS):
                return _match(provider, wire_api, state='unadapted', reason='unrecognized_endpoint')
            if model == 'qwen-plus-2025-01-25' or max_model:
                return _match(provider, wire_api, state='unsupported', reason='unsupported_model')
            if standard_model or model == 'qwen3.8-omni-flash':
                variant = 'qwen_responses'
        else:
            # The normal Chat search strategy and the force-search option are
            # documented for Beijing. Other regions use a separate agent strategy.
            if host != 'dashscope.aliyuncs.com' and not (workspace and workspace[1] == 'cn-beijing'):
                return _match(provider, wire_api, state='unadapted', reason='unrecognized_endpoint')
            if standard_model or max_model:
                variant = 'qwen_chat'
    elif host in ('api.moonshot.cn', 'api.moonshot.ai') and path == '/v1':
        provider = 'kimi'
        known_model = model in _KIMI_MODELS
        if wire_api == _RESPONSES and known_model:
            variant = 'kimi_responses'
        if host == 'api.moonshot.ai':
            docs = 'https://platform.kimi.ai/docs/api/responses'
    elif ((host == 'open.bigmodel.cn' and path in ('/api/v1', '/api/paas/v4'))
          or (host == 'api.z.ai' and path == '/api/paas/v4')):
        provider = 'glm'
        known_model = model in _GLM_MODELS
        if known_model and host == 'open.bigmodel.cn' and path == '/api/v1' and wire_api == _RESPONSES:
            variant = 'glm_responses'
            docs = 'https://docs.bigmodel.cn/cn/guide/develop/responses/introduction'
        elif known_model and path == '/api/paas/v4' and wire_api == _CHAT:
            variant = 'glm_chat_cn' if host == 'open.bigmodel.cn' else 'glm_chat_global'
            if host == 'api.z.ai':
                docs = 'https://docs.z.ai/api-reference/llm/chat-completion'
        elif host == 'api.z.ai':
            return _match(provider, wire_api, state='unadapted', reason='unrecognized_endpoint',
                          docs='https://docs.z.ai/api-reference/llm/chat-completion')
    elif host == 'tokenhub.tencentmaas.com' and path == '/v1':
        provider = 'hy'
        known_model = model in {'hy4', 'hy3', 'hy4-flash'}
        if model == 'hy4-flash':
            return _match(provider, wire_api, state='unsupported', reason='unsupported_model')
        if known_model and wire_api in (_CHAT, _RESPONSES):
            variant = 'hy_responses' if wire_api == _RESPONSES else 'hy_chat'
    elif host == 'api.xiaomimimo.com' and path == '/v1':
        provider = 'mimo'
        known_model = model in _MIMO_MODELS
        if known_model and wire_api == _CHAT:
            variant = 'mimo_chat'
    elif host == 'api.ant-ling.com' and path == '/v1':
        provider = 'ling'
        known_model = model in _LING_MODELS
        if known_model and wire_api == _CHAT:
            variant = 'ling_chat'
        elif known_model:
            return _match(provider, wire_api, state='unadapted', reason='unrecognized_protocol')
    else:
        return NativeMatch('unadapted', reason='unrecognized_endpoint', wire_api=wire_api)

    if variant:
        return _match(provider, wire_api, variant, docs=docs)
    if known_model:
        return _match(provider, wire_api, state='unsupported', reason='unsupported_protocol', docs=docs)
    return _match(provider, wire_api, state='unadapted', reason='unrecognized_model', docs=docs)


def _tool(body, definition):
    tools = list(body.get('tools') or ())
    for index, tool in enumerate(tools):
        if isinstance(tool, dict) and tool.get('type') == definition['type']:
            tools[index] = {**tool, **definition}
            break
    else:
        tools.append(definition)
    body['tools'] = tools


def _source_include(body):
    include = list(body.get('include') or ())
    sources = 'web_search_call.action.sources'
    if sources not in include:
        include.append(sources)
    body['include'] = include


def native_request(match: NativeMatch, body, *, probe=False):
    """Copy a model request and enable the provider's native web search tool."""
    payload = dict(body)
    if match.state != 'ready':
        return payload
    variant = match.variant
    native_tool = {'type': 'web_search'}
    if variant in ('openai_responses', 'kimi_responses'):
        _tool(payload, native_tool)
        _source_include(payload)
        if probe and variant == 'openai_responses':
            payload['tool_choice'] = native_tool
    elif variant in ('deepseek_flash_responses', 'deepseek_flash_chat'):
        _tool(payload, {'type': 'deepseek_web_search'})
    elif variant in ('deepseek_pro_responses', 'qwen_responses', 'glm_responses', 'hy_responses'):
        _tool(payload, native_tool)
    elif variant in ('qwen_chat', 'ling_chat'):
        payload['enable_search'] = True
        if variant == 'qwen_chat':
            payload['include_tool_usage'] = True
        if probe:
            payload['search_options'] = {**(payload.get('search_options') or {}), 'forced_search': True}
    elif variant in ('glm_chat_cn', 'glm_chat_global'):
        search = {'enable': True, 'search_result': True,
                  'search_engine': 'search_std' if variant == 'glm_chat_cn' else 'search_pro_jina'}
        if probe:
            search['require_search'] = True
            if variant == 'glm_chat_cn':
                search['search_intent'] = False
        _tool(payload, {**native_tool, 'web_search': search})
    elif variant == 'hy_chat':
        payload['web_search_options'] = {**(payload.get('web_search_options') or {}), 'enable': True}
    elif variant == 'mimo_chat':
        _tool(payload, {**native_tool, **({'force_search': True} if probe else {})})
    return payload
