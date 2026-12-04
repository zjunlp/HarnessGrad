"""Materialize candidate-local Codex marketplaces for installed Agent Skills."""
from __future__ import annotations

from pathlib import Path, PurePosixPath
import tomllib

from . import library, manifest

ROOT = PurePosixPath('plugins/.harnessgrad-marketplaces')


def plugin_id(identifier):
    publisher, _, name = identifier.rpartition('/')
    return f"{name}@{publisher or 'local'}"


def plugin_directory(native_id):
    name, market = native_id.split('@')
    return ROOT / market / 'packages' / name


def _catalogs(rows):
    markets = {}
    for row in rows:
        if 'codex_plugin' not in row:
            continue
        name, market = row['codex_plugin'].split('@')
        markets.setdefault(market, []).append({
            'name': name, 'source': {'source': 'local', 'path': './packages/' + name},
        })
    return {market: {'name': market, 'plugins': sorted(entries, key=lambda entry: entry['name'])}
            for market, entries in markets.items()}


def _catalog_path(root, market):
    path = root / ROOT / market / '.agents/plugins/marketplace.json'
    if path.resolve() != path:
        raise ValueError(f'Codex marketplace must be a candidate-owned file: {market}')
    return path


def _read_catalog(path):
    try:
        data, _ = library._read_bytes(path, library.MAX_RECORD_BYTES)
    except FileNotFoundError:
        return None
    document = manifest.decode(data)
    if not isinstance(document, dict):
        raise ValueError('invalid candidate Codex marketplace')
    return document


def update(root, previous, rows):
    """Update the shared market derived from the packages' individual receipts."""
    root = Path(root).resolve()
    before, after = _catalogs(previous), _catalogs(rows)
    for market in sorted(before.keys() | after.keys()):
        if before.get(market) == after.get(market):
            continue
        path = _catalog_path(root, market)
        if _read_catalog(path) != before.get(market):
            raise ValueError(f'Codex marketplace conflicts with existing files: {market}')
        if market in after:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(library._json(after[market]) + '\n', encoding='utf-8')
        else:
            path.unlink()
            for parent in path.parents:
                if parent == root or any(parent.iterdir()):
                    break
                parent.rmdir()


def check(root, rows):
    """Check that generated markets agree with receipts and can be registered."""
    catalogs = _catalogs(rows)
    if not catalogs:
        return
    for market, expected in catalogs.items():
        if _read_catalog(_catalog_path(root, market)) != expected:
            raise ValueError(f'Codex marketplace disagrees with installed plugins: {market}')
    config = root / 'config.toml'
    if config.exists():
        raw, _ = library._read_bytes(config, library.MAX_RECORD_BYTES)
        settings = tomllib.loads(raw.decode('utf-8'))
        manual = settings.get('marketplaces', {})
        native_plugins = settings.get('plugins', {})
        if not isinstance(manual, dict) or not isinstance(native_plugins, dict):
            raise ValueError('Codex marketplaces and plugins configuration must be tables')
        for name in catalogs.keys() & manual.keys():
            spec = manual[name]
            location = (ROOT / name).as_posix()
            if (not isinstance(spec, dict) or spec.get('source_type') != 'local'
                    or spec.get('source') not in (location, './' + location, '${HARNESS_ROOT}/' + location)):
                raise ValueError(f'Codex marketplace already has a different source: {name}')
        for row in rows:
            native_id = row.get('codex_plugin')
            if native_id in native_plugins:
                raise ValueError(f'Codex plugin already has a manual registration: {native_id}')
