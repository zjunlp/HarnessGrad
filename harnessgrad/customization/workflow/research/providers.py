"""Request and result adapters for independent web search services."""
from __future__ import annotations

import json
from urllib.parse import urlencode, urlsplit
from urllib.request import Request

from ..contracts import ToolError


PAID_PROVIDER_NAMES = {
    'tavily': 'Tavily Search',
    'brave': 'Brave Search API',
    'brave-context': 'Brave LLM Context',
    'zhipu': '智谱 Web Search API',
    'deepseek': 'DeepSeek Search API',
    'kimi': 'Kimi 联网搜索',
}

ZHIPU_ENGINES = {
    'search_std': 'Search-Std',
    'search_pro': 'Search-Pro',
    'search_pro_sogou': 'Search-Pro-Sogou',
    'search_pro_quark': 'Search-Pro-Quark',
}

KIMI_ENGINES = {
    'basic': '联网搜索 Basic',
    'pro': '联网搜索 Pro',
}

_KIMI_ENDPOINTS = {
    'basic': 'https://api.moonshot.cn/v1/tools/search',
    'pro': 'https://api.moonshot.cn/v1/tools/search_pro',
}


def make_provider_request(provider, query, *, credential, engine=None):
    """Build one request to the selected provider's official endpoint."""
    name = PAID_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if not credential:
        raise ToolError(f'{name} requires an API key')
    if any(not '!' <= char <= '~' for char in credential):
        raise ToolError(f'{name} API key contains invalid characters')

    if provider == 'brave':
        parameters = urlencode({
            'q': query,
            'result_filter': 'web',
            'text_decorations': 'false',
            'extra_snippets': 'true',
        })
        return Request(f'https://api.search.brave.com/res/v1/web/search?{parameters}', headers={
            'Accept': 'application/json',
            'X-Subscription-Token': credential,
        })
    if provider == 'brave-context':
        payload = {'q': query, 'enable_source_metadata': True}
        return Request('https://api.search.brave.com/res/v1/llm/context',
                       data=json.dumps(payload, ensure_ascii=False).encode('utf-8'), headers={
                           'Accept': 'application/json',
                           'Content-Type': 'application/json',
                           'X-Subscription-Token': credential,
                       })
    if provider == 'tavily':
        url = 'https://api.tavily.com/search'
        payload = {'query': query, 'search_depth': 'basic', 'include_published_date': True}
    elif provider == 'zhipu':
        if engine not in ZHIPU_ENGINES:
            raise ToolError('select a supported 智谱 Web Search API search engine')
        url = 'https://open.bigmodel.cn/api/paas/v4/web_search'
        payload = {'search_query': query, 'search_engine': engine, 'search_intent': False}
    elif provider == 'deepseek':
        url = 'https://api.deepseek.com/v1/tools/search'
        payload = {'query': query}
    elif provider == 'kimi':
        if engine not in _KIMI_ENDPOINTS:
            raise ToolError('select Kimi 联网搜索 Basic or Pro')
        url = _KIMI_ENDPOINTS[engine]
        payload = {'text_query': query}
    else:
        raise ToolError('unsupported web search provider')
    return Request(url, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'), headers={
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + credential,
    })


def normalize_results(hits, *, provider, engine=None, map_hit):
    """Keep provider ranking, valid source links, and each first occurrence of a URL."""
    results = []
    seen = set()
    for hit in hits:
        if not isinstance(hit, dict):
            continue
        result = map_hit(hit)
        if result is None:
            continue
        url = result.get('url')
        if not isinstance(url, str) or url in seen:
            continue
        try:
            target = urlsplit(url)
            if (target.scheme not in ('http', 'https') or not target.hostname
                    or target.username is not None or target.password is not None):
                continue
            _ = target.port
        except ValueError:
            continue
        seen.add(url)
        record = {key: value for key, value in result.items() if value is not None}
        record['provider'] = provider
        if engine is not None:
            record['engine'] = engine
        results.append(record)
    return results


def _select_fields(result, fields):
    return {field: result[field] for field in fields if field in result}


def _brave_hit(hit):
    return {
        **_select_fields(hit, ('url', 'title', 'age', 'page_age', 'language', 'extra_snippets')),
        'content': hit.get('description'),
    }


def _brave_context_hit(hit, sources):
    url = hit.get('url')
    if not isinstance(url, str):
        return None
    source = sources.get(url)
    if not isinstance(source, dict):
        source = {}
    passages = hit.get('snippets')
    snippets = (
        [part for part in passages if isinstance(part, str) and part.strip()]
        if isinstance(passages, list) else []
    )
    preview = source.get('snippet')
    if not isinstance(preview, str) or not preview.strip():
        preview = snippets[0] if snippets else None
    return {
        'url': url,
        'title': hit.get('title') or source.get('title'),
        'content': preview,
        'snippets': snippets,
        **_select_fields(source, ('hostname', 'age', 'site_name', 'favicon', 'thumbnail', 'description',
                                  'fetched_content_timestamp')),
    }


def _tavily_hit(hit):
    return {
        **_select_fields(hit, ('url', 'title', 'content', 'raw_content', 'score', 'favicon', 'images')),
        'publishedDate': hit.get('published_date'),
    }


def _zhipu_hit(hit):
    return {
        **_select_fields(hit, ('title', 'content', 'media', 'icon', 'refer')),
        'url': hit.get('link'),
        'publishedDate': hit.get('publish_date'),
    }


def _deepseek_hit(hit):
    return {
        **_select_fields(hit, ('url', 'title', 'snippet', 'site_name', 'site_icon', 'authority', 'rerank_score')),
        'content': hit.get('summary') or hit.get('snippet'),
        'raw_content': hit.get('content') or None,
        'publishedDate': hit.get('date'),
    }


def _kimi_hit(hit):
    return {
        **_select_fields(hit, ('url', 'title', 'site_name', 'icon', 'mime', 'chunks', 'authority')),
        'content': hit.get('snippet'),
        'raw_content': hit.get('text') or None,
        'publishedDate': hit.get('date'),
    }


_RESPONSE_FIELDS = {
    'tavily': ('results', _tavily_hit),
    'brave': ('results', _brave_hit),
    'brave-context': ('generic', _brave_context_hit),
    'zhipu': ('search_result', _zhipu_hit),
    'deepseek': ('results', _deepseek_hit),
    'kimi': ('search_results', _kimi_hit),
}


def parse_provider_results(provider, body, *, engine=None):
    """Return link candidates with excerpts and any available source metadata."""
    name = PAID_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if isinstance(body, dict) and body.get('error'):
        # Provider error bodies can echo request data and should stay out of run records.
        raise ToolError(f'{name} returned a search error')
    field, mapper = _RESPONSE_FIELDS[provider]
    if provider == 'brave' and isinstance(body, dict):
        web = body.get('web')
        # Brave can omit its web section when a successful search yields no web pages.
        if web is None and body.get('type') == 'search':
            return []
        body = web
    if provider == 'brave-context' and isinstance(body, dict):
        sources = body.get('sources')
        sources = sources if isinstance(sources, dict) else {}
        body = body.get('grounding')
        mapper = lambda hit: _brave_context_hit(hit, sources)
    if not isinstance(body, dict) or not isinstance(body.get(field), list):
        raise ToolError(f'{name} did not return a search results list')
    return normalize_results(body[field], provider=provider, engine=engine, map_hit=mapper)
