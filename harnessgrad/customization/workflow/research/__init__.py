"""Host-owned search, source acquisition, and scoped views of archived evidence."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from ..activity import _redact, _secret_pattern
from ..contracts import ToolError, identifier, text
from ..store import atomic
from ..web_sources import ResearchSources, is_download_basename
from . import minimax_step, providers, volcengine_baidu
from .config import SEARCH_KEY_ENV, active_search_config, search_label, searxng_url
from .config import (
    SEARCH_URL_ENV as SEARCH_URL_ENV,
    search_binding as search_binding,
    search_capability as search_capability,
    search_environment as search_environment,
    search_providers as search_providers,
    search_settings as search_settings,
)


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _search_endpoint(raw, query):
    parsed = searxng_url(raw)
    route = parsed.path.rstrip('/')
    if not route.endswith('/search'):
        route += '/search'
    params = [(key, value) for key, value in parse_qsl(parsed.query) if key not in ('q', 'format')]
    return urlunsplit((parsed.scheme, parsed.netloc, route, urlencode([*params, ('q', query), ('format', 'json')]), ''))


def _search_results(body):
    if not isinstance(body, dict) or not isinstance(body.get('results'), list):
        raise ToolError('SearXNG did not return a search results list')
    results = []
    seen = set()
    for hit in body['results']:
        if not isinstance(hit, dict) or not isinstance(hit.get('url'), str):
            continue
        url = hit['url']
        try:
            target = urlsplit(url)
            if target.scheme not in ('http', 'https') or not target.hostname or target.username or target.password:
                continue
        except ValueError:
            continue
        if url in seen:
            continue
        seen.add(url)
        results.append({key: value for key, value in hit.items() if key in
                        ('url', 'title', 'content', 'engine', 'engines', 'score', 'publishedDate')})
    return results


class Research:
    def __init__(self, run_root, *, env, policy=None, timeout, staging=None):
        self.archive = ResearchSources(run_root, policy)
        self.archive.staging = Path(staging) if staging is not None else None
        self.env = env
        self.timeout = timeout

    def search(self, query, *, search_service=None):
        query = text(query, 'search query').strip()
        config = active_search_config(self.env)
        if search_service is not None and search_service != config.binding():
            raise ToolError('the search service changed; submit a new search using the current configuration')
        provider = config.provider
        label = search_label(provider, config.engine)
        credential = self.env.get(SEARCH_KEY_ENV, '').strip()
        metadata = None
        if provider == 'searxng':
            headers = {'Accept': 'application/json'}
            if credential:
                headers['Authorization'] = 'Bearer ' + credential
            request = Request(_search_endpoint(config.url, query), headers=headers)
            parse = _search_results
        elif provider in ('aliyun', 'tencent'):
            from . import cloud_providers

            request = cloud_providers.make_provider_request(provider, query, credential=credential,
                                                            url=config.url, workspace=config.workspace)
            parse = lambda body: cloud_providers.parse_provider_results(provider, body)
        elif provider in minimax_step.MINIMAX_STEP_PROVIDER_NAMES:
            request = minimax_step.make_provider_request(provider, query, credential=credential, region=config.engine)
            parse = lambda body: minimax_step.parse_provider_results(provider, body)
            metadata = lambda body: minimax_step.search_metadata(provider, body)
        elif provider in volcengine_baidu.ADDITIONAL_PROVIDER_NAMES:
            request = volcengine_baidu.make_provider_request(provider, query, credential=credential, engine=config.engine)
            parse = lambda body: volcengine_baidu.parse_provider_results(provider, body, engine=config.engine)
        else:
            request = providers.make_provider_request(provider, query, credential=credential, engine=config.engine)
            parse = lambda body: providers.parse_provider_results(provider, body, engine=config.engine)
        opener = build_opener(ProxyHandler({}), _NoRedirect())
        try:
            with opener.open(request, timeout=self.timeout) as response:
                body = json.load(response)
        except HTTPError as exc:
            raise ToolError(f'{label} returned HTTP {exc.code}') from None
        except (TimeoutError, URLError, OSError):
            raise ToolError(f'could not reach the configured {label} endpoint') from None
        except (ValueError, UnicodeError):
            advice = '; enable its JSON response format' if provider == 'searxng' else ''
            raise ToolError(f'{label} did not return valid JSON{advice}') from None
        output = {'query': query, 'results': parse(body), 'provider': provider,
                  **({'engine': config.engine} if config.engine else {})}
        if metadata is not None:
            output.update(metadata(body))
        if secrets := _secret_pattern({SEARCH_KEY_ENV: credential}):
            return _redact(output, secrets)
        return output

    def fetch(self, url, *, use_proxy=False):
        source = self.archive.acquire(url, timeout=self.timeout, use_proxy=use_proxy)
        return {'source': source, 'result': self.describe(source)}

    def describe(self, source):
        artifact = source.get('artifact')
        if artifact is None:
            return {'source_id': source['id'], 'title': source['title'],
                    'path': f"/sources/{identifier(source['id'])}/content.txt", 'status': 'readable'}
        outline = self.archive.outline(artifact['id'])
        result = {**outline, 'source_id': source['id'], 'title': source.get('title', outline['title'])}
        if 'web' in source:
            result.update(url=source['web']['final_url'], network_route=source['web']['network_route'],
                          bytes=source['web']['bytes'])
        return result

    def read(self, source, locator=None, *, offset=0, length=None):
        if locator is None:
            return self.describe(source)
        artifact = source.get('artifact')
        if artifact is not None:
            return {**self.archive.read_section(artifact['id'], locator, offset=offset, length=length),
                    'source_id': source['id']}
        if (locator != 'content' or type(offset) is not int or offset < 0
                or (length is not None and (type(length) is not int or length <= 0))):
            raise ToolError('use locator content and a valid text range')
        content = source.get('text', '')
        end = len(content) if length is None else min(len(content), offset + length)
        excerpt = content[offset:end]
        return {'source_id': source['id'], 'locator': locator, 'offset': offset,
                'text': excerpt, 'next_offset': end if end < len(content) else None,
                'citation': {'locator': locator, 'offset': offset, 'length': len(excerpt)}}

    def project(self, source, directory):
        """Make a host-controlled read-only role projection, preserving archive IDs."""
        artifact = source.get('artifact')
        source_id = identifier(artifact['id'] if artifact is not None else source['id'])
        filename = artifact['filename'] if artifact is not None else 'content.txt'
        if not is_download_basename(filename):
            raise ToolError('source filename is unavailable')
        destination = Path(directory) / source_id
        destination.mkdir(parents=True, exist_ok=True, mode=0o700)
        path = destination / filename
        # Archive IDs are immutable. A corrected inline reference keeps its public ID.
        if artifact is not None and path.is_file():
            return f'/sources/{source_id}/{filename}'
        with tempfile.TemporaryDirectory(prefix='.source-view-', dir=destination) as directory:
            staged = Path(directory) / filename
            if artifact is not None:
                original = self.archive.original(artifact['id'])
                shutil.copyfile(original, staged)
            else:
                staged.write_text(source.get('text', ''), encoding='utf-8')
            staged.chmod(0o400)
            staged.replace(path)
        if artifact is not None and artifact['kind'] == 'html':
            atomic(destination / 'outline.json', self.describe(source))
        return f'/sources/{source_id}/{filename}'
