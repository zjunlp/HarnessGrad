"""Reinstall the exact Harness version described by a delivered plugin bundle."""
from __future__ import annotations

from pathlib import Path
import re

from . import archive, assembly, library, manifest

SCHEMA = 'harnessgrad.plugin-bundle.v1'


def _sha256(value):
    return isinstance(value, str) and re.fullmatch('[0-9a-f]{64}', value) is not None


def _read_lock(path):
    raw, _ = library._read_bytes(path, library.MAX_RECORD_BYTES)
    lock = manifest.decode(raw)
    if (not isinstance(lock, dict)
            or lock.keys() != {'schema', 'base_harness', 'harness_sha256', 'plugins', 'remove'}
            or lock['schema'] != SCHEMA or not _sha256(lock['harness_sha256'])):
        raise ValueError('invalid plugin bundle manifest')
    base = lock['base_harness']
    if (not isinstance(base, dict) or base.keys() != {'name', 'version', 'sha256'}
            or not isinstance(base['name'], str) or not base['name']
            or not isinstance(base['version'], str) or not base['version']
            or not _sha256(base['sha256'])):
        raise ValueError('invalid base Harness in plugin bundle manifest')
    remove = lock['remove']
    if not isinstance(remove, list) or len(remove) != len({library.plugin_identifier(name) for name in remove}):
        raise ValueError('plugin bundle removal must name distinct plugins')
    rows = lock['plugins']
    if not isinstance(rows, list):
        raise ValueError('invalid plugin bundle package list')
    for row in rows:
        if (not isinstance(row, dict) or row.keys() != library.RECEIPT_FIELDS | {'archive'}
                or not _sha256(row['sha256'])
                or type(row['external_knowledge']) is not bool or type(row['network']) is not bool
                or (row['network'] and not row['external_knowledge'])):
            raise ValueError('invalid plugin bundle package receipt')
        if row['archive'] != package_archive_path(row['ref']):
            raise ValueError('invalid plugin archive path in bundle')
    library.references([row['ref'] for row in rows])
    return lock


def package_archive_path(ref):
    return 'plugins/' + library.reference_filename(ref, '.zip')


def install(path, source, destination):
    """Verify local plugin archives and publish a matching Harness copy."""
    path = Path(path)
    lock = _read_lock(path)
    receipts = {row['ref']: row for row in lock['plugins']}
    if receipts and (path.parent / 'plugins').is_symlink():
        raise ValueError('plugin bundle archive directory cannot be a link')

    def load_package(ref):
        row = receipts[ref]
        return archive.load(path.parent / row['archive'], row)

    return assembly.assemble(
        source, destination, list(receipts), remove=lock['remove'], load_package=load_package,
        expected_base=lock['base_harness'], expected_harness_sha256=lock['harness_sha256'])
