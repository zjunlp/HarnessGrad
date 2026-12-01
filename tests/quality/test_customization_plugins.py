"""Offline coverage for the library's CLI, content pinning and safe imports."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import zipfile

import pytest

from harnessgrad.customization import plugins
from harnessgrad.customization.workflow import artifacts

ROOT = Path(__file__).resolve().parents[2]
BUILTIN = 'unit-check@1.0.0'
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

    for name, directory in (('codex', 'skills'), ('claude-code', 'skills'),
                            ('deepseek-harness', 'skills'), ('opencode', '.opencode/skills'),
                            ('openclaw', 'skills')):
        base = ROOT / 'base_harness' / name
        output = tmp_path / name
        result = json.loads(_cli('install', '--harness', base, '--output', output,
            '--library', library, '--plugin', BUILTIN, '--plugin', package['ref']).stdout)
        assert result['sha256'] == artifacts.identity(output)
        assert json.loads((output / plugins.RECEIPT).read_text()) == result['plugins']
        assert (output / directory / 'compare-readings/SKILL.md').read_bytes() == SKILL
        assert (output / directory / 'compare-readings/references/units.txt').read_text() == '1 m = 100 cm'
        assert not (base / directory / 'compare-readings').exists()

    record = next(library.glob('*.json'))
    record.write_text(record.read_text().replace('"network":false', '"network":true'))
    with pytest.raises(ValueError):
        plugins.load(package['ref'], library)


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
        artifacts.assemble(base, output, [BUILTIN])
    assert not output.exists()
    (base / 'skills/unit-check.md').unlink()
    output.mkdir()
    marker = output / 'existing'
    marker.write_text('preserve this')
    with pytest.raises(FileExistsError):
        artifacts.assemble(base, output, [BUILTIN])
    assert marker.read_text() == 'preserve this'


def test_import_rejects_archive_path_escape(tmp_path):
    source = tmp_path / 'skill.zip'
    with zipfile.ZipFile(source, 'w') as archive:
        archive.writestr('SKILL.md', SKILL)
        archive.writestr('../outside', 'not a skill file')
    library = tmp_path / 'library'
    with pytest.raises(ValueError, match='unsupported file path'):
        plugins.import_package(source, library)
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
    package = plugins.import_package(source, tmp_path / 'library', commit=commit,
                                   subdir='skills/compare-readings')
    assert package.files['SKILL.md'][0] == SKILL
    assert package.source['commit'] == commit


def test_admission_uses_loading_capability_not_harness_name(tmp_path):
    base = tmp_path / 'custom'
    base.mkdir()
    target_manifest = base / 'harness.json'
    target_manifest.write_text('{"name":"codex"}')
    dest = tmp_path / 'unsupported'
    with pytest.raises(ValueError, match='skill:agent-skills'):
        artifacts.assemble(base, dest, [BUILTIN])
    assert not dest.exists()

    target_manifest.write_text(json.dumps({
        'name': 'another-harness',
        'plugin_capabilities': {'skill': {'format': 'agent-skills', 'directory': 'agent-config/skills'}},
    }))
    dest = tmp_path / 'configured'
    artifacts.assemble(base, dest, [BUILTIN])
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
        artifacts.assemble(codex, tmp_path / 'unsupported', [ref, BUILTIN])
    assert not (tmp_path / 'unsupported').exists()

    candidate = tmp_path / 'installed'
    artifacts.assemble(_python_fixture(tmp_path), candidate, [ref])
    removed = tmp_path / 'removed'
    _cli('uninstall', '--harness', candidate, '--plugin', 'delivery-check', '--output', removed)
    assert not (removed / plugins.RECEIPT).exists()
    assert not (removed / 'plugins/delivery-check').exists()
    changed = candidate / 'plugins/delivery-check/runtime/check.py'
    changed.write_text('keep candidate modification')
    with pytest.raises(ValueError, match='changed or removed'):
        artifacts.assemble(candidate, tmp_path / 'must-conflict', [], remove=['delivery-check'])
    assert changed.read_text() == 'keep candidate modification'


def test_upgrade_only_replaces_the_selected_package(tmp_path):
    library = tmp_path / 'library'
    source = tmp_path / 'external'
    source.mkdir()
    entry = source / 'SKILL.md'
    entry.write_bytes(SKILL)
    old = plugins.import_package(source, library).receipt()['ref']
    entry.write_bytes(SKILL + b'Compare all input units.\n')
    new = plugins.import_package(source, library).receipt()['ref']
    base = ROOT / 'base_harness' / 'codex'
    installed = tmp_path / 'installed'
    result = tmp_path / 'upgraded'
    artifacts.assemble(base, installed, [BUILTIN, old], library=library)
    _cli('upgrade', '--harness', installed, '--output', result, '--library', library, '--plugin', new)
    skill = 'skills/compare-readings/SKILL.md'
    assert (installed / skill).read_bytes() == SKILL
    assert (result / skill).read_bytes() == entry.read_bytes()
    assert (result / 'skills/unit-check/SKILL.md').is_file()


def test_serves_only_the_installed_workbench_files(tmp_path):
    import threading
    from urllib.error import HTTPError
    from urllib.request import urlopen

    from harnessgrad.customization import plugin_workbench

    candidate = tmp_path / 'candidate'
    artifacts.assemble(_python_fixture(tmp_path), candidate, ['delivery-check@1.0.0'])
    with plugin_workbench.server(candidate, 'delivery-check', 0) as server:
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
    package = plugins.import_package(source, library)
    assert package.network and package.external_knowledge
    assert {row['kind'] for row in package.components} == {'skill', 'mcp'}
    assert package.components[-1]['config']['bearer_token_env_var'] == 'HG_AGENT_TOOL_TOKEN'
    assert '.mcp.json' not in package.files
    with pytest.raises(ValueError, match='forbidden by the evaluation protocol'):
        artifacts.assemble(ROOT / 'base_harness/codex', tmp_path / 'closed',
                           [package.receipt()['ref']], library=library,
                           protocol={'network': 'none', 'external_knowledge': False})
    assert not (tmp_path / 'closed').exists()
