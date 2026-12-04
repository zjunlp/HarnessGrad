"""Discover official plugin versions and fetch a selected package on demand."""
from __future__ import annotations

from http.client import HTTPException
import os
from pathlib import Path
import re
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import archive, library, license_files, local_store, manifest

_REPOSITORY = 'zjunlp/HarnessGrad'
_INDEX_URL = f'https://raw.githubusercontent.com/{_REPOSITORY}/main/harnessgrad/plugins/catalog.json'
_ASSET_PREFIX = f'https://github.com/{_REPOSITORY}/releases/download/'
_SHIPPED_INDEX = Path(__file__).with_name('catalog.json')
_CACHE_NAME = '.official-catalog.json'
_CACHE_SECONDS = 5 * 60
_TIMEOUT_SECONDS = 10
_RELEASE_TAG = re.compile(r'plugins-[a-z0-9]+(?:[.-][a-z0-9]+)*')
_PACKAGE_FIELDS = library.RECEIPT_FIELDS | {'components'}
_ENTRY_FIELDS = _PACKAGE_FIELDS | {'description', 'domains', 'categories', 'license', 'upstream', 'download_url'}
_COMPONENT_FIELDS = ('kind', 'format', 'name')
_GITHUB_HOSTS = {'raw.githubusercontent.com', 'github.com',
                 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'}


def library_path(path=None, *, env=None):
    env = os.environ if env is None else env
    location = path or env.get('HG_PLUGIN_LIBRARY')
    if location:
        return Path(location).expanduser().resolve()
    home = Path(env['HOME']) if env.get('HOME') else Path.home()
    data = Path(env.get('XDG_DATA_HOME') or home / '.local/share')
    return (data / 'harnessgrad/plugins').expanduser().resolve()


def asset_filename(ref):
    name, version = library.parse_reference(ref)
    return f'{library.identifier_slug(name)}-{version}.zip'


def _asset_url(ref, tag):
    if not isinstance(tag, str) or not _RELEASE_TAG.fullmatch(tag):
        raise ValueError('official plugin Release tags must start with plugins-')
    return _ASSET_PREFIX + tag + '/' + asset_filename(ref)


def _components(components):
    return [{key: component[key] for key in _COMPONENT_FIELDS} for component in components]


def _validate_entry(row):
    if not isinstance(row, dict) or row.keys() != _ENTRY_FIELDS:
        raise ValueError('invalid official plugin catalog entry')
    identifier, _ = library.parse_reference(row['ref'])
    if '/' not in identifier:
        raise ValueError('official plugin references require a publisher')
    if (not isinstance(row['sha256'], str) or not re.fullmatch(r'[a-f0-9]{64}', row['sha256'])
            or any(type(row[key]) is not bool for key in ('external_knowledge', 'network'))
            or (row['network'] and not row['external_knowledge'])):
        raise ValueError(f'invalid package identity for {row["ref"]}')
    for key in ('description', 'license'):
        value = row[key]
        if not isinstance(value, str) or not value.strip() or any(c in value for c in '\x00\r\n'):
            raise ValueError(f'official plugin {key} must be nonempty text')
    for key in ('domains', 'categories'):
        values = row[key]
        if not isinstance(values, list) or not values or len({manifest.name(value) for value in values}) != len(values):
            raise ValueError(f'official plugin {key} must contain distinct tags')
    components = row['components']
    if not isinstance(components, list) or not components:
        raise ValueError('official plugins require component metadata')
    for component in components:
        if (not isinstance(component, dict) or set(component) != set(_COMPONENT_FIELDS)
                or not isinstance(kind := component['kind'], str) or kind not in manifest.FORMATS
                or not isinstance(fmt := component['format'], str) or fmt not in manifest.FORMATS[kind]
                or not isinstance(name := component['name'], str) or not manifest.COMPONENT_NAME.fullmatch(name)):
            raise ValueError('invalid official plugin component')
    upstream = row['upstream']
    if (not isinstance(upstream, dict) or set(upstream) != {'repository', 'commit', 'path'}
            or not isinstance(upstream['commit'], str) or not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', upstream['commit'])
            or not isinstance(upstream['repository'], str) or any(c.isspace() for c in upstream['repository'])):
        raise ValueError('official plugins require a repository, full upstream commit and path')
    source = urlsplit(upstream['repository'])
    if source.scheme != 'https' or not source.hostname or source.username or source.password or source.query or source.fragment:
        raise ValueError('official plugin upstream must be an HTTPS repository URL')
    if upstream['path'] != '.':
        manifest.file_path(upstream['path'])
    url = row['download_url']
    if not isinstance(url, str) or not url.startswith(_ASSET_PREFIX):
        raise ValueError('official plugins must point to a HarnessGrad Release asset')
    tag, _, _ = url.removeprefix(_ASSET_PREFIX).partition('/')
    if url != _asset_url(row['ref'], tag):
        raise ValueError('official plugin download must match the published package version')
    return row


def make_entry(package, *, description, domains, categories, license, upstream, release_tag):
    """Build a catalog entry from a package that has already been read."""
    receipt = package.receipt()
    return _validate_entry({**receipt, 'components': _components(package.components),
                            'description': description, 'domains': sorted(domains), 'categories': sorted(categories),
                            'license': license, 'upstream': upstream,
                            'download_url': _asset_url(receipt['ref'], release_tag)})


def _decode(raw):
    document = manifest.decode(raw)
    if (not isinstance(document, dict) or document.keys() != {'schema', 'plugins'}
            or type(document['schema']) is not int or document['schema'] != 1
            or not isinstance(document['plugins'], list)):
        raise ValueError('invalid official plugin catalog')
    rows = {}
    for row in document['plugins']:
        _validate_entry(row)
        ref = row['ref']
        if ref in rows:
            raise ValueError(f'duplicate official plugin ref: {ref}')
        rows[ref] = row
    return rows


class _GitHubRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        destination = urlsplit(newurl)
        if destination.scheme != 'https' or destination.netloc not in _GITHUB_HOSTS:
            raise OSError('official plugin request redirected outside GitHub')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _fetch(url, limit):
    request = Request(url, headers={'User-Agent': 'HarnessGrad'})
    opener = build_opener(_GitHubRedirect())
    for retry in (False, True):
        try:
            with opener.open(request, timeout=_TIMEOUT_SECONDS) as response:
                data = response.read(limit + 1)
            break
        except (OSError, HTTPException) as exc:
            if retry or (isinstance(exc, HTTPError) and exc.code not in (502, 503, 504)):
                raise OSError(f'could not download {url}: {exc}') from exc
    if len(data) > limit:
        raise ValueError('official plugin download exceeds the size limit')
    return data


def _read_index(path):
    raw, _ = library._read_bytes(path, library.MAX_RECORD_BYTES)
    return _decode(raw)


def _save_cache(path, raw):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.catalog-', dir=path.parent) as directory:
        staged = Path(directory) / path.name
        staged.write_bytes(raw)
        staged.replace(path)


def _offline():
    return os.environ.get('HG_PLUGIN_CATALOG_OFFLINE') == '1'


def _official(root, *, refresh):
    cache = root / _CACHE_NAME
    cached = None
    try:
        cached = _read_index(cache)
        fresh = time.time() - cache.stat().st_mtime < _CACHE_SECONDS
    except (OSError, ValueError):
        fresh = False
    if refresh and not fresh and not _offline():
        try:
            raw = _fetch(_INDEX_URL, library.MAX_RECORD_BYTES)
            rows = _decode(raw)
        except (OSError, ValueError):
            pass
        else:
            try:
                _save_cache(cache, raw)
            except OSError:
                pass
            return rows
    return cached if cached is not None else _read_index(_SHIPPED_INDEX)


def list_plugins(root, *, refresh=True):
    """Merge metadata for official and local versions without opening packages."""
    root = library_path(root)
    rows = {ref: {**row, 'official': True, 'local': False}
            for ref, row in _official(root, refresh=refresh).items()}
    for local in library.list_plugins(root):
        ref = local['ref']
        if ref in rows:
            row = rows[ref]
            row['local'] = True
            if any(row[key] != local[key] for key in library.RECEIPT_FIELDS):
                row['conflict'] = True
        else:
            rows[ref] = {**local, 'local': True, 'official': False}
    return [rows[ref] for ref in sorted(rows)]


def resolve(ref, root, *, entry=None, offline=False):
    """Resolve a pinned version from the library or its approved catalog entry."""
    root = library_path(root)
    identifier, version = library.parse_reference(ref)
    receipt = {key: entry[key] for key in library.RECEIPT_FIELDS} if entry is not None else None
    if receipt is not None and receipt['ref'] != ref:
        raise ValueError('plugin selection does not match its catalog reference')
    local_version = local_store._package_directory(root, identifier) / version
    if local_version.is_symlink():
        raise ValueError('plugin library version directory cannot be a link')
    if local_version.exists():
        try:
            package = library.load(ref, root)
        except FileNotFoundError as exc:
            raise ValueError(f'local plugin {ref} is incomplete') from exc
        if receipt is not None and package.receipt() != receipt:
            raise ValueError(f'local plugin {ref} differs from the catalog version')
        return package
    if entry is None or not entry.get('download_url'):
        raise FileNotFoundError(f'plugin {ref} was not found in the local library')
    if offline or _offline():
        raise OSError(f'cannot download {ref} while HG_PLUGIN_CATALOG_OFFLINE is set')
    row = _validate_entry({key: entry[key] for key in _ENTRY_FIELDS})
    source = {'kind': 'official', 'url': row['download_url'], **row['upstream']}
    with tempfile.TemporaryDirectory(prefix='harnessgrad-plugin-') as directory:
        path = Path(directory) / 'plugin.zip'
        path.write_bytes(_fetch(row['download_url'], library.MAX_RECORD_BYTES))
        package = archive.load(path, {**receipt, 'source': source})
    if _components(package.components) != row['components']:
        raise ValueError(f'downloaded plugin {ref} does not match the catalog components')
    payload, notices = license_files.split(package.files)
    return local_store.save(root, package, payload, notices, version=version)
