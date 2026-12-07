"""Exercise official plugin operations through the CLI with an offline Release."""
from __future__ import annotations

import io
import json
from pathlib import Path

import pytest

from harnessgrad.cli import main
from harnessgrad.plugins import catalog, library

ROOT = Path(__file__).resolve().parents[2]


def test_catalog_index_is_independent_of_the_archive_limit(tmp_path, monkeypatch):
    index = json.dumps({'schema': 1, 'plugins': []}).encode()
    index_path = tmp_path / 'catalog.json'
    index_path.write_bytes(index)

    class Opener:
        def open(self, request, *, timeout):
            return io.BytesIO(index)

    monkeypatch.setattr(catalog, 'build_opener', lambda *_: Opener())
    monkeypatch.setattr(library, 'MAX_RECORD_BYTES', 8)
    assert catalog._read_index(index_path) == {}
    assert catalog._download_index() == (index, {})
    with pytest.raises(ValueError, match='size limit'):
        catalog._fetch(catalog._ASSET_PREFIX + 'plugins-test/package.zip', library.MAX_RECORD_BYTES)


def test_official_cli_discovers_then_downloads_only_selected_package(tmp_path, monkeypatch, capsys):
    maintainer = tmp_path / 'maintainer'
    skill = ROOT / 'tests/fixtures/plugins/unit-check'
    package = library.import_package(skill, maintainer, publisher='fixture')
    ref = package.receipt()['ref']
    base = ROOT / 'base_harness/codex'

    def cli(*args):
        assert main(['customize', 'plugins', *map(str, args)]) == 0
        return json.loads(capsys.readouterr().out)

    entry = cli('catalog-entry', ref, '--library', maintainer, '--description', 'Check compatible units.',
                '--domain', 'general', '--category', 'data-analysis', '--license', 'MIT',
                '--upstream-repository', 'https://github.com/fixture/skills', '--upstream-commit', 'a' * 40,
                '--upstream-path', 'skills/unit-check', '--release-tag', 'plugins-fixture')
    zip_path = tmp_path / catalog.asset_filename(ref)
    cli('export', ref, '--library', maintainer, '--output', zip_path)

    unused = library.import_package(skill, maintainer, publisher='another-fixture')
    unused_entry = catalog.make_entry(unused, description=entry['description'], domains=entry['domains'],
                                      categories=entry['categories'], license=entry['license'],
                                      upstream=entry['upstream'], release_tag='plugins-fixture')
    index = json.dumps({'schema': 1, 'plugins': [entry, unused_entry]}).encode()
    responses = {catalog._INDEX_URL: index, entry['download_url']: zip_path.read_bytes()}
    requested = []

    def fetch(url, limit):
        requested.append(url)
        return responses[url]

    monkeypatch.delenv('HG_PLUGIN_CATALOG_OFFLINE', raising=False)
    monkeypatch.setattr(catalog, '_fetch', fetch)
    local = tmp_path / 'local'
    monkeypatch.setenv('HG_PLUGIN_LIBRARY', str(local))
    rows = cli('list')
    assert {row['ref'] for row in rows} == {ref, unused.receipt()['ref']}
    details = cli('show', ref, '--harness', base)
    assert details['official'] is True and details['local'] is False
    assert details['missing_capabilities'] == []
    assert requested == [catalog._INDEX_URL]
    assert library.list_plugins(local) == []

    result = cli('install', '--harness', base, '--output', tmp_path / 'candidate', '--plugin', ref)
    assert result['plugins'][0]['ref'] == ref
    assert result['plugins'][0]['codex_plugin'] == 'unit-check@fixture'
    assert library.load(ref, local).receipt() == package.receipt()
    assert cli('show', ref)['local'] is True
    assert requested == [catalog._INDEX_URL, entry['download_url']]

    cli('export', ref, '--output', tmp_path / 'cached.zip')
    assert requested == [catalog._INDEX_URL, entry['download_url']]

    cli('install', '--harness', base, '--output', tmp_path / 'cold-candidate', '--plugin', ref,
        '--library', tmp_path / 'cold-library')
    assert requested == [catalog._INDEX_URL, entry['download_url']] * 2
