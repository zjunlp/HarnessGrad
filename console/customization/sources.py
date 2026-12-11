"""Read-only operator views of registered customization research and citations."""

from collections import defaultdict
from datetime import datetime
from io import TextIOWrapper
import json
from pathlib import Path, PureWindowsPath
import re
from urllib.parse import urlsplit, urlunsplit

from harnessgrad.customization.workflow.research.config import search_label
from harnessgrad.customization.workflow.source_evidence import related_sources
from harnessgrad.customization.workflow.web_sources import is_download_basename

from .records import block, link, pair, read_json, row, safe_open, table

_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}')
_ARCHIVE_ID = re.compile(r'(?:web|source)-[0-9a-f]{32}')
_SECTION = re.compile(r'section-[1-9][0-9]*')
_CONTROLS = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]')
_RESERVED = {'record.json', 'document', '.document.lock', '.case-input.json', '.case-input.lock'}
_RESEARCH = {'search', 'fetch', 'reference'}
# The same text display budget used by the Console's file panel.
_PREVIEW_BYTES = 200_000
_PREVIEW_LINES = 1_200
_FILE_UNAVAILABLE = pair('已登记的文件预览暂不可读。', 'The registered file preview is unavailable.')
_BINARY = pair('此文件没有文本预览。', 'This file has no text preview.')
_PREVIEW = pair('只读文本预览', 'Read-only text preview')
_STATUS = {
    'acquired': pair('已取得', 'Acquired'),
    'completed': pair('已完成', 'Completed'),
    'failed': pair('失败', 'Failed'),
    'paused': pair('已暂停', 'Paused'),
    'queued': pair('排队中', 'Queued'),
    'reused': pair('已复用', 'Reused'),
    'running': pair('进行中', 'Running'),
    'started': pair('已开始', 'Started'),
    'progress': pair('进行中', 'In progress'),
    'superseded': pair('已替换', 'Superseded'),
    'timeout': pair('超时', 'Timed out'),
    'interrupted': pair('已中断', 'Interrupted'),
}
_ROUTES = {'direct': pair('直连', 'Direct'), 'proxy': pair('代理', 'Proxy')}
_NETWORK_PHASES = {
    'web_dns': pair('解析域名', 'DNS lookup'),
    'web_connect': pair('连接', 'Connect'),
    'web_proxy': pair('连接代理', 'Proxy connection'),
    'web_tls': pair('TLS 握手', 'TLS handshake'),
    'web_response': pair('响应', 'Response'),
    'web_download': pair('传输正文', 'Download'),
    'web_archive': pair('归档', 'Archive'),
    'web_fetch': pair('抓取', 'Fetch'),
    'policy': pair('网址检查', 'URL policy check'),
    'archive_lock': pair('等候归档锁', 'Waiting for archive lock'),
    'request': pair('发送请求', 'Request'),
    'redirect': pair('重定向', 'Redirect'),
    'cache': pair('复用归档', 'Archive cache'),
    'save': pair('保存文件', 'Save'),
    'outline': pair('提取正文', 'Extract text'),
}


def _id(value):
    return isinstance(value, str) and _ID.fullmatch(value) is not None


def _text(value):
    return value if isinstance(value, str) and value.strip() else None


def _url(value, *, match=False):
    if not isinstance(value, str) or any(c.isspace() or ord(c) < 32 or c == '\\' for c in value):
        return None
    try:
        parts = urlsplit(value)
        if (parts.scheme not in ('http', 'https') or not parts.hostname
                or parts.username is not None or parts.password is not None):
            return None
        port = parts.port
        host = parts.hostname
        if ':' in host:
            host = f'[{host}]'
        default = 443 if parts.scheme == 'https' else 80
        authority = f'{host}:{port}' if port not in (None, default) else host
        return urlunsplit((parts.scheme, authority, parts.path or '/', parts.query if match else '', ''))
    except ValueError:
        return None


def _basename(value):
    return value if is_download_basename(value) else None


def _filename(declaration):
    if path := _text(declaration.get('path')):
        return _basename(PureWindowsPath(path).name)
    return None


def _title(value):
    if title := _text(value):
        if title.lower().startswith(('http://', 'https://', 'file://')):
            return _url(title)
        if Path(title).is_absolute() or PureWindowsPath(title).is_absolute():
            return _basename(PureWindowsPath(title).name)
        return title
    return None


def _start(job):
    return job.get('created_at', job.get('started_at'))


def _seconds(job):
    start, end = job.get('started_at'), job.get('finished_at')
    if type(start) in (float, int) and type(end) in (float, int) and end >= start:
        return round(end - start, 3)
    return None


def _object_file(root, path):
    value = read_json(root, path)
    if not isinstance(value, dict):
        raise ValueError('expected archived source metadata')
    return value


def _fetched(web):
    try:
        return datetime.fromisoformat(web.get('fetched_at', '')).timestamp()
    except (ValueError, TypeError, OverflowError, OSError):
        return None


def _hits(job):
    values = (job.get('result') or {}).get('results')
    return [hit for hit in values if isinstance(hit, dict)] if isinstance(values, list) else []


def _request(job):
    arguments = job.get('inputs') or {}
    return (arguments.get('source') or {}).get('url') if job['kind'] == 'reference' else arguments.get('url')


def _parent(job, work):
    parent = job.get('parent')
    return (work.get(parent) or {}).get('kind') if parent != 'main' else 'main'


def _append(links, section, record_id, label):
    if record_id:
        links.setdefault((section, record_id), link(section, record_id, label))


def _case_citations(state):
    """Index direct and derived references without loading case artifacts."""
    drafts = state.get('drafts', {})
    for case_id, draft in drafts.items():
        if _id(case_id):
            revision = draft.get('revision')
            target = f'{case_id}@{revision}' if type(revision) is int and revision > 0 else case_id
            yield case_id, target, revision, draft.get('row', {}), draft.get('source_versions', {})
    for case_id, history in state.get('draft_history', {}).items():
        if _id(case_id):
            latest = drafts.get(case_id, {})
            for draft in history:
                revision = draft.get('revision')
                if type(revision) is int and revision > 0 and revision != latest.get('revision'):
                    yield case_id, f'{case_id}@{revision}', revision, draft, draft.get('source_versions', {})
    for cases in state.get('dataset', {}).values():
        for case in cases:
            case_id = case.get('id')
            if _id(case_id) and case_id not in drafts:
                yield case_id, case_id, None, case, {}


def job_reference(state, job_id):
    """Avoid ambiguity when a user source ID happens to equal a job ID."""
    for collection in (state.get('sources', ()), state.get('config', {}).get('sources', ()),
                       state.get('added_references', ())):
        if any(entry.get('id') == job_id for entry in collection):
            return 'job@' + job_id
    return job_id


class _Library:
    def __init__(self, state):
        config = state.get('config', {})
        declarations = (*config.get('sources', ()), *state.get('added_references', ()))
        replacements = state.get('reference_replacements', {})
        self.references = {item['id']: replacements.get(item['id'], item)
                           for item in declarations if _id(item.get('id'))}
        self.failures = {item.get('id'): item for item in state.get('source_failures', ())}
        self.sources = {source['id']: source for source in state.get('sources', ()) if _id(source.get('id'))}
        self.work = state.get('work', {})
        self.jobs = {job_id: info for job_id, info in self.work.items()
                     if _id(job_id) and info.get('kind') in _RESEARCH}
        self.record_ids = {('job@' + job_id if job_id in self.sources or job_id in self.references else job_id): job_id
                           for job_id in self.jobs}
        self.job_ids = {job: record for record, job in self.record_ids.items()}
        self.by_source = defaultdict(dict)
        self.attempts = defaultdict(dict)
        self.searches = defaultdict(dict)
        self.acquired = defaultdict(dict)
        self.last_acquired_attempt = {}
        self.derived = defaultdict(dict)
        self.citations = defaultdict(list)
        for sid, source in self.sources.items():
            for url in self.source_urls(sid):
                self.acquired[url][sid] = None
            for origin in (source.get('provenance') or {}).get('source_ids', ()):
                self.derived[origin][sid] = None
        for job_id, job in self.jobs.items():
            if job['kind'] == 'search':
                for hit in _hits(job):
                    if url := _url(hit.get('url'), match=True):
                        self.searches[url][job_id] = None
                continue
            url = _url(_request(job), match=True)
            if url:
                self.attempts[url][job_id] = None
            result = (job.get('result') or {}).get('source_id')
            declaration = (job.get('inputs') or {}).get('source') or {}
            if sid := result or declaration.get('id'):
                self.by_source[sid][job_id] = None
            if url and self.acquired_source(job):
                started = job.get('started_at')
                if type(started) in (float, int) and started >= self.last_acquired_attempt.get(url, 0):
                    self.last_acquired_attempt[url] = started
                # A reference alias can be reassigned. Only associate its current request.
                if job['kind'] == 'fetch' or url in self.source_urls(result):
                    self.acquired[url][result] = None
        for case_id, target, revision, case, versions in _case_citations(state):
            direct = dict.fromkeys(case.get('sources', ()))
            locations = case.get('source_locations', {})
            inputs = (case.get('case') or {}).get('inputs', ())
            for sid in related_sources(direct, self.sources):
                source = self.sources[sid]
                version = (source.get('artifact') or {}).get('id') or source.get('sha256')
                if sid in versions and version and versions[sid] != version:
                    continue
                positions = locations.get(sid, ())
                uses = tuple(item.get('path') for item in inputs if item.get('source') == sid)
                self.citations[sid].append((case_id, target, revision, sid in direct, positions, uses))

    def source_urls(self, sid):
        source = self.sources[sid]
        web = source.get('web') or {}
        return tuple(dict.fromkeys(
            url for value in (source.get('origin'), web.get('final_url'), *web.get('redirects', ()))
            if (url := _url(value, match=True))
        ))

    def attempts_for(self, sid):
        attempts = dict(self.by_source[sid])
        for url in self.source_urls(sid):
            attempts.update(self.attempts[url])
        return sorted(attempts, key=lambda job_id: _start(self.jobs[job_id]) or 0)

    def acquired_source(self, job):
        result = (job.get('result') or {}).get('source_id')
        if job['kind'] == 'search' or job.get('status') != 'completed' or result not in self.sources:
            return None
        if job['kind'] == 'reference':
            original = (job.get('inputs') or {}).get('source') or {}
            current = self.references.get(result, original)
            if any(original.get(field) != current.get(field) for field in ('url', 'path', 'text')):
                return None
        return result

    def query(self, job):
        return (_text((job.get('inputs') or {}).get('query'))
                or _text((job.get('result') or {}).get('query')))

    def filename(self, sid):
        source = self.sources[sid]
        artifact = source.get('artifact') or {}
        if artifact:
            return _basename(artifact.get('filename'))
        if filename := _filename(self.references.get(sid, {})):
            return filename
        origin = source.get('origin')
        if isinstance(origin, str) and (Path(origin).is_absolute() or PureWindowsPath(origin).is_absolute()):
            return _filename({'path': origin})
        return None

    def title(self, sid):
        title = _title(self.sources[sid].get('title'))
        if title and title != sid and not _url(title):
            return title
        return self.filename(sid) or title or sid

    def source_row(self, sid, *, links=None, blocks=None):
        source = self.sources[sid]
        web = source.get('web') or {}
        provenance = source.get('provenance') or {}
        url = _url(web.get('final_url')) or _url(source.get('origin'))
        host = urlsplit(url).hostname if url else None
        if sid in self.references or source.get('text_from') == 'goal':
            kind = 'reference'
        elif provenance:
            kind = 'analysis'
        else:
            kind = 'fetch'
        count = len({case_id for case_id, *_ in self.citations[sid]})
        completed = [job for job in self.by_source[sid] if self.jobs[job].get('status') == 'completed']
        at = _fetched(web) or max((self.jobs[job].get('finished_at') or _start(self.jobs[job]) or 0
                                   for job in completed), default=None)
        count_label = f'{count} citing case' + ('s' if count != 1 else '')
        return row(sid, self.title(sid), subtitle=host or self.filename(sid),
                   tag=pair(f'引用题目 {count} 道', count_label),
                   at=at, status='acquired', kind=kind, purpose='cited' if count else None,
                   links=links, blocks=blocks)

    def job_row(self, job_id, *, links=None, blocks=None):
        job = self.jobs[job_id]
        kind = job['kind']
        arguments = job.get('inputs') or {}
        if kind == 'search':
            title = self.query(job) or pair('网页搜索', 'Web search')
            hits = _hits(job)
            if 'result' in job:
                acquired = sum(bool(self.acquired.get(_url(hit.get('url'), match=True))) for hit in hits)
                tag = pair(f'{len(hits)} 条命中，{acquired} 条已取得原文',
                           f'{len(hits)} results, {acquired} with acquired sources')
            else:
                tag = None
            binding = arguments.get('search_service') or job.get('result') or {}
            subtitle = search_label(binding.get('provider'), binding.get('engine'))
        else:
            declaration = arguments.get('source') or {}
            requested = _request(job)
            url = _url(requested)
            subtitle = urlsplit(url).hostname if url else None
            fallback = (pair('资料抓取', 'Source fetch') if kind == 'fetch'
                        else pair('用户资料', 'User reference'))
            title = (_title(declaration.get('title')) or _filename(declaration)
                     or url or declaration.get('id') or fallback)
            tag = _ROUTES.get('proxy' if arguments.get('use_proxy') is True else 'direct') if url else None
            finished = job.get('finished_at')
            later = self.last_acquired_attempt.get(_url(requested, match=True))
            if (tag and job.get('status') == 'failed' and type(finished) in (float, int)
                    and later is not None and later >= finished):
                tag = pair(f"{tag['zh']} · 后续已取得", f"{tag['en']} · Later acquired")
        return row(self.job_ids[job_id], title, status=job.get('status'), subtitle=subtitle,
                   at=_start(job), kind=kind, tag=tag, role=_parent(job, self.work), links=links, blocks=blocks)

    def reference_row(self, sid, *, links=None, blocks=None):
        source = self.references[sid]
        filename, url = _filename(source), _url(source.get('url'))
        return row(sid, _title(source.get('title')) or filename or url or sid,
                   status='failed' if sid in self.failures else 'queued', kind='reference',
                   subtitle=urlsplit(url).hostname if url else filename, links=links, blocks=blocks)


def rows(run: Path, state: dict):
    library = _Library(state)
    for sid in library.sources:
        yield library.source_row(sid)
    for job_id, job in library.jobs.items():
        if not library.acquired_source(job):
            yield library.job_row(job_id)
    for sid in library.references:
        if sid not in library.sources and not library.by_source[sid]:
            yield library.reference_row(sid)


def _attempt_details(run, library, ids):
    if not ids:
        return []
    from harnessgrad.customization.workflow import timeline

    result = []
    attempts = []
    for job_id in ids:
        job = library.jobs[job_id]
        source_id = library.acquired_source(job)
        route = (job.get('result') or {}).get('network_route')
        if route is None and _request(job):
            route = 'proxy' if (job.get('inputs') or {}).get('use_proxy') is True else 'direct'
        attempts.append([
            link('activity', job_id, job_id), _url(_request(job)), _ROUTES.get(route),
            _STATUS.get(job.get('status'), job.get('status')), _seconds(job),
            link('sources', source_id, source_id) if source_id else None, _text(job.get('error')),
        ])
    result.append(table(pair('抓取与载入尝试', 'Fetch and load attempts'),
                        [pair('作业', 'Job'), pair('请求地址', 'Requested URL'), pair('连接方式', 'Route'),
                         pair('状态', 'Status'), pair('秒', 'Seconds'), pair('取得资料', 'Acquired source'),
                         pair('错误', 'Error')], attempts))
    selected = set(ids)
    network = []
    for event in timeline.events(run):
        job_id = event.get('job')
        name = event.get('event')
        if job_id not in selected or name not in _NETWORK_PHASES:
            continue
        details = event.get('fields', {})
        received, total = details.get('bytes_received'), details.get('bytes_total')
        network.append([
            link('activity', job_id, job_id), _NETWORK_PHASES.get(details.get('phase'), _NETWORK_PHASES[name]),
            _STATUS.get(event.get('status'), event.get('status')), _url(details.get('url')),
            _ROUTES.get(details.get('route')), details.get('status_code'), details.get('elapsed_s'),
            received, total, details.get('code') or details.get('error_type'),
        ])
    if network:
        result.append(table(pair('连接与归档记录', 'Network and archive events'),
                            [pair('作业', 'Job'), pair('阶段', 'Phase'), pair('状态', 'Status'),
                             pair('网址', 'URL'), pair('连接方式', 'Route'), 'HTTP', pair('秒', 'Seconds'),
                             pair('已接收字节', 'Bytes received'), pair('总字节数', 'Total bytes'),
                             pair('错误代码', 'Error code')], list(reversed(network))))
    return result


def _search_detail(library, job_id):
    job = library.jobs[job_id]
    links = {}
    _append(links, 'activity', job_id, pair('搜索作业', 'Search job'))
    blocks = []
    if query := library.query(job):
        blocks.append(block(pair('查询词', 'Query'), query))
    if error := _text(job.get('error')):
        blocks.append(block(pair('错误', 'Error'), error))
    results = []
    for hit in _hits(job):
        raw = hit.get('url')
        key = _url(raw, match=True)
        url = _url(raw)
        acquired = library.acquired.get(key, {})
        attempts = library.attempts.get(key, {})
        for sid in acquired:
            _append(links, 'sources', sid, library.title(sid))
        for other in attempts:
            if not library.acquired_source(library.jobs[other]):
                _append(links, 'sources', library.job_ids[other], pair('抓取尝试', 'Fetch attempt'))
        found = next(iter(acquired), None)
        results.append([_title(hit.get('title')) or url, url, _text(hit.get('content')),
                        len(attempts), len(acquired),
                        link('sources', found, library.title(found)) if found else None])
    if 'result' in job:
        blocks.append(table(pair('搜索命中', 'Search results'),
                            [pair('标题', 'Title'), pair('网址', 'URL'), pair('摘要', 'Snippet'),
                             pair('抓取尝试', 'Fetch attempts'), pair('已取得原文', 'Acquired sources'),
                             pair('归档资料', 'Archived source')], results))
    return library.job_row(job_id, links=list(links.values()), blocks=blocks)


def _fetch_detail(run, library, job_id):
    job = library.jobs[job_id]
    links = {}
    _append(links, 'activity', job_id, pair('抓取或载入作业', 'Fetch or load job'))
    declaration = (job.get('inputs') or {}).get('source') or {}
    key = _url(_request(job), match=True)
    attempts = dict(library.attempts.get(key, {}))
    attempts.update(library.by_source.get(declaration.get('id'), {}))
    attempts[job_id] = None
    for search in library.searches.get(key, {}):
        _append(links, 'sources', library.job_ids[search], library.query(library.jobs[search])
                or pair('相关搜索', 'Related search'))
    for other in attempts:
        if other == job_id:
            continue
        if sid := library.acquired_source(library.jobs[other]):
            _append(links, 'sources', sid, library.title(sid))
        else:
            _append(links, 'sources', library.job_ids[other], pair('其他尝试', 'Other attempt'))
    if prior := job.get('retry_of'):
        _append(links, 'sources', library.job_ids.get(prior), pair('前一次尝试', 'Previous attempt'))
    ids = sorted(attempts, key=lambda item: _start(library.jobs[item]) or 0)
    return library.job_row(job_id, links=list(links.values()), blocks=_attempt_details(run, library, ids))


def _preview_version(source):
    value = (source.get('artifact') or {}).get('id') or source.get('sha256')
    return value if _id(value) else 'current'


def _preview_id(source, locator, page):
    return f"{source['id']}@preview@{_preview_version(source)}@{locator}@{page}"


def _page_text(read, requested):
    """Read one page in the same character and newline view used by citations."""
    # One Unicode character can take up to four UTF-8 bytes in the panel.
    budget = max(1, _PREVIEW_BYTES // 4)
    pending = ''
    for page in range(1, requested + 1):
        text = pending + read(budget + 1 - len(pending))
        if not text and page > 1:
            return None, False
        lines = text[:budget].split('\n', _PREVIEW_LINES)
        if len(lines) > _PREVIEW_LINES:
            end = sum(len(line) + 1 for line in lines[:-1])
        elif len(text) > budget:
            end = text.rfind('\n', 0, budget) + 1 or budget
        else:
            end = len(text)
        pending = text[end:]
        if page == requested:
            return text[:end], bool(pending)
        if not pending:
            return None, False


def _page_links(links, source, locator, page, more):
    if page > 1:
        _append(links, 'sources', _preview_id(source, locator, page - 1), pair('上一页正文', 'Previous text page'))
    if more:
        _append(links, 'sources', _preview_id(source, locator, page + 1), pair('下一页正文', 'Next text page'))


def _page_file(archive, path, encoding, page):
    with safe_open(archive, path) as stream, TextIOWrapper(stream, encoding=encoding) as text:
        return _page_text(text.read, page)


def _inline_preview(source, text, locator, page, links, label=_PREVIEW):
    if not isinstance(text, str):
        return [], {}
    cursor = 0

    def read(size):
        nonlocal cursor
        part = text[cursor:cursor + size]
        cursor += len(part)
        return part

    body, more = _page_text(read, page)
    if body is None:
        return [block(label, _FILE_UNAVAILABLE)], {}
    _page_links(links, source, locator, page, more)
    if _CONTROLS.search(body):
        return [block(label, _BINARY)], {}
    return [block(label, body, code=True)], {locator: body}


def _registered_preview(archive, source, artifact, locator, page, links):
    """Read pages only from files named by a registered source and the host's index."""
    archive_id = artifact.get('id')
    filename = artifact.get('filename')
    if not (isinstance(archive_id, str) and _ARCHIVE_ID.fullmatch(archive_id)
            and _basename(filename) and filename not in _RESERVED):
        return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}
    directory = Path(archive_id)
    try:
        registered = _object_file(archive, directory / 'record.json')
        archived = registered.get('artifact') or {}
        kind = artifact.get('kind')
        if (not isinstance(archived, dict) or registered.get('id') != archive_id or archived.get('id') != archive_id
                or archived.get('filename') != filename or archived.get('kind') != kind
                or archived.get('encoding') != artifact.get('encoding')):
            return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}
        if locator == 'extract':
            return _inline_preview(source, source.get('text'), locator, page, links,
                                   pair('已保存的文本摘录', 'Saved text extract'))
        if kind == 'html':
            return _document_preview(archive, directory, source, locator, page, links)
        if kind not in ('text', 'json'):
            return [block(_PREVIEW, _BINARY)], {}
        encoding = artifact.get('encoding') or 'utf-8'
        if locator not in (None, 'content') or not isinstance(encoding, str):
            return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}
        body, more = _page_file(archive, directory / filename, encoding, page)
        if body is None:
            return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}
        _page_links(links, source, 'content', page, more)
        if _CONTROLS.search(body):
            return [block(_PREVIEW, _BINARY)], {}
        return [block(_PREVIEW, body, code=True)], {'content': body}
    except (ValueError, OSError, LookupError):
        # A configured web reference may retain a text extract in state.
        if locator in (None, 'extract') and isinstance(source.get('text'), str):
            return _inline_preview(source, source['text'], 'extract', page, links,
                                   pair('已保存的文本摘录', 'Saved text extract'))
        return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}


def _document_preview(archive, directory, source, locator, page, links):
    document = directory / 'document'
    with safe_open(archive, document / 'index.json') as stream:
        raw = stream.read(_PREVIEW_BYTES + 1)

    # Huge indexes can still use their workflow-generated, sequential text
    # files for navigation. No raw HTML is opened and nothing is regenerated.
    wide_index = len(raw) > _PREVIEW_BYTES
    index = {} if wide_index else json.loads(raw)
    if not isinstance(index, dict):
        raise ValueError('expected an archived document index')
    sections = {}
    for section in index.get('sections') or ():
        if isinstance(section, dict):
            key = section.get('locator')
            if isinstance(key, str) and _SECTION.fullmatch(key):
                sections.setdefault(key, _title(section.get('title')) or key)

    blocks = []
    if locator is None:
        if sections:
            blocks.append(table(pair('正文目录', 'Document sections'),
                                [pair('位置', 'Locator'), pair('标题', 'Title')],
                                [[key, link('sources', _preview_id(source, key, 1), title)]
                                 for key, title in sections.items()]))
        elif wide_index:
            blocks.append(block(pair('正文目录', 'Document sections'),
                                pair('目录过大，可按顺序浏览正文。',
                                     'This outline is too large to display. Browse its sections in order.')))
        else:
            blocks.append(block(_PREVIEW, pair('没有已保存的正文。', 'No document text was saved.')))
        page_links = []
        for item in index.get('links') or ():
            if isinstance(item, dict) and (url := _url(item.get('url'))):
                page_links.append([_title(item.get('title')) or url, url])
        if page_links:
            blocks.append(table(pair('页面链接', 'Page links'), [pair('标题', 'Title'), pair('网址', 'URL')], page_links))
        locator = next(iter(sections), 'section-1' if wide_index else None)

    if locator is None:
        return blocks, {}
    if not _SECTION.fullmatch(locator) or not (wide_index or locator in sections):
        return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}
    title = sections.get(locator, locator)
    try:
        body, more = _page_file(archive, document / f'{locator}.txt', 'utf-8', page)
    except (ValueError, OSError):
        return [*blocks, block(title, _FILE_UNAVAILABLE)], {}
    if body is None:
        return [*blocks, block(title, _FILE_UNAVAILABLE)], {}
    _page_links(links, source, locator, page, more)
    if wide_index:
        number = int(locator.removeprefix('section-'))
        next_section = f'section-{number + 1}'
        try:
            with safe_open(archive, document / f'{next_section}.txt'):
                _append(links, 'sources', _preview_id(source, next_section, 1),
                        pair('下一节正文', 'Next document section'))
        except (OSError, ValueError):
            pass
    if _CONTROLS.search(body):
        return [*blocks, block(title, _BINARY)], {}
    return [*blocks, block(title, body, code=True)], {locator: body}


def _preview(archive, state, source, links, *, locator=None, page=1):
    if artifact := source.get('artifact'):
        return _registered_preview(archive, source, artifact, locator, page, links)
    kind = 'goal' if source.get('text_from') == 'goal' else 'content'
    if locator not in (None, kind):
        return [block(_PREVIEW, _FILE_UNAVAILABLE)], {}
    body = state.get('config', {}).get('goal') if kind == 'goal' else source.get('text')
    return _inline_preview(source, body, kind, page, links)


def _citation_details(library, sid, contents, links):
    citations = []
    for case_id, target, revision, direct, positions, uses in library.citations[sid]:
        label = f'{case_id} · {revision}' if revision is not None else case_id
        target_link = link('tasks', target, label)
        _append(links, 'tasks', target, label)
        for location in positions:
            locator, offset, length = location.get('locator'), location.get('offset'), location.get('length')
            excerpt = _text(location.get('quote'))
            if (excerpt is None and type(length) is int and length > 0 and type(locator) is str
                    and locator in contents and (offset is None or type(offset) is int and offset >= 0)):
                start = offset or 0
                if start + length <= len(contents[locator]):
                    excerpt = contents[locator][start:start + length]
            citations.append([target_link, pair('引用', 'Citation'), locator, offset, length, excerpt])
        for use in uses:
            citations.append([target_link, pair('题目输入', 'Task input'), use, None, None, None])
        if not positions and not uses:
            citations.append([target_link, pair('引用', 'Citation') if direct else pair('经分析资料引用', 'Via derived source'),
                              None, None, None, None])
    return table(pair('引用此资料的题目', 'Cases citing this source'),
                 [pair('题目', 'Case'), pair('用途', 'Use'), pair('位置', 'Locator'), pair('偏移', 'Offset'),
                  pair('长度', 'Length'), pair('引用摘录', 'Excerpt')], citations)


def _source_detail(run, state, library, sid, archive_root):
    source = library.sources[sid]
    declaration = library.references.get(sid, {})
    web = source.get('web') or {}
    provenance = source.get('provenance') or {}
    links, blocks = {}, []
    requested = _url(source.get('origin', declaration.get('url')))
    fields = [
        [pair('来源地址', 'Original URL'), requested],
        [pair('实际取得地址', 'Fetched URL'), _url(web.get('final_url'))],
        [pair('文件名', 'Filename'), library.filename(sid)],
        [pair('连接方式', 'Route'), _ROUTES.get(web.get('network_route'))],
        [pair('字节数', 'Bytes'), web.get('bytes')],
        [pair('内容类型', 'Content type'), web.get('content_type')],
        [pair('HTTP 状态', 'HTTP status'), web.get('status')],
    ]
    fields = [field for field in fields if field[1] is not None]
    if fields:
        blocks.append(table(pair('资料登记', 'Source record'), [pair('项目', 'Field'), pair('记录', 'Recorded value')], fields))
    if redirects := web.get('redirects'):
        projected = [[index, url] for index, value in enumerate(redirects, 1) if (url := _url(value))]
        if projected:
            blocks.append(table(pair('抓取时经过的地址', 'Observed redirect history'),
                                [pair('顺序', 'Order'), pair('网址', 'URL')], projected))
    ids = library.attempts_for(sid)
    for job_id in ids:
        _append(links, 'activity', job_id, pair('抓取或载入作业', 'Fetch or load job'))
        if not library.acquired_source(library.jobs[job_id]):
            _append(links, 'sources', library.job_ids[job_id], pair('抓取尝试', 'Fetch attempt'))
    urls = dict.fromkeys((*library.source_urls(sid), *(_url(_request(library.jobs[job]), match=True) for job in ids)))
    for url in urls:
        if sid not in library.acquired.get(url, {}):
            continue
        for job_id in library.searches.get(url, {}):
            _append(links, 'sources', library.job_ids[job_id], library.query(library.jobs[job_id])
                    or pair('相关搜索', 'Related search'))
    blocks.extend(_attempt_details(run, library, ids))
    if method := _text(provenance.get('method')):
        blocks.append(block(pair('分析方法', 'Analysis method'), method))
    for source_ids, label in ((provenance.get('source_ids', ()), pair('原始资料', 'Input sources')),
                              (library.derived[sid], pair('分析产物', 'Derived evidence'))):
        origins = [[link('sources', origin, library.title(origin))]
                   for origin in source_ids if origin in library.sources]
        if origins:
            blocks.append(table(label, [pair('资料', 'Source')], origins))
    preview, contents = _preview(archive_root, state, source, links)
    if library.citations[sid]:
        blocks.append(_citation_details(library, sid, contents, links))
    blocks.extend(preview)
    return library.source_row(sid, links=list(links.values()), blocks=blocks)


def detail(run: Path, state: dict, record_id: str, *, archive_root: Path | None = None):
    library = _Library(state)
    archive = archive_root if archive_root is not None else run / 'research-sources'
    if record_id in library.sources:
        return _source_detail(run, state, library, record_id, archive)
    if '@preview@' in record_id:
        pieces = record_id.split('@')
        if len(pieces) != 5 or pieces[1] != 'preview':
            return None
        sid, _, version, locator, number = pieces
        source = library.sources.get(sid)
        if (source is None or version != _preview_version(source)
                or not re.fullmatch(r'[1-9][0-9]*', number)):
            return None
        try:
            page = int(number)
        except ValueError:
            return None
        links = {}
        _append(links, 'sources', sid, pair('返回资料详情', 'Back to source'))
        preview, _ = _preview(archive, state, source, links, locator=locator, page=page)
        if not preview:
            return None
        return {**library.source_row(sid, blocks=preview, links=list(links.values())), 'id': record_id}
    if (job_id := library.record_ids.get(record_id)) is not None:
        job = library.jobs[job_id]
        if sid := library.acquired_source(job):
            return _source_detail(run, state, library, sid, archive)
        if job['kind'] == 'search':
            return _search_detail(library, job_id)
        return _fetch_detail(run, library, job_id)
    if record_id in library.references:
        attempts = library.by_source.get(record_id)
        if attempts:
            job_id = max(attempts, key=lambda item: _start(library.jobs[item]) or 0)
            return _fetch_detail(run, library, job_id)
        declaration = library.references[record_id]
        fields = [[pair('请求地址', 'Requested URL'), _url(declaration.get('url'))],
                  [pair('文件名', 'Filename'), _filename(declaration)]]
        blocks = [table(pair('资料登记', 'Source record'), [pair('项目', 'Field'), pair('记录', 'Recorded value')],
                        [field for field in fields if field[1] is not None])]
        if error := _text(library.failures.get(record_id, {}).get('error')):
            blocks.append(block(pair('错误', 'Error'), error))
        return library.reference_row(record_id, blocks=blocks)
    return None
