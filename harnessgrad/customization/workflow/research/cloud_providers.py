"""Alibaba OpenSearch and Tencent Yuanbao standalone search interfaces."""
from __future__ import annotations

import json
import re
from urllib.parse import quote, urlsplit
from urllib.request import Request

from ..contracts import ToolError
from .providers import normalize_results


CLOUD_PROVIDER_NAMES = {
    'aliyun': '阿里云 OpenSearch 联网搜索',
    'tencent': '腾讯云元宝搜索',
}

_ALIYUN_WORKSPACE_HOST = re.compile(
    r'(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+opensearch\.aliyuncs\.com'
)
_TENCENT_ENDPOINT = 'https://api.wsa.cloud.tencent.com/SearchPro'


def aliyun_endpoint(value):
    """Resolve the OpenSearch workspace access domain to an HTTPS origin."""
    message = '阿里云 OpenSearch requires an official HTTPS workspace endpoint'
    if not isinstance(value, str) or not (value := value.strip()):
        raise ToolError(message)
    if any(char.isspace() or ord(char) <= 31 for char in value) or any(char in value for char in '?#'):
        raise ToolError(message)
    try:
        parsed = urlsplit(value if '://' in value else f'https://{value}')
        host = parsed.hostname
        valid = (parsed.scheme == 'https' and host is not None and _ALIYUN_WORKSPACE_HOST.fullmatch(host)
                 and parsed.username is None and parsed.password is None and parsed.port in (None, 443)
                 and parsed.path in ('', '/'))
    except ValueError:
        valid = False
    if not valid:
        raise ToolError(message)
    return f'https://{host}'


def aliyun_workspace(value):
    """Validate one workspace name before encoding it as a path segment."""
    if (not isinstance(value, str) or not (value := value.strip()) or value in ('.', '..')
            or any(char in '/\\%' or ord(char) < 32 or ord(char) == 127 for char in value)):
        raise ToolError('阿里云 OpenSearch requires a valid workspace name')
    return value


def make_provider_request(provider, query, *, credential, url=None, workspace=None):
    name = CLOUD_PROVIDER_NAMES.get(provider)
    if name is None:
        raise ToolError('unsupported web search provider')
    if not isinstance(credential, str) or not credential:
        raise ToolError(f'{name} requires an API key')
    if any(not '!' <= char <= '~' for char in credential):
        raise ToolError(f'{name} API key contains invalid characters')
    if provider == 'aliyun':
        workspace_path = quote(aliyun_workspace(workspace), safe='')
        endpoint = f'{aliyun_endpoint(url)}/v3/openapi/workspaces/{workspace_path}/web-search/ops-web-search-001'
        payload = {'query': query}
    else:
        endpoint = _TENCENT_ENDPOINT
        payload = {'Query': query}
    return Request(endpoint, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'), headers={
        'Accept': 'application/json',
        'Content-Type': 'application/json; charset=UTF-8',
        'Authorization': 'Bearer ' + credential,
    })


def _aliyun_hit(hit):
    snippet = hit.get('snippet')
    content = hit.get('content')
    metadata = hit.get('meta_info')
    return {
        'url': hit.get('link'),
        'title': hit.get('title'),
        'content': snippet or content,
        'raw_content': content if snippet and content != snippet else None,
        'publishedDate': metadata.get('publishedTime') if isinstance(metadata, dict) else None,
    }


def _tencent_hit(hit):
    return {
        **{key: hit[key] for key in ('url', 'title', 'site', 'score', 'authority_level',
                                    'favicon', 'pics', 'images', 'deeplinks') if key in hit},
        'content': hit.get('content') or hit.get('passage'),
        'snippet': hit.get('passage'),
        'publishedDate': hit.get('date'),
    }


def _parse_tencent(body):
    response = body.get('Response') if isinstance(body, dict) else None
    if isinstance(response, dict) and 'Error' in response:
        error = response['Error']
        code = error.get('Code') if isinstance(error, dict) else None
        # Only include fixed messages. Provider error text can echo the request.
        detail = {
            'UnauthorizedOperation': 'rejected the API key',
            'ResourceNotFound': 'search service is not enabled for this account',
            'ResourceUnavailable': 'search service is unavailable for this account',
            'RequestLimitExceeded': 'search rate limit exceeded',
            'InvalidParameter': 'rejected the search parameters',
        }.get(code if isinstance(code, str) else None, 'returned a search error')
        raise ToolError(f"{CLOUD_PROVIDER_NAMES['tencent']} {detail}")
    if not isinstance(response, dict) or not isinstance(pages := response.get('Pages'), list):
        raise ToolError(f"{CLOUD_PROVIDER_NAMES['tencent']} did not return a search results list")
    hits = []
    for page in pages:
        if isinstance(page, str):
            try:
                page = json.loads(page)
            except ValueError:
                continue
        if isinstance(page, dict):
            hits.append(page)
    if pages and not hits:
        raise ToolError(f"{CLOUD_PROVIDER_NAMES['tencent']} did not return readable search results")
    return normalize_results(hits, provider='tencent', map_hit=_tencent_hit)


def parse_provider_results(provider, body):
    if provider == 'tencent':
        return _parse_tencent(body)
    if provider != 'aliyun':
        raise ToolError('unsupported web search provider')
    name = CLOUD_PROVIDER_NAMES['aliyun']
    if isinstance(body, dict) and body.get('code'):
        raise ToolError(f'{name} rejected the search request')
    result = body.get('result') if isinstance(body, dict) else None
    if not isinstance(result, dict) or not isinstance(hits := result.get('search_result'), list):
        raise ToolError(f'{name} did not return a search results list')
    return normalize_results(hits, provider=provider, map_hit=_aliyun_hit)
