"""Keep the run's plugin inputs and publish the adopted plugin bundle."""
from __future__ import annotations

from pathlib import Path
import shutil
import tempfile

from harnessgrad.plugins import archive, install, library
from harnessgrad.plugins.bundle import SCHEMA, package_archive_path

from .contracts import read_json
from .store import atomic

MANIFEST = 'plugin-bundle.json'


def _pin_package(root, package):
    pins = root / 'plugin-pins'
    pins.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.pin-', dir=pins) as directory:
        temporary = Path(directory) / 'plugin.zip'
        archive.write(package, temporary)
        temporary.replace(pins / f'{package.sha256}.zip')


def pin_packages(root, refs, library_path):
    """Pin each explicitly configured package and yield it for the run catalog."""
    for ref in dict.fromkeys(refs):
        package = library.load(ref, library_path)
        _pin_package(root, package)
        yield ref, package


def load_package(root, catalog, ref, *, library_path):
    receipt = {key: catalog[ref][key] for key in library.RECEIPT_FIELDS}
    pinned = root / 'plugin-pins' / f"{receipt['sha256']}.zip"
    try:
        return archive.load(pinned, receipt)
    except FileNotFoundError:
        package = library.load(ref, library_path)
        if package.receipt() != receipt:
            raise ValueError('selected plugin no longer matches the run catalog')
        _pin_package(root, package)
        return package


def base_metadata(source, sha256):
    try:
        declaration = read_json(source / 'harness.json')
    except (OSError, ValueError):
        declaration = {}
    if not isinstance(declaration, dict):
        declaration = {}
    return {key: declaration.get(key) for key in ('name', 'version')} | {'sha256': sha256}


def _installation_plan(base, current):
    # Install appends new receipts after the surviving base receipts. Retain
    # exactly the prefixes that can survive in order, then install the suffix.
    keep = 0
    remove = []
    for receipt in base:
        if keep < len(current) and receipt == current[keep]:
            keep += 1
        else:
            remove.append(library.parse_reference(receipt['ref'])[0])
    return remove, current[keep:]


def publish(root, state):
    if state['source_changes_required']:
        return {'status': 'source_changes_required'}

    current = install.installed(state['current']['path'])
    remove, additions = _installation_plan(state['base_plugin_receipts'], current)
    # Discovered references are pinned on demand. The catalog receipt and its
    # matching ZIP survive replay even if the scheduler crashed before saving state.
    receipts = {row['ref']: {key: row[key] for key in library.RECEIPT_FIELDS}
                for row in state.get('plugin_catalog', [])}
    receipts.update(state['plugin_pins'])
    plugins = []
    for receipt in additions:
        ref = receipt['ref']
        pin = receipts.get(ref)
        if pin is None or any(receipt[key] != pin[key] for key in library.RECEIPT_FIELDS):
            return {'status': 'package_unavailable', 'ref': ref}
        plugins.append({**pin, 'archive': package_archive_path(ref)})

    manifest = {'schema': SCHEMA, 'base_harness': state['base_harness'],
                'harness_sha256': state['current']['sha256'], 'plugins': plugins, 'remove': remove}
    destination = root / 'delivery'
    if destination.exists():
        if read_json(destination / MANIFEST) != manifest:
            raise ValueError('plugin delivery already exists for another result')
    else:
        pins_root = root / 'plugin-pins'
        pins_root.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix='.delivery-', dir=pins_root) as directory:
            staged = Path(directory) / 'output'
            (staged / 'plugins').mkdir(parents=True)
            for plugin in plugins:
                source = pins_root / f"{plugin['sha256']}.zip"
                if source.is_symlink() or not source.is_file():
                    return {'status': 'package_unavailable', 'ref': plugin['ref']}
                shutil.copyfile(source, staged / plugin['archive'])
            atomic(staged / MANIFEST, manifest)
            staged.rename(destination)
    return {'status': 'ready', 'manifest': f'delivery/{MANIFEST}'}
