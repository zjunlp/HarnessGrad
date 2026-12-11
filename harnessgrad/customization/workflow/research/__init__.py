"""Host-owned search, source acquisition, and scoped views of archived evidence."""
from __future__ import annotations

import json
from pathlib import Path
import shutil
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from ..contracts import ToolError, identifier, text
from ..store import atomic
from ..web_sources import ResearchSources, is_download_basename


SEARCH_URL_ENV = 'HG_CUSTOMIZATION_SEARCH_URL'
SEARCH_KEY_ENV = 'HG_CUSTOMIZATION_SEARCH_API_KEY'


def search_capability(env):
    return bool(env.get(SEARCH_URL_ENV, '').strip())


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _search_endpoint(raw, query):
    try:
        parsed = urlsplit(raw)
        if (parsed.scheme not in ('http', 'https') or not parsed.hostname
                or parsed.username is not None or parsed.password is not None or parsed.fragment):
            raise ValueError
        _ = parsed.port
    except ValueError:
        raise ToolError(f'{SEARCH_URL_ENV} must contain a valid SearXNG HTTP or HTTPS endpoint') from None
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

    def search(self, query):
        query = text(query, 'search query').strip()
        raw = self.env.get(SEARCH_URL_ENV, '').strip()
        if not raw:
            raise ToolError(f'web search is unavailable; set {SEARCH_URL_ENV} to a SearXNG endpoint')
        url = _search_endpoint(raw, query)
        headers = {'Accept': 'application/json'}
        if credential := self.env.get(SEARCH_KEY_ENV, '').strip():
            headers['Authorization'] = 'Bearer ' + credential
        opener = build_opener(ProxyHandler({}), _NoRedirect())
        try:
            with opener.open(Request(url, headers=headers), timeout=self.timeout) as response:
                body = json.load(response)
        except HTTPError as exc:
            raise ToolError(f'SearXNG returned HTTP {exc.code}') from None
        except (TimeoutError, URLError, OSError):
            raise ToolError('could not reach the configured SearXNG endpoint') from None
        except (ValueError, UnicodeError):
            raise ToolError('SearXNG did not return valid JSON; enable its JSON response format') from None
        return {'query': query, 'results': _search_results(body)}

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
