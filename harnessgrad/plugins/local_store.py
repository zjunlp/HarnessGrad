"""Persist immutable local package versions and list their metadata."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import replace
import fcntl
from itertools import chain
import os
from pathlib import Path
import re
import tempfile

from . import archive, library, license_files, manifest, presentation

LOCAL = '_local'
METADATA = 'metadata.json'
PAYLOAD = 'package.zip'
PRESENTATION = 'presentation.json'
MAX_PRESENTATION_BYTES = 64 * 1024
RESERVATIONS = '.reserved-versions.json'


def _package_directory(root, identifier):
    publisher, _, name = identifier.rpartition('/')
    path = root / (publisher or LOCAL) / name
    if path.resolve() != path:
        raise ValueError('plugin library package directory cannot be a link')
    return path


def _read_metadata(entry, ref):
    raw, _ = library._read_bytes(entry / METADATA, None)
    record = manifest.decode(raw)
    if (not isinstance(record, dict) or set(record) != library.RECEIPT_FIELDS | {
            'schema', 'source', 'components', 'licenses'} or record['schema'] != 2):
        raise ValueError('invalid plugin version metadata')
    if (record['ref'] != ref or not isinstance(record['sha256'], str)
            or not re.fullmatch(r'[0-9a-f]{64}', record['sha256'])
            or type(record['external_knowledge']) is not bool or type(record['network']) is not bool
            or (record['network'] and not record['external_knowledge'])
            or not isinstance(record['source'], dict) or not isinstance(record['components'], list)
            or not record['components']):
        raise ValueError('invalid plugin version metadata')
    for component in record['components']:
        if (not isinstance(component, dict)
                or not isinstance(kind := component.get('kind'), str) or kind not in manifest.FORMATS
                or not isinstance(fmt := component.get('format'), str) or fmt not in manifest.FORMATS[kind]
                or not isinstance(name := component.get('name'), str) or not manifest.COMPONENT_NAME.fullmatch(name)):
            raise ValueError('invalid plugin catalog component')
    licenses = record.pop('licenses')
    del record['schema']
    return record, licenses


def _version_entries(package_dir):
    return (entry for entry in package_dir.glob('*') if library.VERSION.fullmatch(entry.name))


def _payload_path(entry):
    if entry.is_symlink():
        raise ValueError('plugin library version directory cannot be a link')
    payload = entry / PAYLOAD
    if payload.is_symlink():
        raise ValueError('plugin library payload cannot be a link')
    return payload


def _versions(package_dir, identifier, *, available_only=False):
    for entry in _version_entries(package_dir):
        payload = _payload_path(entry)
        if available_only and not payload.is_file():
            continue
        yield entry.name, _read_metadata(entry, f'{identifier}@{entry.name}')[0]


def _packages(root):
    namespaces = (path for path in root.glob('*')
                  if (path.name == LOCAL or re.fullmatch(library.NAME, path.name))
                  and len(path.name) <= 64 and path.is_dir() and not path.is_symlink())
    for namespace in namespaces:
        for package_dir in namespace.glob('*'):
            name = package_dir.name
            if not re.fullmatch(library.NAME, name) or len(name) > 64 or not package_dir.is_dir():
                continue
            if package_dir.is_symlink():
                raise ValueError('plugin library package directory cannot be a link')
            identifier = name if namespace.name == LOCAL else f'{namespace.name}/{name}'
            yield identifier, package_dir


def descriptions(root):
    root = Path(root).expanduser().resolve()
    for identifier, package_dir in _packages(root):
        yield from (description for _, description in _versions(package_dir, identifier, available_only=True))


def _read_presentation(entry):
    try:
        # Backfill publishes with an atomic hard link from a staged sibling.
        raw, _ = library._read_bytes(entry / PRESENTATION, MAX_PRESENTATION_BYTES, allow_hardlinks=True)
    except FileNotFoundError:
        return None
    result = presentation.index(manifest.decode(raw))
    if result is None:
        raise ValueError('invalid plugin presentation metadata')
    return result


def detail(root, identifier, version):
    """Read the metadata for one locally available plugin version."""
    root = Path(root).expanduser().resolve()
    entry = _package_directory(root, identifier) / version
    if not _payload_path(entry).is_file():
        return None
    description, licenses = _read_metadata(entry, f'{identifier}@{version}')
    try:
        indexed = _read_presentation(entry)
    except (OSError, ValueError):
        indexed = None
    names = sorted(name for name in licenses if license_files._family(name)) if isinstance(licenses, dict) else []
    return {**description, 'presentation': indexed or {}, 'license_files': names}


def refresh_metadata(root):
    """Backfill absent presentation sidecars using installed package ZIPs."""
    root = Path(root).expanduser().resolve()
    result = {'updated': 0, 'skipped': 0, 'errors': []}
    for identifier, package_dir in _packages(root):
        for entry in _version_entries(package_dir):
            ref = f'{identifier}@{entry.name}'
            try:
                payload = _payload_path(entry)
                if _read_presentation(entry) is not None:
                    result['skipped'] += 1
                    continue
                description, _ = _read_metadata(entry, ref)
                files = library._archive_files(library._read_bytes(payload, library.MAX_RECORD_BYTES)[0])
                indexed = presentation.extract(files, description['components'])
                with tempfile.TemporaryDirectory(prefix='.presentation-', dir=entry) as staging:
                    staged = Path(staging) / PRESENTATION
                    staged.write_text(library._json(indexed) + '\n', encoding='utf-8')
                    os.link(staged, entry / PRESENTATION)
            except FileExistsError:
                result['skipped'] += 1
            except (KeyError, OSError, TypeError, ValueError) as exc:
                result['errors'].append({'ref': ref, 'error': str(exc)})
            else:
                result['updated'] += 1
    return result


def load(root, identifier, version):
    root = Path(root).expanduser().resolve()
    entry = _package_directory(root, identifier) / version
    if entry.is_symlink():
        raise ValueError('plugin library version directory cannot be a link')
    description, licenses = _read_metadata(entry, f'{identifier}@{version}')
    payload = library._archive_files(library._read_bytes(entry / PAYLOAD, library.MAX_RECORD_BYTES)[0])
    notices = license_files.restore(root, licenses)
    if payload.keys() & notices.keys():
        raise ValueError('plugin payload overlaps its shared license files')
    package = library._package(
        payload | notices, source=description['source'], version=version, publisher=identifier.rpartition('/')[0] or None,
    )
    if package.describe() != description:
        raise ValueError('plugin library content does not match its pinned identity')
    return package


def _version_key(version):
    return tuple(map(int, version.split('.')))


def _next_version(versions):
    latest = max(versions, key=_version_key, default=None)
    if latest is None:
        return library.INITIAL_VERSION
    major, minor, patch = _version_key(latest)
    return f'{major}.{minor}.{patch + 1}'


@contextmanager
def _lock_package(directory):
    directory.mkdir(parents=True, exist_ok=True)
    flags = os.O_CREAT | os.O_RDWR | getattr(os, 'O_NOFOLLOW', 0)
    with os.fdopen(os.open(directory / '.versions.lock', flags, 0o600), 'r+b') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def _reservations(directory):
    try:
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
        with os.fdopen(os.open(directory / RESERVATIONS, flags), 'rb') as stream:
            values = manifest.decode(stream.read())
    except FileNotFoundError:
        return {}
    if (not isinstance(values, dict)
            or any(not token or not isinstance(version, str) or not library.VERSION.fullmatch(version)
                   for token, version in values.items())
            or len(values) != len(set(values.values()))):
        raise ValueError('invalid plugin version reservations')
    return values


def reserve_version(root, identifier, token):
    """Reserve an invisible version before evaluation, keeping the same ref on retry."""
    if not isinstance(token, str) or not token:
        raise ValueError('plugin version reservation needs a token')
    root = Path(root).expanduser().resolve()
    directory = _package_directory(root, library.plugin_identifier(identifier))
    with _lock_package(directory):
        reservations = _reservations(directory)
        if token in reservations:
            return reservations[token]
        selected = _next_version(chain((entry.name for entry in _version_entries(directory)),
                                       reservations.values()))
        reservations[token] = selected
        with tempfile.TemporaryDirectory(prefix='.reserve-', dir=directory) as temporary:
            staged = Path(temporary) / RESERVATIONS
            with staged.open('w', encoding='utf-8') as stream:
                stream.write(library._json(reservations) + '\n')
                stream.flush()
                os.fsync(stream.fileno())
            staged.replace(directory / RESERVATIONS)
        fd = os.open(directory, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
        return selected


def _assign_version(directory, package, requested, reservations):
    if requested is not None:
        directory = directory / requested
        if directory.is_symlink():
            raise ValueError('plugin library version directory cannot be a link')
        if directory.exists():
            return requested, _read_metadata(directory, f'{package.identifier}@{requested}')[0]
        return requested, None

    versions = sorted(_versions(directory, package.identifier), key=lambda pair: _version_key(pair[0]), reverse=True)
    for version, description in versions:
        if description['sha256'] == package.sha256:
            return version, description
    return _next_version(chain((version for version, _ in versions), reservations.values())), None


def save(root, package, payload, notices, *, version, reservation=None):
    root = Path(root).expanduser().resolve()
    directory = _package_directory(root, package.identifier)
    with _lock_package(directory):
        reservations = _reservations(directory)
        if reservation is not None and (not isinstance(reservation, str) or version is None
                                        or reservations.get(reservation) != version):
            raise ValueError('plugin version does not match its reservation')
        selected, existing = _assign_version(directory, package, version, reservations)
        package = replace(package, version=selected)
        if existing is not None:
            if existing['sha256'] != package.sha256:
                raise ValueError(f'plugin {package.identifier} version {selected} already has different content')
            return load(root, package.identifier, selected)
        if reservation is None and selected in reservations.values():
            raise ValueError(f'plugin {package.identifier} version {selected} is reserved by a customization run')
        with tempfile.TemporaryDirectory(prefix='.import-', dir=directory) as temporary:
            staged = Path(temporary)
            metadata = {'schema': 2, **package.describe(), 'licenses': license_files.store(root, notices)}
            archive.write_files(payload, staged / PAYLOAD)
            (staged / METADATA).write_text(library._json(metadata) + '\n', encoding='utf-8')
            indexed = presentation.extract(payload, package.components)
            (staged / PRESENTATION).write_text(library._json(indexed) + '\n', encoding='utf-8')
            os.rename(staged, directory / selected)
        return package
