"""Persist immutable local package versions and list their metadata."""
from __future__ import annotations

from dataclasses import replace
import errno
import os
from pathlib import Path
import re
import tempfile

from . import archive, library, license_files, manifest

LOCAL = '_local'
METADATA = 'metadata.json'
PAYLOAD = 'package.zip'


def _package_directory(root, identifier):
    publisher, _, name = identifier.rpartition('/')
    path = root / (publisher or LOCAL) / name
    if path.resolve() != path:
        raise ValueError('plugin library package directory cannot be a link')
    return path


def _read_metadata(entry, ref):
    raw, _ = library._read_bytes(entry / METADATA, library.MAX_RECORD_BYTES)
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


def _versions(package_dir, identifier, *, available_only=False):
    for entry in package_dir.glob('*'):
        if not library.VERSION.fullmatch(entry.name):
            continue
        if entry.is_symlink():
            raise ValueError('plugin library version directory cannot be a link')
        payload = entry / PAYLOAD
        if payload.is_symlink():
            raise ValueError('plugin library payload cannot be a link')
        if available_only and not payload.is_file():
            continue
        yield entry.name, _read_metadata(entry, f'{identifier}@{entry.name}')[0]


def descriptions(root):
    root = Path(root).expanduser().resolve()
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
            yield from (description for _, description in _versions(package_dir, identifier, available_only=True))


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


def _assign_version(directory, package, requested):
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
    if not versions:
        return library.INITIAL_VERSION, None
    major, minor, patch = _version_key(versions[0][0])
    return f'{major}.{minor}.{patch + 1}', None


def save(root, package, payload, notices, *, version):
    root = Path(root).expanduser().resolve()
    directory = _package_directory(root, package.identifier)
    while True:
        selected, existing = _assign_version(directory, package, version)
        package = replace(package, version=selected)
        if existing is not None:
            if existing['sha256'] != package.sha256:
                raise ValueError(f'plugin {package.identifier} version {selected} already has different content')
            return load(root, package.identifier, selected)
        directory.mkdir(parents=True, exist_ok=True)
        try:
            with tempfile.TemporaryDirectory(prefix='.import-', dir=directory) as temporary:
                staged = Path(temporary)
                metadata = {'schema': 2, **package.describe(), 'licenses': license_files.store(root, notices)}
                archive.write_files(payload, staged / PAYLOAD)
                (staged / METADATA).write_text(library._json(metadata) + '\n', encoding='utf-8')
                os.rename(staged, directory / selected)
        except OSError as exc:
            if exc.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                raise
        else:
            return package
