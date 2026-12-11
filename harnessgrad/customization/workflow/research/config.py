"""Shared search provider configuration for the CLI, Console and research worker."""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from urllib.parse import urlsplit, urlunsplit

from ..contracts import ToolError, digest
from .minimax_step import MINIMAX_REGIONS, MINIMAX_STEP_PROVIDER_NAMES
from .providers import ZHIPU_ENGINES
from .volcengine_baidu import ADDITIONAL_PROVIDER_NAMES, BAIDU_ENGINES


SEARCH_PROVIDER_ENV = 'HG_CUSTOMIZATION_SEARCH_PROVIDER'
NATIVE_PROVIDER = 'native'
SEARCH_URL_ENV = 'HG_CUSTOMIZATION_SEARCH_URL'
SEARCH_KEY_ENV = 'HG_CUSTOMIZATION_SEARCH_API_KEY'
SEARCH_ENGINE_ENV = 'HG_CUSTOMIZATION_SEARCH_ENGINE'
SEARCH_WORKSPACE_ENV = 'HG_CUSTOMIZATION_SEARCH_WORKSPACE'
_FIELDS = {'url': SEARCH_URL_ENV, 'api_key': SEARCH_KEY_ENV, 'engine': SEARCH_ENGINE_ENV,
           'workspace': SEARCH_WORKSPACE_ENV}
SEARCH_ENV = (SEARCH_PROVIDER_ENV, *_FIELDS.values())


def _provider(name, *fields, required=None, engines=None, default_engine=None, field_labels=None,
              docs=None, key_scope_fields=()):
    return {'label': name, 'fields': list(fields),
            'required_fields': list(fields if required is None else required),
            **({'engines': [{'id': key, 'label': label} for key, label in engines],
                'default_engine': default_engine} if engines else {}),
            **({'field_labels': field_labels} if field_labels else {}),
            **({'key_scope_fields': list(key_scope_fields)} if key_scope_fields else {}),
            **({'docs': docs} if docs else {})}


_PROVIDERS = {
    NATIVE_PROVIDER: {**_provider('Use workflow model search'), 'label_zh': '使用流程模型的搜索'},
    'searxng': _provider('SearXNG', 'url', 'api_key', required=('url',),
                         docs='https://docs.searxng.org/dev/search_api.html'),
    'tavily': _provider('Tavily Search', 'api_key',
                        docs='https://docs.tavily.com/documentation/api-reference/endpoint/search'),
    'brave': _provider('Brave Search API (Web Search)', 'api_key',
                       docs='https://api-dashboard.search.brave.com/documentation/services/web-search'),
    'brave-context': _provider('Brave LLM Context', 'api_key',
                               docs='https://api-dashboard.search.brave.com/documentation/services/llm-context'),
    'zhipu': _provider('智谱网络搜索 (Web Search API)', 'engine', 'api_key', required=('api_key',),
                       default_engine='search_std', engines=ZHIPU_ENGINES.items(),
                       docs='https://docs.bigmodel.cn/api-reference/工具-api/网络搜索'),
    'deepseek': _provider('DeepSeek Search API', 'api_key', docs='https://api-docs.deepseek.com/guides/search/'),
    'aliyun': _provider('阿里云 OpenSearch 联网搜索', 'url', 'workspace', 'api_key', required=('url', 'api_key'),
                        field_labels={'url': 'OpenSearch Endpoint', 'api_key': 'OpenSearch API Key'},
                        docs='https://help.aliyun.com/zh/open-search/ai-search-open-platform/web-search'),
    'tencent': _provider('腾讯云元宝搜索', 'api_key', field_labels={'api_key': '元宝搜索 API Key'},
                         docs='https://cloud.tencent.com/document/product/1806/130615'),
    'kimi': _provider('Kimi 联网搜索', 'engine', 'api_key', required=('api_key',), default_engine='basic',
                      engines=(('basic', 'Basic'), ('pro', 'Pro')),
                      docs='https://www.kimi.com/academy/best-practices-for-web-search'),
    'minimax': _provider(MINIMAX_STEP_PROVIDER_NAMES['minimax'], 'engine', 'api_key', required=('api_key',),
                         engines=MINIMAX_REGIONS.items(), default_engine='cn', key_scope_fields=('engine',),
                         field_labels={'engine': {'en': 'Region', 'zh': '地区'}, 'api_key': 'M Plan API Key'},
                         docs='https://platform.minimax.cn/docs/m-plan/mcp-guide'),
    'stepfun': _provider(MINIMAX_STEP_PROVIDER_NAMES['stepfun'], 'api_key',
                         docs='https://platform.stepfun.com/docs/zh/api-reference/search/search'),
    'doubao-custom': _provider(ADDITIONAL_PROVIDER_NAMES['doubao-custom'], 'api_key',
                               docs='https://docs.volcengine.com/docs/networked-search/networked-search?lang=zh'),
    'doubao-global': _provider(ADDITIONAL_PROVIDER_NAMES['doubao-global'], 'api_key',
                               docs='https://docs.volcengine.com/docs/networked-search/doubao-search-global-edition?lang=zh'),
    'baidu': _provider(ADDITIONAL_PROVIDER_NAMES['baidu'], 'engine', 'api_key', required=('api_key',),
                       engines=BAIDU_ENGINES.items(), default_engine='standard',
                       field_labels={'engine': {'en': 'Edition', 'zh': '版本'},
                                     'api_key': {'en': 'Qianfan API Key', 'zh': '千帆 API Key'}},
                       docs='https://cloud.baidu.com/doc/qianfan-api/s/wmwbk70bv'),
}


@dataclass(frozen=True)
class SearchConfig:
    provider: str
    url: str = ''
    engine: str = ''
    workspace: str = ''

    def binding(self):
        # Endpoints can carry private query parameters. Persist only the opaque
        # endpoint identity, so settings changes cannot replay old search hits.
        return {'provider': self.provider, **({'engine': self.engine} if self.engine else {}),
                **({'workspace': self.workspace} if self.workspace else {}),
                **({'endpoint': digest(self.url)} if self.url else {})}


def _provider_id(env):
    return env.get(SEARCH_PROVIDER_ENV, '').strip().lower() or (
        'searxng' if env.get(SEARCH_URL_ENV, '').strip() else 'disabled')


def searxng_url(value):
    try:
        parsed = urlsplit(value)
        if (parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username is not None
                or parsed.password is not None or parsed.fragment
                or any(character.isspace() for character in value)):
            raise ValueError
        _ = parsed.port
    except ValueError:
        raise ToolError(f'{SEARCH_URL_ENV} must contain a valid SearXNG HTTP or HTTPS endpoint') from None
    return parsed


def search_config(env):
    provider = _provider_id(env)
    if provider == 'disabled':
        return SearchConfig(provider)
    if provider not in _PROVIDERS:
        raise ToolError(f'{SEARCH_PROVIDER_ENV} must select a supported search service')
    descriptor = _PROVIDERS[provider]
    values = {field: env.get(_FIELDS[field], '').strip() for field in descriptor['fields']}
    if 'engines' in descriptor:
        values['engine'] = values.get('engine') or descriptor['default_engine']
        if values['engine'] not in {engine['id'] for engine in descriptor['engines']}:
            raise ToolError(f'{SEARCH_ENGINE_ENV} must select an engine offered by {descriptor["label"]}')
    if key := values.pop('api_key', ''):
        if any(ord(character) < 33 or ord(character) > 126 for character in key):
            raise ToolError(f'{SEARCH_KEY_ENV} must be a valid API key without spaces')
    if provider == 'searxng' and values['url']:
        searxng_url(values['url'])
    if provider == 'aliyun':
        from .cloud_providers import aliyun_endpoint, aliyun_workspace

        if values['url']:
            values['url'] = aliyun_endpoint(values['url'])
        values['workspace'] = aliyun_workspace(values['workspace'] or 'default')
    return SearchConfig(provider, **values)


def _missing(config, env):
    if config.provider == 'disabled':
        return ()
    return tuple(field for field in _PROVIDERS[config.provider]['required_fields'] if not (
        env.get(SEARCH_KEY_ENV, '').strip() if field == 'api_key' else getattr(config, field)))


def active_native_search(env, *, wire_api=None):
    if _provider_id(env) != NATIVE_PROVIDER or not env.get('HG_CUSTOMIZATION_API_KEY', '').strip():
        return None
    from .native import native_match

    match = native_match(env.get('HG_CUSTOMIZATION_BASE_URL', ''), env.get('HG_CUSTOMIZATION_MODEL', ''),
                         wire_api if wire_api is not None else env.get('HG_CUSTOMIZATION_PI_WIRE_API',
                                                                      'openai-completions'))
    return match if match.state == 'ready' else None


def independent_search_capability(env):
    try:
        config = search_config(env)
        return config.provider not in ('disabled', NATIVE_PROVIDER) and not _missing(config, env)
    except ToolError:
        return False


def search_capability(env):
    return independent_search_capability(env) or active_native_search(env) is not None


def active_search_config(env):
    config = search_config(env)
    if config.provider == 'disabled':
        raise ToolError(f'web search is unavailable; select a provider with {SEARCH_PROVIDER_ENV} '
                        f'or set {SEARCH_URL_ENV} for SearXNG')
    if config.provider == NATIVE_PROVIDER:
        raise ToolError('web search is configured as a tool in the workflow model request')
    if missing := _missing(config, env):
        raise ToolError('web search needs ' + ', '.join(_FIELDS[field] for field in missing))
    return config


def search_binding(env):
    return active_search_config(env).binding()


def search_providers():
    return [{'id': key, **deepcopy(value)} for key, value in _PROVIDERS.items()]


def search_label(provider, engine=None):
    descriptor = _PROVIDERS.get(provider) if isinstance(provider, str) else None
    if not descriptor:
        return None
    for option in descriptor.get('engines', ()):
        if option['id'] == engine:
            return f'{descriptor["label"]} ({option["label"]})'
    return descriptor['label']


def search_settings(env):
    """Return a display view. Never expose the key or endpoint query parameters."""
    try:
        config = search_config(env)
    except ToolError as exc:
        return {'provider': _provider_id(env) if _provider_id(env) in _PROVIDERS else 'disabled',
                'configured': False, 'api_key_set': bool(env.get(SEARCH_KEY_ENV, '').strip()),
                'error': str(exc)}
    url = config.url
    if url:
        parts = urlsplit(url)
        url = urlunsplit((parts.scheme, parts.netloc, parts.path, '', ''))
    return {'provider': config.provider, 'label': search_label(config.provider, config.engine),
            'configured': search_capability(env),
            'api_key_set': config.provider not in ('disabled', NATIVE_PROVIDER)
            and bool(env.get(SEARCH_KEY_ENV, '').strip()),
            **({'url': url} if url else {}), **({'engine': config.engine} if config.engine else {}),
            **({'workspace': config.workspace} if config.workspace else {})}


def search_environment(env, settings):
    """Apply a validated Console override to a copy of the server environment."""
    provider = settings.get('provider')
    if not isinstance(provider, str) or (provider != 'disabled' and provider not in _PROVIDERS):
        raise ToolError('select a supported search service')
    incoming = _PROVIDERS[provider]['fields'] if provider in _PROVIDERS else ()
    if set(settings) - {'provider', *incoming}:
        raise ToolError('the selected search service does not accept those settings')
    if any(not isinstance(value, str) for value in settings.values()):
        raise ToolError('search service settings must be text')
    result = {name: value for name, value in env.items() if name not in SEARCH_ENV}
    result[SEARCH_PROVIDER_ENV] = provider
    inherit = provider == _provider_id(env)
    for field in incoming:
        name = _FIELDS[field]
        if field in settings:
            if value := settings[field].strip():
                result[name] = value
        elif inherit and name in env:
            result[name] = env[name]
    key_scope = {'searxng': ('url',), 'aliyun': ('url', 'workspace')}.get(
        provider, _PROVIDERS.get(provider, {}).get('key_scope_fields', ()))
    if inherit and 'api_key' not in settings and key_scope:
        # Never reuse an inherited credential for a different custom target.
        def target(values):
            without_key = {name: value for name, value in values.items() if name != SEARCH_KEY_ENV}
            config = search_config(without_key)
            return tuple(getattr(config, field) for field in key_scope)

        new = target(result)
        try:
            old = target(env)
        except ToolError:
            old = None
        if old != new:
            result.pop(SEARCH_KEY_ENV, None)
    search_config(result)
    return result
