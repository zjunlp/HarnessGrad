"""Durable public web sources shared within one customization run."""
from __future__ import annotations

from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from email.message import Message
from email.utils import collapse_rfc2231_value
import codecs
import hashlib
from http.client import HTTPException
import mimetypes
import os
from pathlib import Path
import re
import stat
import tempfile
import time
from urllib.parse import unquote, urldefrag, urlsplit
from uuid import uuid4

from eval.service.web_gateway import ProviderError, download_page, validate_proxy_url

from . import timeline
from .contracts import WEB_PROXY_ENV, ToolError, read_json, text
from .store import atomic, lock
from .web_document import html_encoding, index_html

_CHUNK_CHARS = 64 * 1024
# HTML encoding declarations must be in the first 1024 bytes.
# https://html.spec.whatwg.org/multipage/parsing.html#determining-the-character-encoding
_HTML_ENCODING_PREFIX_BYTES = 1024
_ARCHIVE_ID = re.compile(r'(web|source)-[0-9a-f]{32}')
_RESERVED_FILENAMES = {'record.json', 'document', '.document.lock', '.case-input.json', '.case-input.lock'}
_BINARY_CONTROLS = re.compile(r'[\x00-\x08\x0e-\x1f\x7f-\x9f]')


def configured_web_proxy(environment):
    try:
        return validate_proxy_url(environment.get(WEB_PROXY_ENV, ''))
    except ValueError as exc:
        raise ValueError(f'{WEB_PROXY_ENV}: {exc}') from None


@contextmanager
def configured_download_root(run_root, run_id, download_dir, *, harness_root):
    """Pin an operator-configured archive location to a new run."""
    base = Path(download_dir).expanduser()
    if not base.is_absolute():
        raise ValueError('HG_CUSTOMIZATION_DOWNLOAD_DIR must be an absolute directory')
    archive = Path(run_root) / 'research-sources'
    destination = base.resolve() / run_id
    if destination.is_relative_to(archive) or destination.is_relative_to(harness_root):
        raise ValueError('download directory must be outside the run source archive and base Harness')
    if archive.exists() or archive.is_symlink():
        raise ValueError('the run already has a research-sources archive')
    with ExitStack() as rollback:
        destination.mkdir(mode=0o700, parents=True)
        rollback.callback(destination.rmdir)
        archive.symlink_to(destination, target_is_directory=True)
        rollback.callback(archive.unlink)
        yield
        rollback.pop_all()


def _host(value):
    return value.rstrip('.').encode('idna').decode('ascii').lower()


def configuration(raw):
    if not isinstance(raw, dict) or set(raw) - {'public_topic', 'allowed_domains'}:
        raise ValueError('invalid web_research configuration')
    domains = raw.get('allowed_domains', [])
    if not isinstance(domains, list) or any(not isinstance(item, str) for item in domains):
        raise ValueError('web_research allowed_domains must be a list of hostnames')
    domains = sorted({_host(item) for item in domains})
    if any(not re.fullmatch(r'[a-z0-9-]+(\.[a-z0-9-]+)*', item) for item in domains):
        raise ValueError('web_research allowed_domains must contain hostnames only')
    policy = {'allowed_domains': domains}
    if 'public_topic' in raw:
        policy['public_topic'] = text(raw['public_topic'], 'web_research public_topic').strip()
    return policy


def _admit_url(url, policy):
    if any(ord(c) <= 32 or ord(c) == 127 for c in url) or '\\' in url:
        raise ValueError('invalid research URL')
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError('source URL must be public HTTPS without credentials')
    if parsed.port == 0:
        raise ValueError('invalid research URL port')
    domains = policy.get('allowed_domains', ())
    host = _host(parsed.hostname)
    if domains and not any(host == domain or host.endswith('.' + domain) for domain in domains):
        raise ToolError('source hostname is outside the approved domains')


def _archive_id(source_id):
    if not isinstance(source_id, str) or not _ARCHIVE_ID.fullmatch(source_id):
        raise ToolError('unknown web source ID')
    return source_id


@contextmanager
def _open_owned_file(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, 'rb') as stream:
        details = os.fstat(stream.fileno())
        if not stat.S_ISREG(details.st_mode) or details.st_nlink != 1:
            raise ValueError('source must be an ordinary owned file')
        yield stream


def _file_identity(details):
    return [details.st_dev, details.st_ino, details.st_size, details.st_mtime_ns, details.st_ctime_ns]


def _remaining(deadline):
    if deadline is None:
        return None
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('web source request deadline exceeded')
    return remaining


@contextmanager
def _deadline_lock(path, deadline):
    if deadline is None:
        with lock(path):
            yield
        return
    with ExitStack() as transaction:
        while True:
            _remaining(deadline)
            try:
                transaction.enter_context(lock(path, blocking=False))
            except BlockingIOError:
                time.sleep(min(0.05, _remaining(deadline)))
            else:
                break
        yield


def is_download_basename(name):
    return (isinstance(name, str) and name.strip() not in ('', '.', '..')
            and not any(c in '/\\' or ord(c) < 32 or 127 <= ord(c) <= 159
                        or 0xD800 <= ord(c) <= 0xDFFF for c in name))


def _server_filenames(disposition):
    message = Message()
    message['Content-Disposition'] = disposition
    names = [value for key, value in message.get_params(header='Content-Disposition')
             if key == 'filename']
    # The extended filename parameter takes precedence over its ASCII fallback.
    return ([collapse_rfc2231_value(value) for value in names if isinstance(value, tuple)]
            + [value for value in names if isinstance(value, str)])


def _download_filename(page, mime, fallback, directory):
    from_url = unquote(urlsplit(page.url).path.rsplit('/', 1)[-1], errors='surrogateescape')
    name_max = os.pathconf(directory, 'PC_NAME_MAX')
    extension = mimetypes.guess_extension(mime) or ''
    if is_download_basename(from_url) and from_url not in _RESERVED_FILENAMES and not Path(from_url).suffix:
        from_url += extension
    for filename in (*_server_filenames(page.content_disposition), from_url, fallback, 'download' + extension):
        if (is_download_basename(filename) and filename not in _RESERVED_FILENAMES
                and (name_max == -1 or len(os.fsencode(filename)) <= name_max)):
            return filename
    raise ToolError('no usable filename for the downloaded source')


def _text_kind(mime):
    if mime in ('text/html', 'application/xhtml+xml'):
        return 'html'
    if mime == 'application/json' or mime.endswith('+json'):
        return 'json'
    if mime.startswith('text/') or mime == 'application/xml' or mime.endswith('+xml'):
        return 'text'
    return 'file'


def _format(content_type, url, original):
    headers = Message()
    if content_type:
        headers['Content-Type'] = content_type
    mime = headers.get_content_type() if content_type else ''
    if mime in ('', 'application/octet-stream'):
        mime = mimetypes.guess_type(urlsplit(url).path)[0] or mime
        if mime in ('', 'application/octet-stream'):
            with original.open('rb') as stream:
                first = stream.read(_CHUNK_CHARS).removeprefix(codecs.BOM_UTF8).lstrip().lower()
            if first.startswith((b'<!doctype html', b'<html')):
                mime = 'text/html'
    kind = _text_kind(mime)
    if kind == 'file':
        return kind, mime or 'application/octet-stream', None
    explicit = headers.get_content_charset()
    charset = _text_codec(original, explicit)
    if kind == 'html':
        with original.open('rb') as stream:
            prefix = stream.read(_HTML_ENCODING_PREFIX_BYTES)
        if prefix.startswith(codecs.BOM_UTF8):
            charset = 'utf-8-sig'
        elif prefix.startswith((codecs.BOM_UTF16_BE, codecs.BOM_UTF16_LE)):
            charset = 'utf-16'
        elif charset is None:
            charset = _text_codec(original, html_encoding(prefix))
    return kind, mime, charset or 'utf-8-sig'


def _text_codec(original, value):
    if value:
        try:
            charset = codecs.lookup(value).name
            # Reject codecs such as base64 that cannot be used in a text stream.
            with original.open('r', encoding=charset):
                return charset
        except (LookupError, ValueError):
            pass


def _local_text_encoding(prefix):
    if prefix.startswith((codecs.BOM_UTF32_BE, codecs.BOM_UTF32_LE)):
        return 'utf-32'
    if prefix.startswith((codecs.BOM_UTF16_BE, codecs.BOM_UTF16_LE)):
        return 'utf-16'
    return 'utf-8-sig'


def _decode_is_text(decoder, chunk, *, final=False):
    try:
        return _BINARY_CONTROLS.search(decoder.decode(chunk, final=final)) is None
    except UnicodeDecodeError:
        return False


def _copy_snapshot(source, output, filename, deadline):
    mime, compression = mimetypes.guess_type(filename)
    inspect_text = not compression and (mime is None or _text_kind(mime) != 'file')
    encoding = decoder = None
    checksum = hashlib.sha256()
    for chunk in iter(lambda: source.read(_CHUNK_CHARS), b''):
        _remaining(deadline)
        output.write(chunk)
        checksum.update(chunk)
        if inspect_text:
            if decoder is None:
                encoding = _local_text_encoding(chunk)
                decoder = codecs.getincrementaldecoder(encoding)()
            inspect_text = _decode_is_text(decoder, chunk)
    if not (inspect_text and decoder is not None and _decode_is_text(decoder, b'', final=True)):
        encoding = None
    return checksum.hexdigest(), encoding


def _window(offset, length):
    if type(offset) is not int or offset < 0 or (length is not None and (type(length) is not int or length < 1)):
        raise ToolError('source offset must be nonnegative and length must be positive')


def _read_text(stream, offset, length, deadline):
    while offset:
        _remaining(deadline)
        discarded = stream.read(min(offset, _CHUNK_CHARS))
        if not discarded:
            return '', False
        offset -= len(discarded)
    # One character of lookahead tells the caller whether it can read further.
    count = None if length is None else length + 1
    parts = []
    while count is None or count > 0:
        _remaining(deadline)
        chunk = stream.read(_CHUNK_CHARS if count is None else min(count, _CHUNK_CHARS))
        if not chunk:
            break
        parts.append(chunk)
        if count is not None:
            count -= len(chunk)
    body = ''.join(parts)
    return (body, False) if length is None else (body[:length], len(body) > length)


def _quote_offset(stream, quote, deadline):
    """Find an exact passage once without loading an entire section into memory."""
    overlap = len(quote) - 1
    tail, consumed, found = '', 0, None
    while True:
        _remaining(deadline)
        chunk = stream.read(_CHUNK_CHARS)
        if not chunk:
            return found, consumed
        window = tail + chunk
        start = window.find(quote)
        if start >= 0:
            if found is not None or window.find(quote, start + 1) >= 0:
                raise ValueError('quoted passage appears more than once; use a longer quote or the read citation')
            found = consumed - len(tail) + start
        consumed += len(chunk)
        tail = window[-overlap:] if overlap else ''


class ResearchSources:
    """Keep one raw response per source and give the workflow a stable reference."""

    def __init__(self, run_root, policy=None):
        self.root = Path(run_root) / 'research-sources'
        self.policy = {} if policy is None else policy
        self.staging = None
        self.progress = None

    def _temporary(self, prefix, directory):
        if self.staging is not None:
            directory = self.staging
            directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        return tempfile.TemporaryDirectory(prefix=prefix, dir=directory)

    def _directory(self, source_id):
        return self.root / _archive_id(source_id)

    def original(self, source_id):
        name = self.record(source_id)['artifact'].get('filename', 'original')
        if not is_download_basename(name) or name in _RESERVED_FILENAMES:
            raise ToolError('invalid filename in web source record')
        original = self._directory(source_id) / name
        if original.parent.is_symlink() or original.is_symlink() or not original.is_file():
            raise ToolError('source archive file is unavailable')
        return original

    def record(self, source_id):
        try:
            return read_json(self._directory(source_id) / 'record.json')
        except FileNotFoundError:
            raise ToolError('unknown web source ID') from None

    def snapshot(self, path):
        """Keep a local file with the same archive and mount semantics as a download."""
        path = Path(path)
        with _open_owned_file(path) as source:
            return self._snapshot(source, path.name, origin=str(path))

    def derived(self, source, filename, *, source_ids, artifact_ids, method, deadline):
        """Archive a workspace result and keep the provenance needed to review it."""
        return self._snapshot(source, filename, origin='workspace',
                              provenance={'source_ids': source_ids, 'artifact_ids': artifact_ids, 'method': method},
                              deadline=deadline)

    def _snapshot(self, source, name, *, origin, provenance=None, deadline=None):
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        source_id = f'source-{uuid4().hex}'
        filename = name
        if not is_download_basename(filename) or filename in _RESERVED_FILENAMES:
            filename = 'input'
        with self._temporary('.source-', self.root) as temporary:
            directory = Path(temporary)
            archived = directory / filename
            with archived.open('xb') as output:
                identity = _file_identity(os.fstat(source.fileno()))
                sha, encoding = _copy_snapshot(source, output, filename, deadline)
                if identity != _file_identity(os.fstat(source.fileno())):
                    raise ValueError('source changed while it was being archived')
            _remaining(deadline)
            archived.chmod(0o400)
            record = {'id': source_id, 'title': name, 'origin': origin,
                      'artifact': {'id': source_id, 'kind': 'text' if encoding else 'file',
                                   'filename': filename, 'path': f'/sources/{source_id}/{filename}',
                                   'encoding': encoding,
                                   'sha256': sha}}
            if provenance is not None:
                record['provenance'] = provenance
            atomic(directory / 'record.json', record)
            atomic(directory / '.case-input.json', {'sha256': sha, 'file': _file_identity(archived.stat())})
            os.rename(directory, self._directory(source_id))
        return record

    def case_input(self, source_id):
        """Pin archived input bytes and reuse the digest while the inode is unchanged."""
        original = self.original(source_id)
        pinned = original.parent / '.case-input.json'
        with lock(original.parent / '.case-input.lock'), _open_owned_file(original) as source:
            previous = read_json(pinned) if pinned.exists() else {}
            expected = self.record(source_id)['artifact'].get('sha256') or previous.get('sha256')
            identity = _file_identity(os.fstat(source.fileno()))
            if expected is not None and previous.get('file') == identity and previous['sha256'] == expected:
                return original, expected
            measured = hashlib.file_digest(source, 'sha256').hexdigest()
            if identity != _file_identity(os.fstat(source.fileno())):
                raise ValueError('case input changed while it was being verified')
            if expected is not None and expected != measured:
                raise ValueError('registered case input changed after it was archived')
            atomic(pinned, {'sha256': measured, 'file': identity})
        return original, measured

    def acquire(self, url, *, timeout, fallback_filename=None, use_proxy=False):
        deadline = time.monotonic() + timeout
        route = 'proxy' if use_proxy is True else 'direct'
        with timeline.span('web_fetch', phase='policy', route=route) as policy:
            if type(use_proxy) is not bool:
                raise ToolError('use_proxy must be a boolean')
            proxy = configured_web_proxy(os.environ) if use_proxy else None
            if use_proxy and not proxy:
                policy['code'] = 'proxy_not_configured'
                raise ToolError('no customization web proxy is configured')
            url = self._approved_url(url)
            host = urlsplit(url).hostname
            policy['host'] = host
        key = f'{route} {url}'
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        index_path = self.root / 'urls.json'
        url_locks = self.root / '.url-locks'
        url_locks.mkdir(mode=0o700, exist_ok=True)
        url_lock = url_locks / hashlib.sha256(key.encode('utf-8')).hexdigest()
        with timeline.tags(host=host, route=route), _deadline_lock(url_lock, deadline):
            with timeline.span('web_fetch', phase='archive_lock'):
                with _deadline_lock(self.root / '.lock', deadline):
                    _remaining(deadline)
                    urls = read_json(index_path) if index_path.exists() else {}
            if receipt := urls.get(key):
                for hop in (*receipt['redirects'], receipt['final_url']):
                    self._approved_url(hop)
                record = self.record(receipt['id'])
                timeline.record('web_archive', 'reused', phase='cache', source_id=record['id'])
                return record
            with self._temporary('.fetch-', self.root) as temporary:
                directory = Path(temporary)
                original = directory / '.payload'
                with timeline.span('web_fetch', phase='request') as request:
                    page, redirects = self._download(url, original, deadline, proxy=proxy)
                    request.update(status_code=page.status, bytes_received=page.bytes_written)
                final_url = self._approved_url(page.url)
                final_key = f'{route} {final_url}'
                with timeline.span('web_archive', phase='save', host=urlsplit(final_url).hostname) as saved:
                    with _deadline_lock(self.root / '.lock', deadline):
                        _remaining(deadline)
                        urls = read_json(index_path) if index_path.exists() else {}
                        known_final = urls.get(final_key)
                        if known_final is None or known_final['final_url'] != final_url:
                            record = self._save(original, url, final_url, page, redirects, fallback_filename, route=route)
                        else:
                            record = self.record(known_final['id'])
                            saved['status'] = 'reused'
                        urls[key] = {'id': record['id'], 'redirects': redirects, 'final_url': final_url}
                        urls.setdefault(final_key, {'id': record['id'], 'redirects': [], 'final_url': final_url})
                        atomic(index_path, urls)
                    saved.update(source_id=record['id'], bytes_received=page.bytes_written)
                return record

    def _approved_url(self, url):
        if not isinstance(url, str) or not url.strip():
            raise ToolError('source URL must be nonempty text')
        try:
            _admit_url(url, self.policy)
            return urldefrag(url).url
        except ToolError:
            raise
        except ValueError:
            # urllib's parsing errors may quote the URL. Return only our own policy reason.
            raise ToolError('source URL must be an approved public HTTPS URL without credentials') from None

    def _download(self, url, original, deadline, *, proxy):
        visited = []

        def admit(target):
            visited.append(self._approved_url(target))

        try:
            with original.open('wb') as output:
                page = download_page(url, output, admit=admit, timeout=_remaining(deadline), proxy=proxy,
                                     progress=self._record_progress)
        except ProviderError as exc:
            # The gateway chains policy errors. Expose that cause without leaking DNS or server text.
            if isinstance(exc.__cause__, ToolError):
                raise exc.__cause__ from None
            if time.monotonic() >= deadline:
                raise TimeoutError('web source request deadline exceeded') from None
            raise ToolError('web source could not be downloaded as a complete public HTTPS response') from None
        except TimeoutError:
            raise
        except (OSError, HTTPException):
            raise ToolError('web source could not be downloaded or written to disk') from None
        if page.status in (401, 403):
            raise ToolError(f'web source returned HTTP {page.status}; access was denied')
        if not 200 <= page.status < 300:
            raise ToolError(f'web source returned HTTP {page.status}')
        return page, visited[:-1]

    def _record_progress(self, event, status, **fields):
        timeline.record(event, status, **fields)
        if self.progress is not None:
            counts = {key: fields[key] for key in ('bytes_received', 'bytes_total', 'status_code') if key in fields}
            self.progress(phase=event, phase_status=status, **counts)

    def _save(self, original, url, final_url, page, redirects, fallback_filename, *, route):
        source_id = f'web-{uuid4().hex}'
        kind, mime, encoding = _format(page.content_type, final_url, original)
        filename = _download_filename(page, mime, fallback_filename, original.parent)
        record = {
            'id': source_id,
            'title': final_url,
            'origin': url,
            'web': {'final_url': final_url, 'redirects': redirects, 'status': page.status,
                    'content_type': mime, 'bytes': page.bytes_written, 'network_route': route,
                    'fetched_at': datetime.now(timezone.utc).isoformat()},
            'artifact': {'id': source_id, 'kind': kind, 'filename': filename,
                         'path': f'/sources/{source_id}/{filename}', 'encoding': encoding},
        }
        original.chmod(0o400)
        original.rename(original.with_name(filename))
        atomic(original.parent / 'record.json', record)
        os.rename(original.parent, self._directory(source_id))
        return record

    def _html_index(self, record, deadline):
        directory = self._directory(record['id'])
        index = directory / 'document'
        if not index.is_dir():
            with timeline.span('web_archive', phase='outline', source_id=record['id']):
                with _deadline_lock(directory / '.document.lock', deadline):
                    if not index.is_dir():
                        with self._temporary('.document-', directory) as temporary:
                            stage = Path(temporary)
                            metadata = index_html(original=self.original(record['id']),
                                                  url=record['web']['final_url'],
                                                  encoding=record['artifact']['encoding'], target=stage,
                                                  check_deadline=lambda: _remaining(deadline))
                            atomic(stage / 'index.json', metadata)
                            os.rename(stage, index)
        return index, read_json(index / 'index.json')

    def outline(self, source_id, *, offset=0, length=None, deadline=None):
        _window(offset, length)
        record = self.record(source_id)
        kind = record['artifact']['kind']
        sections, links = [], []
        title = record['title']
        status = 'readable'
        if kind == 'html':
            _, document = self._html_index(record, deadline)
            sections, links = document['sections'], document['links']
            title = document['title'] or title
            if not sections:
                status = 'no_readable_content'
        elif kind == 'file':
            status = 'file'
        else:
            sections = [{'locator': 'content', 'title': 'Document', 'level': 1}]
        end = None if length is None else offset + length
        return {'source_id': source_id, 'title': title, 'status': status, 'offset': offset,
                'path': record['artifact']['path'],
                'sections': sections[offset:end], 'links': links[offset:end],
                'next_offset': end if end is not None and end < max(len(sections), len(links)) else None}

    def _section_file(self, source_id, locator, deadline):
        record = self.record(source_id)
        kind = record['artifact']['kind']
        if kind == 'file':
            raise ToolError('this source is a file; use the original in the tool workspace')
        if kind == 'html':
            index, document = self._html_index(record, deadline)
            if not any(row['locator'] == locator for row in document['sections']):
                raise ToolError('unknown web source section; call read_source with only source_id to list sections')
            return index / f'{locator}.txt', 'utf-8'
        if locator != 'content':
            raise ToolError('unknown web source section; use content to read this source')
        return self.original(source_id), record['artifact']['encoding']

    def read_section(self, source_id, locator, *, offset=0, length=None, deadline=None):
        _window(offset, length)
        path, encoding = self._section_file(source_id, locator, deadline)
        with path.open(encoding=encoding, errors='replace') as stream:
            body, more = _read_text(stream, offset, length, deadline)
        receipt = {'source_id': source_id, 'locator': locator, 'text': body, 'offset': offset,
                   'next_offset': offset + len(body) if more else None}
        if body.strip():
            receipt['citation'] = {'locator': locator, 'offset': offset, 'length': len(body)}
        return receipt

    def locate_quote(self, source_id, locator, quote, *, deadline=None):
        path, encoding = self._section_file(source_id, locator, deadline)
        with path.open(encoding=encoding, errors='replace') as stream:
            offset, size = _quote_offset(stream, quote, deadline)
        if offset is None:
            raise ValueError(f'quoted passage was not found in {source_id}; use the exact source text or its read citation')
        return offset, size


def load(source, *, timeout, policy=None, run_root):
    """Snapshot an explicitly configured URL and keep its user-supplied alias."""
    deadline = time.monotonic() + timeout
    sources = ResearchSources(run_root, policy)
    record = sources.acquire(source['url'], timeout=_remaining(deadline))
    aliased = {**record, 'id': source['id'], 'origin': source['url']}
    if record['artifact']['kind'] != 'file':
        outline = sources.outline(record['id'], deadline=deadline)
        views = (sources.read_section(record['id'], section['locator'], deadline=deadline)['text']
                 for section in outline['sections'])
        aliased['text'] = text('\n\n'.join(views).strip(), 'web source content')
        aliased['title'] = source.get('title', outline['title'])
    else:
        aliased['title'] = source.get('title', record['title'])
    return aliased
