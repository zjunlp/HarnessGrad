"""Standalone 豆包搜索 and 百度搜索 request and response adapters."""
from __future__ import annotations

import json
from urllib.request import Request

from ..contracts import ToolError
from .providers import normalize_results


ADDITIONAL_PROVIDER_NAMES = {
    'doubao-custom': '豆包搜索 Custom 版',
    'doubao-global': '豆包搜索 Global 版',
    'baidu': '百度搜索',
}

BAIDU_ENGINES = {
    'standard': '标准版',
    'turbo': '增强版 (Turbo)',
    'pro': '旗舰版 (Pro)',
}

_ENDPOINTS = {
    'doubao-custom': 'https://open.feedcoopapi.com/search_api/web_search',
    'doubao-global': 'https://open.feedcoopapi.com/search_api/global_search',
    'baidu': 'https://qianfan.baidubce.com/v2/ai_search/web_search',
}


def _baidu_edition(engine):
    edition = 'standard' if engine is None else engine
    if edition not in BAIDU_ENGINES:
        raise ToolError('select a supported 百度搜索 edition')
    return edition


def make_provider_request(provider, query, *, credential, engine=None):
    """Build a search request using the provider's own API key."""
    name = ADDITIONAL_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if not isinstance(credential, str) or not credential:
        raise ToolError(f'{name} requires an API key')
    if any(not '!' <= char <= '~' for char in credential):
        raise ToolError(f'{name} API key contains invalid characters')
    if provider == 'baidu':
        # Default resource selection only includes web pages.
        payload = {
            'messages': [{'role': 'user', 'content': query}],
            'search_source': 'baidu_search_v2',
            'edition': _baidu_edition(engine),
        }
    else:
        payload = {'Query': query, 'SearchType': 'web'}
        if provider == 'doubao-custom':
            # Exclude cards without a source URL from this page search.
            payload['Filter'] = {'NeedUrl': True}
    return Request(_ENDPOINTS[provider], data=json.dumps(payload, ensure_ascii=False).encode('utf-8'), headers={
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + credential,
    })


def _doubao_custom_hit(hit):
    return {
        'url': hit.get('Url'),
        'title': hit.get('Title'),
        'content': hit.get('Summary') or hit.get('Snippet') or hit.get('Content'),
        'snippet': hit.get('Snippet'),
        'raw_content': hit.get('Content') or None,
        'publishedDate': hit.get('PublishTime'),
        'site': hit.get('SiteName'),
        'favicon': hit.get('LogoUrl'),
        'rank': hit.get('SortId'),
        'score': hit.get('RankScore'),
        'authority': hit.get('AuthInfoDes'),
        'authority_level': hit.get('AuthInfoLevel'),
    }


def _doubao_global_hit(hit):
    snippets = hit.get('Snippet')
    snippets = [item for item in snippets if isinstance(item, dict)] if isinstance(snippets, list) else []
    content = '\n'.join(
        item['Text'] for item in snippets
        if item.get('Type') == 'text' and isinstance(item.get('Text'), str) and item['Text']
    )
    info = hit.get('DocumentInfo')
    host = hit.get('HostInfo')
    return {
        'url': hit.get('Url'),
        'title': hit.get('Title'),
        'content': content or None,
        'snippets': snippets or None,
        'rank': hit.get('Rank'),
        'publishedDate': info.get('PublishTime') if isinstance(info, dict) else None,
        'filetype': info.get('Filetype') if isinstance(info, dict) else None,
        'site': host.get('Hostname') if isinstance(host, dict) else None,
        'favicon': host.get('IconUrl') if isinstance(host, dict) else None,
        'authority_level': host.get('AuthorityLevel') if isinstance(host, dict) else None,
    }


def _baidu_hit(hit):
    if hit.get('type') not in (None, 'web'):
        return None
    snippet = hit.get('snippet')
    content = hit.get('content')
    return {
        **{key: hit[key] for key in ('url', 'title', 'type', 'web_anchor', 'rerank_score', 'authority_score')
           if key in hit},
        'content': snippet or content,
        'raw_content': content if snippet and content != snippet else None,
        'publishedDate': hit.get('date'),
        'site': hit.get('website'),
        'favicon': hit.get('icon'),
    }


def _parse_doubao(provider, name, body):
    metadata = body.get('ResponseMetadata')
    if isinstance(metadata, dict) and metadata.get('Error') is not None:
        raise ToolError(f'{name} returned a search error')
    result = body.get('Result')
    if not isinstance(result, dict):
        raise ToolError(f'{name} did not return a search results list')
    if provider == 'doubao-custom':
        results_key, count_key, mapper = 'WebResults', 'ResultCount', _doubao_custom_hit
    else:
        if result.get('ErrorCode') not in (None, 0):
            raise ToolError(f'{name} returned a search error')
        results_key, count_key, mapper = 'Documents', 'TotalDocCount', _doubao_global_hit
    hits = result.get(results_key)
    if hits is None and result.get(count_key) == 0:
        return []
    if not isinstance(hits, list):
        raise ToolError(f'{name} did not return a search results list')
    return normalize_results(hits, provider=provider, map_hit=mapper)


def parse_provider_results(provider, body, *, engine=None):
    """Return ranked results with excerpts and source metadata."""
    name = ADDITIONAL_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if not isinstance(body, dict):
        raise ToolError(f'{name} did not return a search results list')
    if provider != 'baidu':
        return _parse_doubao(provider, name, body)
    if body.get('code') or body.get('error'):
        # Provider error strings may echo request data.
        raise ToolError(f'{name} returned a search error')
    hits = body.get('references')
    if hits is None and isinstance(body.get('request_id'), str) and body['request_id']:
        # 百度搜索 documents the result list as optional.
        return []
    if not isinstance(hits, list):
        raise ToolError(f'{name} did not return a search results list')
    return normalize_results(hits, provider=provider, engine=_baidu_edition(engine), map_hit=_baidu_hit)
