"""Transfer verified plugin packages as ordinary ZIP files."""
from __future__ import annotations

from pathlib import Path
import stat
import zipfile

from . import library


def write(package: library.PluginPackage, destination: str | Path) -> None:
    """Write the package files with fixed ZIP metadata to a fresh destination."""
    with zipfile.ZipFile(destination, 'x', compression=zipfile.ZIP_STORED) as archive:
        for name, (content, executable) in sorted(package.files.items()):
            file = zipfile.ZipInfo(name)
            file.create_system = 3
            mode = stat.S_IFREG | (0o755 if executable else 0o644)
            file.external_attr = mode << 16
            archive.writestr(file, content)


def load(path: str | Path, receipt: dict) -> library.PluginPackage:
    """Verify a ZIP against a pinned package receipt."""
    if not isinstance(receipt, dict) or not library.RECEIPT_FIELDS <= receipt.keys():
        raise ValueError('invalid plugin archive receipt')
    identifier, version = library.parse_reference(receipt['ref'])
    path = Path(path)
    source = receipt.get('source', {'kind': 'zip', 'path': str(path.resolve())})
    if not isinstance(source, dict):
        raise ValueError('invalid plugin archive source')

    raw, _ = library._read_bytes(path, library.MAX_RECORD_BYTES)
    package = library._package(
        library._archive_files(raw), source=source,
        external_knowledge=receipt['external_knowledge'], network=receipt['network'],
        version=version if '.' in version else None, publisher=identifier.rpartition('/')[0] or None,
    )
    if package.receipt() != {key: receipt[key] for key in library.RECEIPT_FIELDS}:
        raise ValueError('plugin archive content does not match its pinned identity')
    return package
