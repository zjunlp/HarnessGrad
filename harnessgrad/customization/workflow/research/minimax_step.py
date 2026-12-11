"""MiniMax M Plan and StepFun independent web search interfaces."""
from __future__ import annotations

import json
from urllib.request import Request

from ..contracts import ToolError
from .providers import normalize_results


MINIMAX_STEP_PROVIDER_NAMES = {
    'minimax': 'MiniMax M Plan 网络搜索',
    'stepfun': '阶跃星辰网页搜索',
}
MINIMAX_REGIONS = {'cn': '中国大陆', 'global': '国际'}

_MINIMAX_ORIGINS = {'cn': 'https://api.minimax.cn', 'global': 'https://api.minimax.io'}
_STEPFUN_ENDPOINT = 'https://api.stepfun.com/v1/search'


def make_provider_request(provider, query, *, credential, region=None):
    name = MINIMAX_STEP_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if not isinstance(credential, str) or not credential:
        key_type = 'an M Plan API key' if provider == 'minimax' else 'an API key'
        raise ToolError(f'{name} requires {key_type}')
    if any(not '!' <= character <= '~' for character in credential):
        raise ToolError(f'{name} API key contains invalid characters')
    if provider == 'minimax':
        origin = _MINIMAX_ORIGINS.get(region or 'cn')
        if origin is None:
            raise ToolError('select the MiniMax M Plan API key region')
        endpoint = f'{origin}/v1/coding_plan/search'
        payload = {'q': query}
    else:
        endpoint = _STEPFUN_ENDPOINT
        payload = {'query': query}
    return Request(endpoint, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'), headers={
        'Accept': 'application/json',
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + credential,
    })


def _minimax_hit(hit):
    return {'url': hit.get('link'), 'title': hit.get('title'), 'content': hit.get('snippet'),
            'publishedDate': hit.get('date')}


def _stepfun_hit(hit):
    snippet, page = hit.get('snippet'), hit.get('content')
    return {'url': hit.get('url'), 'title': hit.get('title'),
            'content': snippet or page, 'raw_content': page,
            'position': hit.get('position'), 'indexedAt': hit.get('time')}


def parse_provider_results(provider, body):
    name = MINIMAX_STEP_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if isinstance(body, dict) and body.get('error'):
        raise ToolError(f'{name} returned a search error')
    if provider == 'minimax':
        if isinstance(body, dict) and 'base_resp' in body:
            status = body['base_resp']
            code = status.get('status_code') if isinstance(status, dict) else None
            if code != 0:
                # Do not include a provider message. It can contain request data.
                detail = {
                    1004: 'rejected the M Plan API key or region',
                    2038: 'requires real-name verification on the MiniMax platform',
                }.get(code if type(code) is int else None, 'returned a search error')
                raise ToolError(f'{name} {detail}')
        field, mapper = 'organic', _minimax_hit
    else:
        field, mapper = 'results', _stepfun_hit
    if not isinstance(body, dict) or not isinstance(hits := body.get(field), list):
        raise ToolError(f'{name} did not return a search results list')
    return normalize_results(hits, provider=provider, map_hit=mapper)


def search_metadata(provider, body):
    if provider != 'minimax' or not isinstance(body, dict):
        return {}
    if not isinstance(values := body.get('related_searches'), list):
        return {}
    queries = [item['query'] for item in values if isinstance(item, dict)
               and isinstance(item.get('query'), str) and item['query'].strip()]
    return {'related_searches': queries}
