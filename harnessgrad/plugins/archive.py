"""Transfer verified plugin packages as ordinary ZIP files."""
from __future__ import annotations

import lzma
from pathlib import Path
import stat
import zipfile
import zlib

from . import library


def write(package: library.PluginPackage, destination: str | Path) -> None:
    """Write the package files with fixed ZIP metadata to a fresh destination."""
    write_files(package.files, destination)


def write_files(files: dict, destination: str | Path) -> None:
    with zipfile.ZipFile(destination, 'x', compression=zipfile.ZIP_STORED) as archive:
        for name, (content, executable) in sorted(files.items()):
            file = zipfile.ZipInfo(name)
            file.create_system = 3
            mode = stat.S_IFREG | (0o755 if executable else 0o644)
            file.external_attr = mode << 16
            archive.writestr(file, content)


def load(path: str | Path, receipt: dict) -> library.PluginPackage:
    """Verify a ZIP against a pinned package receipt."""
    path = Path(path)
    raw, _ = library._read_bytes(path, library.MAX_RECORD_BYTES)
    return load_bytes(raw, receipt, path=path)


def load_bytes(raw: bytes, receipt: dict, *, path: Path | None = None) -> library.PluginPackage:
    """Verify the same archive bytes that a caller will publish or send."""
    if not isinstance(receipt, dict) or not library.RECEIPT_FIELDS <= receipt.keys():
        raise ValueError('invalid plugin archive receipt')
    identifier, version = library.parse_reference(receipt['ref'])
    source = receipt.get('source', {'kind': 'zip'} if path is None else {'kind': 'zip', 'path': str(path.resolve())})
    if not isinstance(source, dict):
        raise ValueError('invalid plugin archive source')
    if len(raw) > library.MAX_RECORD_BYTES:
        raise ValueError('skill exceeds the size limit')
    try:
        files = library._archive_files(raw)
    except (lzma.LZMAError, zlib.error) as exc:
        raise ValueError('skill source must be a readable ZIP archive') from exc
    package = library._package(
        files, source=source,
        version=version, publisher=identifier.rpartition('/')[0] or None,
    )
    if package.receipt() != {key: receipt[key] for key in library.RECEIPT_FIELDS}:
        raise ValueError('plugin archive content does not match its pinned identity')
    return package
