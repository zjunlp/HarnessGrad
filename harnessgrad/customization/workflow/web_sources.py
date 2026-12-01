"""Task-scoped research over the platform web gateway."""
from __future__ import annotations

from hashlib import sha256
import html
from http.client import HTTPException
import re
from urllib.parse import unquote, urlsplit

from eval.service.web_gateway import ProviderError, WebGateway, fetch_page

from .contracts import digest, positive_int, text

MAX_QUERIES = 4
RESULTS_PER_QUERY = 10
MAX_SOURCE_BYTES = 2 * 1024 * 1024
MAX_EXCERPT_CHARS = 24000


def _host(value):
    return value.rstrip('.').encode('idna').decode('ascii').lower()


def configuration(raw):
    allowed = {'public_topic', 'allowed_domains', 'excluded_terms', 'max_pages'}
    if not isinstance(raw, dict) or set(raw) - allowed:
        raise ValueError('invalid web_research configuration')
    topic = text(raw.get('public_topic'), 'web_research public_topic').strip()
    domains = raw.get('allowed_domains', [])
    if not isinstance(domains, list) or any(not isinstance(item, str) for item in domains):
        raise ValueError('web_research allowed_domains must be a list of hostnames')
    domains = sorted({_host(item) for item in domains})
    if any(not re.fullmatch(r'[a-z0-9-]+(\.[a-z0-9-]+)*', item) for item in domains):
        raise ValueError('web_research allowed_domains must contain hostnames only')
    exclusions = raw.get('excluded_terms', [])
    if not isinstance(exclusions, list):
        raise ValueError('web_research excluded_terms must be a list')
    exclusions = sorted({' '.join(text(item, 'excluded search term').casefold().split()) for item in exclusions})
    pages = positive_int(raw.get('max_pages', 4), 'web_research max_pages')
    if pages > MAX_QUERIES * RESULTS_PER_QUERY:
        raise ValueError('web_research max_pages exceeds the number of search results available per job')
    if _excluded(exclusions, topic):
        raise ValueError('web_research public_topic contains an excluded term')
    return {'public_topic': topic, 'allowed_domains': domains, 'excluded_terms': exclusions, 'max_pages': pages}


def _excluded(terms, *values):
    content = ' '.join(' '.join(unquote(value).casefold().split()) for value in values)
    return any(term in content for term in terms)


def _admit_url(url, policy):
    if any(ord(c) <= 32 or ord(c) == 127 for c in url) or '\\' in url:
        raise ValueError('invalid research URL')
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError('source URL must be public HTTPS without credentials')
    # Validate the explicit port before handing the URL to the transport.
    if parsed.port == 0:
        raise ValueError('invalid research URL port')
    domains = policy.get('allowed_domains', ())
    host = _host(parsed.hostname)
    if domains and not any(host == domain or host.endswith('.' + domain) for domain in domains):
        raise ValueError('source hostname is outside the approved domains')
    if _excluded(policy.get('excluded_terms', ()), url):
        raise ValueError('source URL matches an excluded term')


def load(source, *, timeout, policy=None, excerpt_limit=None, fetch=None):
    """Read a textual source with the gateway's public-target and per-hop checks."""
    policy = {} if policy is None else policy
    url = source['url']
    fetch = fetch_page if fetch is None else fetch
    page = fetch(url, admit=lambda target: _admit_url(target, policy), timeout=timeout,
                 max_bytes=MAX_SOURCE_BYTES)
    if not 200 <= page.status < 300:
        raise ValueError(f'web source returned HTTP {page.status}')
    media_type = page.content_type.partition(';')[0].strip().lower()
    if media_type and not (media_type.startswith('text/') or
                           media_type in ('application/json', 'application/xhtml+xml', 'application/xml')):
        raise ValueError('web source must contain a supported text media type')
    raw = page.body.decode('utf-8')
    if media_type in ('', 'text/html', 'application/xhtml+xml'):
        cleaned = re.sub(r'<(script|style)\b[^>]*>.*?</\1>', '', raw, flags=re.S | re.I)
        content = html.unescape(re.sub(r'<[^>]+>', ' ', cleaned))
    else:
        content = raw
    if _excluded(policy.get('excluded_terms', ()), source.get('title', ''), raw, content):
        raise ValueError('source text matches an excluded term')
    text(content, 'source content')
    excerpt = excerpt_limit is not None and len(content) > excerpt_limit
    if excerpt:
        content = content[:excerpt_limit]
    return {'id': source['id'], 'title': source.get('title', source['id']),
            'text': content, 'sha256': digest(content), 'origin': url,
            'web': {'final_url': page.url, 'redirects': list(page.redirects), 'status': page.status,
                    'content_type': media_type, 'body_sha256': sha256(page.body).hexdigest(),
                    'excerpt': excerpt}}


def _queries(reply, policy):
    values = reply.get('queries') if isinstance(reply, dict) and set(reply) == {'queries'} else None
    if not isinstance(values, list) or not 1 <= len(values) <= MAX_QUERIES:
        raise ValueError('web query planner must return between one and four queries')
    queries = []
    for value in values:
        query = text(value, 'web query').strip()
        if len(query) > 400 or any(ord(c) < 32 or ord(c) == 127 for c in query):
            raise ValueError('web queries must be single-line search phrases of at most 400 characters')
        if _excluded(policy['excluded_terms'], query):
            raise ValueError('web query matches an excluded term')
        if query not in queries:
            queries.append(query)
    return queries


def _search(gateway, queries, policy, known_urls, progress):
    results = {}
    for index, query in enumerate(queries):
        progress({'phase': 'search', 'completed': index, 'total': len(queries)})
        for row in gateway.search_request(query, RESULTS_PER_QUERY)['results']:
            url = row['url'].partition('#')[0]
            title, snippet = row['title'], row.get('snippet') or ''
            try:
                _admit_url(url, policy)
            except ValueError:
                continue
            if url in known_urls or url in results or _excluded(policy['excluded_terms'], title, snippet):
                continue
            results[url] = {'id': 'result-' + str(len(results) + 1), 'url': url,
                            'title': title[:400], 'snippet': snippet[:800], 'query': query}
    return {row['id']: row for row in results.values()}


def _selection(reply, matches, limit):
    values = reply.get('ids') if isinstance(reply, dict) and set(reply) == {'ids'} else None
    if (not isinstance(values, list) or len(values) > limit
            or any(not isinstance(item, str) or item not in matches for item in values)
            or len(set(values)) != len(values)):
        raise ValueError('web result selector must return distinct supplied result IDs within max_pages')
    return [matches[item] for item in values]


def discover(policy, *, timeout, record_path, known_urls, invoke, progress=lambda _: None):
    # Calls start fresh and never receive the task goal, private records, other
    # role history, filesystem paths, or the Model/Actor's evaluation protocol.
    context = {'public_topic': policy['public_topic'], 'allowed_domains': policy['allowed_domains']}
    gateway = WebGateway(record_path=record_path)
    try:
        if gateway.search == 'none':
            raise ValueError('web_research requires a configured search provider')
        progress({'phase': 'query'})
        query_reply = invoke('web_query', {**context, 'max_queries': MAX_QUERIES}, timeout=timeout)
        queries = _queries(query_reply['reply'], policy)
        provider = gateway.search
        try:
            matches = _search(gateway, queries, policy, set(known_urls), progress)
        except ProviderError:
            raise ValueError('web search provider failed; see the private web request record') from None
    finally:
        # Only provider operations are used. No HTTP listener is started.
        gateway.server.server_close()
    selection_reply = None
    selected = []
    if matches:
        progress({'phase': 'select', 'hits': len(matches)})
        selection_reply = invoke('web_select', {**context, 'results': list(matches.values()),
                                               'max_pages': policy['max_pages']}, timeout=timeout)
        selected = _selection(selection_reply['reply'], matches, policy['max_pages'])
    sources, failures = [], []
    seen = set(known_urls)
    for index, row in enumerate(selected):
        progress({'phase': 'fetch', 'completed': index, 'total': len(selected)})
        url = row['url']
        request = {'id': 'web-' + digest(url)[:20], 'url': url, 'title': row['title'] or url}
        try:
            source = load(request, timeout=timeout, policy=policy, excerpt_limit=MAX_EXCERPT_CHARS)
        except (OSError, ValueError, HTTPException, ProviderError) as exc:
            # A rejected URL, provider body, or rejected page never enters role contexts.
            failures.append({'result_id': row['id'], 'error_type': type(exc).__name__, 'reason': str(exc)})
            continue
        final_url = source['web']['final_url']
        if final_url in seen:
            continue
        seen.add(final_url)
        source['id'] = 'web-' + digest(final_url)[:20]
        source['web'].update(query=row['query'], search_provider=provider)
        sources.append(source)
    usage = [result.get('usage', {}) for result in (query_reply, selection_reply) if result is not None]
    return {'sources': sources, 'web_research': {'provider': provider, 'queries': queries,
            'hit_count': len(matches), 'selected_count': len(selected), 'failures': failures},
            'usage': {key: sum(item.get(key, 0) for item in usage)
                      for key in ('logical_calls', 'transport_attempts')} |
                     {'calls': [call for item in usage for call in item.get('calls', [])]}}
