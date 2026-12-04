"""Offline coverage for the library's CLI, content pinning and safe imports."""
from __future__ import annotations

import base64
import json
from pathlib import Path
import subprocess
import sys
import zipfile

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import artifacts
from harnessgrad.plugins import archive, assembly, bundle, library as plugin_library, workbench

ROOT = Path(__file__).resolve().parents[2]
BUILTIN = 'unit-check@1.0.0'
LOCAL_MARKET = Path('plugins/.harnessgrad-marketplaces/local')
SKILL = b'---\nname: compare-readings\ndescription: Compare fixture readings.\n---\nRead references/units.txt.\n'


def _cli(*args):
    return subprocess.run([sys.executable, '-B', '-m', 'harnessgrad.cli', 'customize',
                           'plugins', *map(str, args)], cwd=ROOT, capture_output=True,
                          text=True, check=True, timeout=15)


def test_import_list_and_install_use_a_pinned_snapshot(tmp_path):
    library = tmp_path / 'library'
    source = tmp_path / 'skill.zip'
    with zipfile.ZipFile(source, 'w') as archive:
        archive.writestr('compare-readings/SKILL.md', SKILL)
        archive.writestr('compare-readings/references/units.txt', '1 m = 100 cm')
    package = json.loads(_cli('import', source, '--library', library).stdout)
    source.unlink()
    assert {row['ref'] for row in json.loads(_cli('list', '--library', library).stdout)} == {
        BUILTIN, 'delivery-check@1.0.0', package['ref']}

    for name, directory in (('codex', LOCAL_MARKET / 'packages/compare-readings/skills'), ('claude-code', 'skills'),
                            ('deepseek-harness', 'skills'), ('opencode', '.opencode/skills'),
                            ('openclaw', 'skills')):
        base = ROOT / 'base_harness' / name
        output = tmp_path / name
        result = json.loads(_cli('install', '--harness', base, '--output', output,
            '--library', library, '--plugin', BUILTIN, '--plugin', package['ref']).stdout)
        assert result['sha256'] == identity(output)
        assert json.loads((output / plugin_library.RECEIPT).read_text()) == result['plugins']
        assert (output / directory / 'compare-readings/SKILL.md').read_bytes() == SKILL
        assert (output / directory / 'compare-readings/references/units.txt').read_text() == '1 m = 100 cm'
        assert not (base / directory / 'compare-readings').exists()

    record = library / (package['ref'] + '.json')
    tampered = json.loads(record.read_text())
    tampered['files']['references/units.txt'][0] = base64.b64encode(b'1 m = 500 cm').decode('ascii')
    record.write_text(json.dumps(tampered))
    with pytest.raises(ValueError, match='does not match its pinned identity'):
        plugin_library.load(package['ref'], library)


def test_list_uses_catalog_metadata_without_reading_packages(tmp_path, monkeypatch):
    source = tmp_path / 'source'
    source.mkdir()
    (source / 'SKILL.md').write_bytes(SKILL)
    library = tmp_path / 'library'
    package = plugin_library.import_package(source, library)
    description = package.describe()
    filename = description['ref'] + '.json'
    assert (library / '.catalog' / filename).is_file()
    expected = [description, plugin_library.load('delivery-check@1.0.0').describe(),
                plugin_library.load(BUILTIN).describe()]
    read_bytes = plugin_library._read_bytes

    def unexpected_package_access(*args, **kwargs):
        pytest.fail('Listing the catalog should not read or hash full packages')

    def read_metadata(path, *args, **kwargs):
        if path == library / filename:
            unexpected_package_access()
        return read_bytes(path, *args, **kwargs)

    for method in ('load', '_read_package', '_directory_files', '_package'):
        monkeypatch.setattr(plugin_library, method, unexpected_package_access)
    monkeypatch.setattr(plugin_library, '_read_bytes', read_metadata)

    assert plugin_library.list_plugins(library) == expected
    assert plugin_library.list_plugins() == expected[1:]
    (library / filename).unlink()
    assert plugin_library.list_plugins(library) == expected[1:]


def test_list_backfills_legacy_metadata_once_without_hashing(tmp_path, monkeypatch):
    source = tmp_path / 'source'
    source.mkdir()
    (source / 'SKILL.md').write_bytes(SKILL)
    library = tmp_path / 'library'
    description = plugin_library.import_package(source, library).describe()
    filename = description['ref'] + '.json'
    package_path = library / filename
    catalog_path = library / '.catalog' / filename
    catalog_path.unlink(missing_ok=True)
    read_bytes = plugin_library._read_bytes
    package_reads = []

    def track_package_read(path, *args, **kwargs):
        if path == package_path:
            package_reads.append(path)
        return read_bytes(path, *args, **kwargs)

    def unexpected_rehash(*args, **kwargs):
        pytest.fail('Reading legacy metadata should not hash the full package')

    monkeypatch.setattr(plugin_library, '_read_bytes', track_package_read)
    monkeypatch.setattr(plugin_library, '_package', unexpected_rehash)

    first = plugin_library.list_plugins(library)
    assert description in first
    assert catalog_path.is_file()
    assert package_reads == [package_path]
    assert plugin_library.list_plugins(library) == first
    assert package_reads == [package_path]


@pytest.mark.parametrize('builtin_ref', [None, BUILTIN])
def test_plugin_zip_preserves_pinned_package(tmp_path, monkeypatch, builtin_ref):
    if builtin_ref is None:
        source = tmp_path / 'source'
        source.mkdir()
        executable = source / 'check.sh'
        executable.write_bytes(b'#!/bin/sh\n')
        executable.chmod(0o755)
        (source / 'SKILL.md').write_bytes(SKILL)
        package = plugin_library.import_package(
            source, tmp_path / 'library', external_knowledge=True, network=True)
    else:
        package = plugin_library.load(builtin_ref)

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
        if builtin_ref is None:
            assert exported.getinfo('check.sh').external_attr >> 16 & 0o111
            assert not exported.getinfo('SKILL.md').external_attr >> 16 & 0o111

    assert archive.load(destination, package.describe()) == package
    assert verifications == [True]
    with pytest.raises(ValueError, match='does not match its pinned identity'):
        archive.load(destination, {**package.receipt(), 'sha256': '0' * 64})


def test_install_bundle_cli_reproduces_the_pinned_harness(tmp_path):
    base = tmp_path / 'base'
    base_sha, _ = assembly.assemble(ROOT / 'base_harness/codex', base, [BUILTIN])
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
    assert not (output / 'skills/unit-check').exists()


def test_install_bundle_rejects_mismatches_before_publishing(tmp_path):
    base = ROOT / 'base_harness/codex'
    base_manifest = json.loads((base / 'harness.json').read_text())
    package = plugin_library.load(BUILTIN)
    relative = f'plugins/{BUILTIN}.zip'
    (tmp_path / 'plugins').mkdir()
    archive_path = tmp_path / relative
    archive.write(package, archive_path)
    candidate_sha, _ = assembly.assemble(base, tmp_path / 'candidate', [BUILTIN])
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


def test_conflicts_leave_no_partial_harness(tmp_path):
    base = tmp_path / 'base'
    (base / 'skills').mkdir(parents=True)
    (base / 'harness.json').write_text(json.dumps({
        'name': 'arbitrary-name',
        'plugin_capabilities': {'skill': {'format': 'agent-skills', 'directory': 'skills'}},
    }))
    (base / 'skills/unit-check.md').write_text('existing')
    output = tmp_path / 'output'
    with pytest.raises(ValueError, match='already exists or overlaps'):
        assembly.assemble(base, output, [BUILTIN])
    assert not output.exists()
    (base / 'skills/unit-check.md').unlink()
    output.mkdir()
    marker = output / 'existing'
    marker.write_text('preserve this')
    with pytest.raises(FileExistsError):
        assembly.assemble(base, output, [BUILTIN])
    assert marker.read_text() == 'preserve this'


def test_codex_marketplace_rejects_conflicting_native_config(tmp_path):
    base = tmp_path / 'base'
    base.mkdir()
    template = ROOT / 'base_harness/codex/harness.json'
    (base / 'harness.json').write_bytes(template.read_bytes())
    output = tmp_path / 'output'
    config_path = base / 'config.toml'
    config = '[marketplaces.local]\nsource_type = "local"\nsource = "plugins/manual"\n'
    config_path.write_text(config)
    with pytest.raises(ValueError, match='marketplace already has a different source'):
        assembly.assemble(base, output, [BUILTIN])
    assert not output.exists()
    config = config.replace('plugins/manual', LOCAL_MARKET.as_posix())
    config += '[plugins."unit-check@local"]\nenabled = true\n'
    config_path.write_text(config)
    with pytest.raises(ValueError, match='plugin already has a manual registration'):
        assembly.assemble(base, output, [BUILTIN])
    assert not output.exists()
    config_path.write_text(config.replace('unit-check@local', 'other@manual').replace('true', 'false'))
    assembly.assemble(base, output, [BUILTIN])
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

    def git(*args):
        return subprocess.check_output(['git', '-C', str(source), '-c', 'user.name=Fixture',
            '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', *args],
            stderr=subprocess.DEVNULL, text=True).strip()

    git('init')
    git('add', 'skills')
    git('commit', '-m', 'Pin fixture Skill')
    commit = git('rev-parse', 'HEAD')
    skill.write_text('dirty working copy')
    package = plugin_library.import_package(
        source, tmp_path / 'library', commit=commit, subdir='skills/compare-readings')
    assert package.files['SKILL.md'][0] == SKILL
    assert package.source['commit'] == commit


def test_admission_uses_loading_capability_not_harness_name(tmp_path):
    base = tmp_path / 'custom'
    base.mkdir()
    target_manifest = base / 'harness.json'
    target_manifest.write_text('{"name":"codex"}')
    dest = tmp_path / 'unsupported'
    with pytest.raises(ValueError, match='skill:agent-skills'):
        assembly.assemble(base, dest, [BUILTIN])
    assert not dest.exists()

    target_manifest.write_text(json.dumps({
        'name': 'another-harness',
        'plugin_capabilities': {'skill': {'format': 'agent-skills', 'directory': 'agent-config/skills'}},
    }))
    dest = tmp_path / 'configured'
    assembly.assemble(base, dest, [BUILTIN])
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


def test_multicomponent_package_rejects_missing_capability_atomically(tmp_path):
    ref = 'delivery-check@1.0.0'
    codex = ROOT / 'base_harness' / 'codex'
    details = json.loads(_cli('show', ref, '--harness', codex).stdout)
    assert details['missing_capabilities'] == ['hook:miniagent-python', 'tool:miniagent-python']
    with pytest.raises(ValueError, match='hook:miniagent-python, tool:miniagent-python'):
        assembly.assemble(codex, tmp_path / 'unsupported', [ref, BUILTIN])
    assert not (tmp_path / 'unsupported').exists()

    candidate = tmp_path / 'installed'
    assembly.assemble(_python_fixture(tmp_path), candidate, [ref])
    removed = tmp_path / 'removed'
    _cli('uninstall', '--harness', candidate, '--plugin', 'delivery-check', '--output', removed)
    assert not (removed / plugin_library.RECEIPT).exists()
    assert not (removed / 'plugins/delivery-check').exists()
    changed = candidate / 'plugins/delivery-check/runtime/check.py'
    changed.write_text('keep candidate modification')
    with pytest.raises(ValueError, match='changed or removed'):
        assembly.assemble(candidate, tmp_path / 'must-conflict', [], remove=['delivery-check'])
    assert changed.read_text() == 'keep candidate modification'


def test_upgrade_only_replaces_the_selected_package(tmp_path):
    library = tmp_path / 'library'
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
    assembly.assemble(base, installed, [BUILTIN, old], library=library)
    _cli('upgrade', '--harness', installed, '--output', result, '--library', library, '--plugin', new)
    skill = LOCAL_MARKET / 'packages/compare-readings/skills/compare-readings/SKILL.md'
    assert (installed / skill).read_bytes() == SKILL
    assert (result / skill).read_bytes() == entry.read_bytes()
    assert (result / LOCAL_MARKET / 'packages/unit-check/skills/unit-check/SKILL.md').is_file()
    index = json.loads((result / LOCAL_MARKET / '.agents/plugins/marketplace.json').read_text())
    assert [item['name'] for item in index['plugins']] == ['compare-readings', 'unit-check']


def test_serves_only_the_installed_workbench_files(tmp_path):
    import threading
    from urllib.error import HTTPError
    from urllib.request import urlopen

    candidate = tmp_path / 'candidate'
    assembly.assemble(_python_fixture(tmp_path), candidate, ['delivery-check@1.0.0'])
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
