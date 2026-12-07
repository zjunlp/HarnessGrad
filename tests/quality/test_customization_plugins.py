"""Offline coverage for the library's CLI, content pinning and safe imports."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import zipfile

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import artifacts
from harnessgrad.plugins import archive, assembly, bundle, install, library as plugin_library, local_store, workbench

ROOT = Path(__file__).resolve().parents[2]
UNIT_CHECK = 'unit-check@1.0.0'
LOCAL_MARKET = Path('plugins/.harnessgrad-marketplaces/local')
SKILL = b'---\nname: compare-readings\ndescription: Compare fixture readings.\n---\nRead references/units.txt.\n'
LICENSE = b'Copyright 2026 Fixture Authors\n\nPermission to use this fixture.\n'


def _cli(*args):
    return subprocess.run([sys.executable, '-B', '-m', 'harnessgrad.cli', 'customize',
                           'plugins', *map(str, args)], cwd=ROOT, capture_output=True,
                          env={**os.environ, 'HG_PLUGIN_CATALOG_OFFLINE': '1'}, text=True, check=True, timeout=15)


def test_import_list_and_install_use_a_pinned_snapshot(tmp_path, unit_check_library):
    library = unit_check_library
    source = tmp_path / 'skill.zip'
    with zipfile.ZipFile(source, 'w') as archive:
        archive.writestr('compare-readings/SKILL.md', SKILL)
        archive.writestr('compare-readings/references/units.txt', '1 m = 100 cm')
    package = json.loads(_cli('import', source, '--library', library).stdout)
    assert package['ref'] == 'compare-readings@0.1.0'
    source.unlink()
    listed = json.loads(_cli('list', '--library', library).stdout)
    assert {row['ref'] for row in listed if row['local']} == {UNIT_CHECK, package['ref']}

    for name, directory in (('codex', LOCAL_MARKET / 'packages/compare-readings/skills'), ('claude-code', 'skills'),
                            ('deepseek-harness', 'skills'), ('opencode', '.opencode/skills'),
                            ('openclaw', 'skills')):
        base = ROOT / 'base_harness' / name
        output = tmp_path / name
        result = json.loads(_cli('install', '--harness', base, '--output', output,
            '--library', library, '--plugin', UNIT_CHECK, '--plugin', package['ref']).stdout)
        assert result['sha256'] == identity(output)
        assert json.loads((output / plugin_library.RECEIPT).read_text()) == result['plugins']
        assert (output / directory / 'compare-readings/SKILL.md').read_bytes() == SKILL
        assert (output / directory / 'compare-readings/references/units.txt').read_text() == '1 m = 100 cm'
        assert not (base / directory / 'compare-readings').exists()

    payload = library / '_local/compare-readings/0.1.0/package.zip'
    with zipfile.ZipFile(payload, 'w') as tampered:
        tampered.writestr('SKILL.md', SKILL)
        tampered.writestr('references/units.txt', b'1 m = 500 cm')
    with pytest.raises(ValueError, match='does not match its pinned identity'):
        plugin_library.load(package['ref'], library)


def test_list_uses_catalog_metadata_without_reading_packages(tmp_path, monkeypatch):
    source = tmp_path / 'source'
    source.mkdir()
    (source / 'SKILL.md').write_bytes(SKILL)
    (source / 'LICENSE').write_bytes(LICENSE)
    library = tmp_path / 'library'
    package = plugin_library.import_package(source, library)
    description = package.describe()
    version = library / '_local/compare-readings/0.1.0'
    assert (version / 'metadata.json').is_file()
    read_bytes = plugin_library._read_bytes

    def unexpected_package_access(*args, **kwargs):
        pytest.fail('Listing the catalog should not read or hash full packages')

    def read_metadata(path, *args, **kwargs):
        path = Path(path)
        if path.name == 'package.zip' or '.licenses' in path.parts:
            unexpected_package_access()
        return read_bytes(path, *args, **kwargs)

    for method in ('load', '_directory_files', '_package'):
        monkeypatch.setattr(plugin_library, method, unexpected_package_access)
    monkeypatch.setattr(plugin_library, '_read_bytes', read_metadata)

    assert plugin_library.list_plugins(library) == [description]
    assert plugin_library.list_plugins() == []
    (version / 'package.zip').unlink()
    assert plugin_library.list_plugins(library) == []


def test_obsolete_sha_references_and_flat_records_are_unsupported(tmp_path):
    library = tmp_path / 'library'
    library.mkdir()
    obsolete_ref = f"compare-readings@{'0' * 64}"
    (library / f'{obsolete_ref}.json').write_text('obsolete flat package payload')

    with pytest.raises(ValueError, match='version'):
        plugin_library.load(obsolete_ref, library)
    assert plugin_library.list_plugins(library) == plugin_library.list_plugins()


def test_package_versions_are_readable_and_immutable(tmp_path):
    library = tmp_path / 'library'
    source = tmp_path / 'source'
    source.mkdir()
    skill = source / 'SKILL.md'
    skill.write_bytes(SKILL)

    def import_version(**arguments):
        return plugin_library.import_package(source, library, publisher='fixture', **arguments)

    first = import_version()
    assert first.receipt()['ref'] == 'fixture/compare-readings@0.1.0'
    assert import_version() == first

    skill.write_bytes(SKILL + b'Use a different comparison.\n')
    with pytest.raises(ValueError, match='version|already exists'):
        import_version(version='0.1.0')
    assert plugin_library.load(first.receipt()['ref'], library) == first
    second = import_version()
    assert second.receipt()['ref'] == 'fixture/compare-readings@0.1.1'
    assert second.sha256 != first.sha256

    skill.write_bytes(SKILL)
    assert import_version() == first
    explicit = json.loads(_cli('import', source, '--library', library, '--publisher', 'fixture',
                               '--version', '2.1.0').stdout)
    assert explicit['ref'] == 'fixture/compare-readings@2.1.0'
    assert explicit['sha256'] == first.sha256

    skill.write_bytes(SKILL + b'A third comparison.\n')
    assert import_version().receipt()['ref'] == 'fixture/compare-readings@2.1.1'


def test_reserving_draft_versions_is_concurrent_idempotent_and_private(tmp_path):
    library = tmp_path / 'library'
    source = tmp_path / 'source'
    source.mkdir()
    (source / 'SKILL.md').write_bytes(SKILL)
    identifier = 'generated/compare-readings'
    first_token, second_token = 'a' * 32, 'b' * 32

    def reserve(token):
        return local_store.reserve_version(library, identifier, token)

    with ThreadPoolExecutor(max_workers=4) as executor:
        first, second, first_again, second_again = executor.map(
            reserve, (first_token, second_token, first_token, second_token),
        )
    assert first == first_again and second == second_again and first != second
    assert not plugin_library.list_plugins(library)

    with pytest.raises(ValueError, match='reserv'):
        plugin_library.import_package(source, library, publisher='generated', version=first)
    ordinary = plugin_library.import_package(source, library, publisher='generated')
    assert ordinary.version not in {first, second}

    # Use a distinct, frozen draft payload and publish the exact reserved version.
    files = {'SKILL.md': (SKILL + b'Compare calibrated observations.\n', False)}
    draft = plugin_library._package(files, source={'kind': 'generated'}, publisher='generated', version=first)
    with pytest.raises(ValueError, match='reserv'):
        local_store.save(library, draft, files, {}, version=first, reservation=second_token)
    promoted = local_store.save(library, draft, files, {}, version=first, reservation=first_token)
    assert promoted == draft
    assert local_store.save(library, draft, files, {}, version=first, reservation=first_token) == promoted
    assert plugin_library.load(promoted.receipt()['ref'], library) == promoted
    assert {row['ref'] for row in plugin_library.list_plugins(library)} == {
        ordinary.receipt()['ref'], promoted.receipt()['ref'],
    }


def test_identical_licenses_are_shared_locally_and_restored_in_each_export(tmp_path):
    library = tmp_path / 'library'
    license_digest = hashlib.sha256(LICENSE).hexdigest()
    refs = []
    for name in ('compare-readings', 'summarize-readings'):
        source = tmp_path / name
        source.mkdir()
        (source / 'SKILL.md').write_bytes(SKILL.replace(b'name: compare-readings', f'name: {name}'.encode()))
        (source / 'LICENSE.md').write_bytes(LICENSE)
        package = plugin_library.import_package(source, library, publisher='fixture')
        refs.append(package.receipt()['ref'])
        version = library / 'fixture' / name / '0.1.0'
        metadata = json.loads((version / 'metadata.json').read_text())
        assert metadata['schema'] == 2
        assert metadata['licenses'] == {'LICENSE.md': license_digest}
        with zipfile.ZipFile(version / 'package.zip') as payload:
            assert payload.namelist() == ['SKILL.md']

        exported = tmp_path / f'{name}.zip'
        _cli('export', package.receipt()['ref'], '--library', library, '--output', exported)
        with zipfile.ZipFile(exported) as payload:
            assert payload.read('LICENSE.md') == LICENSE
        assert archive.load(exported, package.describe()) == package
        reimported = plugin_library.import_package(exported, tmp_path / 'reimported', publisher='fixture')
        assert reimported.receipt() == package.receipt()

    licenses = library / '.licenses'
    assert [path.name for path in licenses.iterdir()] == [license_digest]
    (licenses / license_digest).write_bytes(LICENSE + b'Modified text.\n')
    with pytest.raises(ValueError, match='does not match its pinned identity'):
        plugin_library.load(refs[0], library)


@pytest.mark.parametrize('portable_manifest', [False, True])
def test_standalone_zip_keeps_requirements_declared_during_import(tmp_path, portable_manifest):
    library = tmp_path / 'library'
    source = tmp_path / 'source'
    source.mkdir()
    (source / 'SKILL.md').write_bytes(SKILL)
    if portable_manifest:
        (source / 'plugin.json').write_text(json.dumps({
            'schema': 'harnessgrad.plugin.v1', 'name': 'compare-readings',
            'description': 'Fixture with an existing portable manifest.',
            'requirements': {'external_knowledge': True, 'network': False},
            'components': [{'kind': 'skill', 'name': 'compare-readings', 'path': '.'}],
        }))

    imported = json.loads(_cli('import', source, '--library', library, '--requires-network').stdout)
    exported = tmp_path / 'compare-readings.zip'
    _cli('export', imported['ref'], '--library', library, '--output', exported)
    with zipfile.ZipFile(exported) as payload:
        encoded = json.loads(payload.read('plugin.json'))
    assert encoded['requirements'] == {'external_knowledge': True, 'network': True}
    if portable_manifest:
        preserved = json.loads((source / 'plugin.json').read_text())
        assert encoded['description'] == preserved['description']
        assert encoded['components'] == preserved['components']

    reopened_library = tmp_path / 'reimported'
    reimported = _cli('import', exported, '--library', reopened_library)
    selected = plugin_library.load(json.loads(reimported.stdout)['ref'], reopened_library)
    assert selected.external_knowledge and selected.network
    assert selected.sha256 == imported['sha256']


@pytest.mark.parametrize('with_executable', [False, True])
def test_plugin_zip_preserves_pinned_package(tmp_path, monkeypatch, unit_check_library, with_executable):
    if with_executable:
        source = tmp_path / 'source'
        source.mkdir()
        executable = source / 'check.sh'
        executable.write_bytes(b'#!/bin/sh\n')
        executable.chmod(0o755)
        (source / 'SKILL.md').write_bytes(SKILL)
        package = plugin_library.import_package(
            source, tmp_path / 'library', external_knowledge=True, network=True)
    else:
        package = plugin_library.load(UNIT_CHECK, unit_check_library)

    build_package = plugin_library._package
    verifications = []

    def count_verification(*args, **kwargs):
        verifications.append(True)
        return build_package(*args, **kwargs)

    monkeypatch.setattr(plugin_library, '_package', count_verification)
    destination = tmp_path / 'package.zip'
    repeat = tmp_path / 'repeat.zip'
    archive.write(package, destination)
    archive.write(package, repeat)
    assert destination.read_bytes() == repeat.read_bytes()
    assert not verifications
    with zipfile.ZipFile(destination) as exported:
        assert exported.namelist() == sorted(package.files)
        if with_executable:
            assert exported.getinfo('check.sh').external_attr >> 16 & 0o111
            assert not exported.getinfo('SKILL.md').external_attr >> 16 & 0o111

    assert archive.load(destination, package.describe()) == package
    assert verifications == [True]
    with pytest.raises(ValueError, match='does not match its pinned identity'):
        archive.load(destination, {**package.receipt(), 'sha256': '0' * 64})


def test_install_bundle_cli_reproduces_the_pinned_harness(tmp_path, unit_check_library):
    base = tmp_path / 'base'
    base_sha, _ = assembly.assemble(ROOT / 'base_harness/codex', base, [UNIT_CHECK], library=unit_check_library)
    source = tmp_path / 'skill'
    source.mkdir()
    (source / 'SKILL.md').write_bytes(SKILL)
    library = tmp_path / 'library'
    package = plugin_library.import_package(source, library)
    receipt = package.receipt()
    candidate_sha, expected = assembly.assemble(
        base, tmp_path / 'candidate', [receipt['ref']], library=library, remove=['unit-check'])
    manifest_path = tmp_path / 'plugin-bundle.json'
    relative = f"plugins/{receipt['ref']}.zip"
    (tmp_path / 'plugins').mkdir()
    archive.write(package, tmp_path / relative)
    base_manifest = json.loads((base / 'harness.json').read_text())
    manifest_path.write_text(json.dumps({
        'schema': bundle.SCHEMA,
        'base_harness': {'name': base_manifest['name'], 'version': base_manifest['version'], 'sha256': base_sha},
        'harness_sha256': candidate_sha,
        'plugins': [{**receipt, 'archive': relative}],
        'remove': ['unit-check'],
    }))
    output = tmp_path / 'reinstalled'
    result = json.loads(_cli('install', '--harness', base, '--output', output, '--bundle', manifest_path).stdout)
    assert result['sha256'] == identity(output) == candidate_sha
    assert result['plugins'] == expected
    assert not (output / LOCAL_MARKET / 'packages/unit-check').exists()


def test_plugin_metadata_is_independent_of_the_archive_limit(tmp_path, unit_check_library, monkeypatch):
    package = plugin_library.load(UNIT_CHECK, unit_check_library)
    base = ROOT / 'base_harness/codex'
    candidate = tmp_path / 'candidate'
    candidate_sha, receipts = assembly.assemble(base, candidate, [UNIT_CHECK], library=unit_check_library)
    base_manifest = json.loads((base / 'harness.json').read_text())
    manifest = {
        'schema': bundle.SCHEMA,
        'base_harness': {'name': base_manifest['name'], 'version': base_manifest['version'], 'sha256': identity(base)},
        'harness_sha256': candidate_sha,
        'plugins': [{**package.receipt(), 'archive': bundle.package_archive_path(UNIT_CHECK)}],
        'remove': [],
    }
    manifest_path = tmp_path / 'plugin-bundle.json'
    manifest_path.write_text(json.dumps(manifest))

    monkeypatch.setattr(plugin_library, 'MAX_RECORD_BYTES', 32)
    assert plugin_library.list_plugins(unit_check_library) == [package.describe()]
    assert install.installed(candidate) == receipts
    install.check_loading(candidate)
    assert bundle.read_manifest(manifest_path) == manifest
    with pytest.raises(ValueError, match='size limit'):
        plugin_library.load(UNIT_CHECK, unit_check_library)


def test_install_bundle_rejects_mismatches_before_publishing(tmp_path, unit_check_library):
    base = ROOT / 'base_harness/codex'
    base_manifest = json.loads((base / 'harness.json').read_text())
    package = plugin_library.load(UNIT_CHECK, unit_check_library)
    relative = f'plugins/{UNIT_CHECK}.zip'
    (tmp_path / 'plugins').mkdir()
    archive_path = tmp_path / relative
    archive.write(package, archive_path)
    candidate_sha, _ = assembly.assemble(base, tmp_path / 'candidate', [UNIT_CHECK], library=unit_check_library)
    row = {**package.receipt(), 'archive': relative}
    base_record = {'name': base_manifest['name'], 'version': base_manifest['version'], 'sha256': identity(base)}
    lock = {'schema': bundle.SCHEMA, 'base_harness': base_record, 'harness_sha256': candidate_sha,
            'plugins': [row], 'remove': []}
    manifest_path = tmp_path / 'plugin-bundle.json'
    output = tmp_path / 'reinstalled'
    for altered, message in [
            ({**lock, 'base_harness': {**base_record, 'sha256': '0' * 64}}, 'base Harness content'),
            ({**lock, 'harness_sha256': '0' * 64}, 'assembled Harness content'),
            ({**lock, 'plugins': [{**row, 'archive': '../package.zip'}]}, 'invalid plugin archive path'),
    ]:
        manifest_path.write_text(json.dumps(altered))
        with pytest.raises(ValueError, match=message):
            bundle.install(manifest_path, base, output)
        assert not output.exists()

    manifest_path.write_text(json.dumps(lock))
    with zipfile.ZipFile(archive_path, 'w') as tampered:
        tampered.writestr('SKILL.md', package.files['SKILL.md'][0] + b'Tampered.\n')
    with pytest.raises(ValueError, match='plugin archive content does not match its pinned identity'):
        bundle.install(manifest_path, base, output)
    assert not output.exists()


def test_empty_bundle_verifies_the_unchanged_harness_once(tmp_path, monkeypatch):
    base = ROOT / 'base_harness/codex'
    base_manifest = json.loads((base / 'harness.json').read_text())
    sha = identity(base)
    manifest_path = tmp_path / 'plugin-bundle.json'
    manifest_path.write_text(json.dumps({
        'schema': bundle.SCHEMA,
        'base_harness': {'name': base_manifest['name'], 'version': base_manifest['version'], 'sha256': sha},
        'harness_sha256': sha,
        'plugins': [],
        'remove': [],
    }))
    hashed = []

    def count_identity(path):
        hashed.append(path)
        return identity(path)

    monkeypatch.setattr(assembly, 'identity', count_identity)
    result = bundle.install(manifest_path, base, tmp_path / 'unchanged')
    assert result == (sha, [])
    assert len(hashed) == 1


def test_conflicts_leave_no_partial_harness(tmp_path, unit_check_library):
    base = tmp_path / 'base'
    (base / 'skills').mkdir(parents=True)
    (base / 'harness.json').write_text(json.dumps({
        'name': 'arbitrary-name',
        'plugin_capabilities': {'skill': {'format': 'agent-skills', 'directory': 'skills'}},
    }))
    (base / 'skills/unit-check.md').write_text('existing')
    output = tmp_path / 'output'
    with pytest.raises(ValueError, match='already exists or overlaps'):
        assembly.assemble(base, output, [UNIT_CHECK], library=unit_check_library)
    assert not output.exists()
    (base / 'skills/unit-check.md').unlink()
    output.mkdir()
    marker = output / 'existing'
    marker.write_text('preserve this')
    with pytest.raises(FileExistsError):
        assembly.assemble(base, output, [UNIT_CHECK], library=unit_check_library)
    assert marker.read_text() == 'preserve this'


def test_codex_marketplace_rejects_conflicting_native_config(tmp_path, unit_check_library):
    base = tmp_path / 'base'
    base.mkdir()
    template = ROOT / 'base_harness/codex/harness.json'
    (base / 'harness.json').write_bytes(template.read_bytes())
    output = tmp_path / 'output'
    config_path = base / 'config.toml'
    config = '[marketplaces.local]\nsource_type = "local"\nsource = "plugins/manual"\n'
    config_path.write_text(config)
    with pytest.raises(ValueError, match='marketplace already has a different source'):
        assembly.assemble(base, output, [UNIT_CHECK], library=unit_check_library)
    assert not output.exists()
    config = config.replace('plugins/manual', LOCAL_MARKET.as_posix())
    config += '[plugins."unit-check@local"]\nenabled = true\n'
    config_path.write_text(config)
    with pytest.raises(ValueError, match='plugin already has a manual registration'):
        assembly.assemble(base, output, [UNIT_CHECK], library=unit_check_library)
    assert not output.exists()
    config_path.write_text(config.replace('unit-check@local', 'other@manual').replace('true', 'false'))
    assembly.assemble(base, output, [UNIT_CHECK], library=unit_check_library)
    assert (output / 'config.toml').read_bytes() == config_path.read_bytes()


def test_import_rejects_archive_path_escape(tmp_path):
    source = tmp_path / 'skill.zip'
    with zipfile.ZipFile(source, 'w') as archive:
        archive.writestr('SKILL.md', SKILL)
        archive.writestr('../outside', 'not a skill file')
    library = tmp_path / 'library'
    with pytest.raises(ValueError, match='unsupported file path'):
        plugin_library.import_package(source, library)
    assert not library.exists()
    assert not (tmp_path / 'outside').exists()


def test_import_reads_the_pinned_git_tree(tmp_path):
    source = tmp_path / 'repository'
    source.mkdir()
    skill = source / 'skills/compare-readings/SKILL.md'
    skill.parent.mkdir(parents=True)
    skill.write_bytes(SKILL)
    license_file = source / 'LICENSE.md'
    license_file.write_bytes(LICENSE)

    def git(*args):
        return subprocess.check_output(['git', '-C', str(source), '-c', 'user.name=Fixture',
            '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', *args],
            stderr=subprocess.DEVNULL, text=True).strip()

    git('init')
    git('add', 'skills', 'LICENSE.md')
    git('commit', '-m', 'Pin fixture Skill')
    commit = git('rev-parse', 'HEAD')
    skill.write_text('dirty working copy')
    license_file.write_text('dirty working copy license')
    package = plugin_library.import_package(
        source, tmp_path / 'library', commit=commit, subdir='skills/compare-readings')
    assert package.files['SKILL.md'][0] == SKILL
    assert package.files['LICENSE.md'] == (LICENSE, False)
    assert package.source['commit'] == commit


def test_admission_uses_loading_capability_not_harness_name(tmp_path, unit_check_library):
    base = tmp_path / 'custom'
    base.mkdir()
    target_manifest = base / 'harness.json'
    target_manifest.write_text('{"name":"codex"}')
    dest = tmp_path / 'unsupported'
    with pytest.raises(ValueError, match='skill:agent-skills'):
        assembly.assemble(base, dest, [UNIT_CHECK], library=unit_check_library)
    assert not dest.exists()

    target_manifest.write_text(json.dumps({
        'name': 'another-harness',
        'plugin_capabilities': {'skill': {'format': 'agent-skills', 'directory': 'agent-config/skills'}},
    }))
    dest = tmp_path / 'configured'
    assembly.assemble(base, dest, [UNIT_CHECK], library=unit_check_library)
    assert (dest / 'agent-config/skills/unit-check/SKILL.md').is_file()
    assert not (dest / 'skills').exists()


def _python_fixture(tmp_path):
    base = tmp_path / 'custom-python'
    base.mkdir()
    (base / 'harness.json').write_text(json.dumps({
        'name': 'custom-python',
        'plugin_capabilities': {
            'tool': {'format': 'miniagent-python'}, 'hook': {'format': 'miniagent-python'},
            'workbench': {'format': 'static-html'},
        },
    }))
    return base


def test_multicomponent_package_rejects_missing_capability_atomically(
        tmp_path, unit_check_library, delivery_check_library):
    ref = 'delivery-check@1.0.0'
    codex = ROOT / 'base_harness' / 'codex'
    details = json.loads(_cli('show', ref, '--harness', codex, '--library', delivery_check_library).stdout)
    assert details['missing_capabilities'] == ['hook:miniagent-python', 'tool:miniagent-python']
    with pytest.raises(ValueError, match='hook:miniagent-python, tool:miniagent-python'):
        assembly.assemble(codex, tmp_path / 'unsupported', [ref, UNIT_CHECK], library=unit_check_library)
    assert not (tmp_path / 'unsupported').exists()

    candidate = tmp_path / 'installed'
    assembly.assemble(_python_fixture(tmp_path), candidate, [ref], library=delivery_check_library)
    removed = tmp_path / 'removed'
    _cli('uninstall', '--harness', candidate, '--plugin', 'delivery-check', '--output', removed)
    assert not (removed / plugin_library.RECEIPT).exists()
    assert not (removed / 'plugins/delivery-check').exists()
    changed = candidate / 'plugins/delivery-check/runtime/check.py'
    changed.write_text('keep candidate modification')
    with pytest.raises(ValueError, match='changed or removed'):
        assembly.assemble(candidate, tmp_path / 'must-conflict', [], remove=['delivery-check'])
    assert changed.read_text() == 'keep candidate modification'


def test_upgrade_only_replaces_the_selected_package(tmp_path, unit_check_library):
    library = unit_check_library
    source = tmp_path / 'external'
    source.mkdir()
    entry = source / 'SKILL.md'
    entry.write_bytes(SKILL)
    old = plugin_library.import_package(source, library).receipt()['ref']
    entry.write_bytes(SKILL + b'Compare all input units.\n')
    new = plugin_library.import_package(source, library).receipt()['ref']
    base = ROOT / 'base_harness' / 'codex'
    installed = tmp_path / 'installed'
    result = tmp_path / 'upgraded'
    assembly.assemble(base, installed, [UNIT_CHECK, old], library=library)
    _cli('upgrade', '--harness', installed, '--output', result, '--library', library, '--plugin', new)
    skill = LOCAL_MARKET / 'packages/compare-readings/skills/compare-readings/SKILL.md'
    assert (installed / skill).read_bytes() == SKILL
    assert (result / skill).read_bytes() == entry.read_bytes()
    assert (result / LOCAL_MARKET / 'packages/unit-check/skills/unit-check/SKILL.md').is_file()
    index = json.loads((result / LOCAL_MARKET / '.agents/plugins/marketplace.json').read_text())
    assert [item['name'] for item in index['plugins']] == ['compare-readings', 'unit-check']


def test_serves_only_the_installed_workbench_files(tmp_path, delivery_check_library):
    import threading
    from urllib.error import HTTPError
    from urllib.request import urlopen

    candidate = tmp_path / 'candidate'
    assembly.assemble(_python_fixture(tmp_path), candidate, ['delivery-check@1.0.0'], library=delivery_check_library)
    with workbench.server(candidate, 'delivery-check', 0) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            address = f'http://127.0.0.1:{server.server_port}'
            with urlopen(address, timeout=3) as response:
                assert b'<h1>Delivery check</h1>' in response.read()
                assert response.headers['X-Content-Type-Options'] == 'nosniff'
            with pytest.raises(HTTPError) as exc:
                urlopen(address + '/%2e%2e/harness.json', timeout=3)
            assert exc.value.code == 404
        finally:
            server.shutdown()
            thread.join(timeout=4)


@pytest.mark.parametrize('layout', ['.codex-plugin', '.claude-plugin'])
def test_import_external_plugin_converts_skills_and_mcp(layout, tmp_path):
    source = tmp_path / 'foreign'
    marker = source / layout / 'plugin.json'
    marker.parent.mkdir(parents=True)
    marker.write_text('{"name":"external-tools","skills":"./skills/"}')
    skill = source / 'skills/compare-readings/SKILL.md'
    skill.parent.mkdir(parents=True)
    skill.write_bytes(SKILL)
    (source / '.mcp.json').write_text(json.dumps({'mcpServers': {'reference': {
        'type': 'http', 'url': 'https://fixture.example.test/mcp',
        'headers': {'Authorization': 'Bearer ${HG_AGENT_TOOL_TOKEN}'}}}}))
    library = tmp_path / 'library'
    package = plugin_library.import_package(source, library)
    assert package.network and package.external_knowledge
    assert {row['kind'] for row in package.components} == {'skill', 'mcp'}
    assert package.components[-1]['config']['bearer_token_env_var'] == 'HG_AGENT_TOOL_TOKEN'
    assert '.mcp.json' not in package.files
    with pytest.raises(ValueError, match='forbidden by the evaluation protocol'):
        artifacts.assemble(ROOT / 'base_harness/codex', tmp_path / 'closed',
                           [package.receipt()['ref']], library=library,
                           protocol={'network': 'none', 'external_knowledge': False})
    assert not (tmp_path / 'closed').exists()
