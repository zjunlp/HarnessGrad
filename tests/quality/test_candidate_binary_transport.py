"""A real fixture CLI's executable hooks and binary assets survive edit transport.

The fixture executable makes no model requests. Its file mutations pass through
the production CLI launch, editor envelope and method-side apply implementation.
"""
import base64
import json
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'methods'))
import cli_improver
import editor


def harness(root):
    root.mkdir()
    (root / 'harness.json').write_text(json.dumps({
        'name': 'transport-control', 'version': '1', 'entrypoint': 'agent.py',
        'backend': 'cli', 'env_kinds': ['files', 'exec']}))
    (root / 'agent.py').write_text("print('control')\n")
    (root / 'mode-only.sh').write_bytes(b'#!/bin/sh\nexit 0\n')
    (root / 'mode-only.sh').chmod(0o644)
    (root / 'remove-executable.sh').write_bytes(b'#!/bin/sh\nexit 0\n')
    (root / 'remove-executable.sh').chmod(0o755)
    return root


def executable_fixture(path):
    path.write_text(f'''#!{sys.executable}
from pathlib import Path
Path('plugins').mkdir()
Path('plugins/asset.bin').write_bytes(bytes([0, 255, 254, 128, 13, 10]))
Path('hooks').mkdir()
p=Path('hooks/on-task');p.write_bytes(b'#!/bin/sh\\nprintf native-hook-loaded > "$1"\\n');p.chmod(0o755)
Path('mode-only.sh').chmod(0o755)
Path('remove-executable.sh').chmod(0o644)
Path('config.txt').write_bytes(b'value=changed\\r\\n')
print('The offline fixture changed binary and executable candidate assets.')
''')
    path.chmod(0o755)
    return path


def test_real_cli_editor_roundtrip_executes_hook_and_preserves_binary(tmp_path, monkeypatch):
    base = harness(tmp_path / 'parent')
    fixture = executable_fixture(tmp_path / 'fixture-cli')
    home = tmp_path / 'empty-cli-home';home.mkdir()
    archive = tmp_path / 'archive';archive.mkdir()
    monkeypatch.setenv('HG_CODEX_HOME_SOURCE', str(home))
    monkeypatch.delenv('HG_IMPROVER', raising=False)
    monkeypatch.delenv('HG_IMPROVER_ARGS', raising=False)
    monkeypatch.setattr(editor, '_method_workspace', lambda: archive)
    monkeypatch.setattr(editor, '_INVOCATION_TOKEN_LIMIT', None)
    monkeypatch.setattr(editor, '_TERMINAL_STOP', {})
    editor.reset_spent()
    try:
        reply = editor._ask_cli('offline extension transport control', base, base,
            {'name': 'fixture', 'kind': 'cli', 'path': str(fixture), 'argv_style': 'codex'},
            evidence_channel=False)
        edits = {item['path']: item for item in reply['files']}
        assert edits['plugins/asset.bin']['content_b64'] == 'AP/+gA0K'
        assert edits['hooks/on-task']['executable'] is True
        assert edits['mode-only.sh']['executable'] is True
        assert edits['remove-executable.sh']['executable'] is False
        assert edits['config.txt']['content'] == 'value=changed\r\n'
        dest = tmp_path / 'admitted'
        applied, problems = editor.candidate.apply(base, dest, reply['files'])
        assert not problems, problems
        assert set(applied) == set(edits)
        assert (dest / 'plugins/asset.bin').read_bytes() == bytes([0,255,254,128,13,10])
        assert (dest / 'config.txt').read_bytes() == b'value=changed\r\n'
        assert (dest / 'mode-only.sh').read_bytes() == (base / 'mode-only.sh').read_bytes()
        assert (dest / 'mode-only.sh').stat().st_mode & 0o111
        assert not (dest / 'remove-executable.sh').stat().st_mode & 0o111
        marker = tmp_path / 'native-effect'
        subprocess.run([str(dest / 'hooks/on-task'), str(marker)], check=True)
        assert marker.read_text() == 'native-hook-loaded'
        assert list(archive.glob('improver-*-receipt.log'))
        assert not (base / 'mode-only.sh').stat().st_mode & 0o111
    finally:
        editor.reset_spent()


@pytest.mark.parametrize('bad', [None, 42, '***', 'AA=', 'AB==', 'éééé'])
def test_malformed_binary_edits_are_reported_without_replacement(tmp_path, bad):
    base=harness(tmp_path/'base');dest=tmp_path/'dest'
    applied,problems=editor.candidate.apply(base,dest,[{'path':'asset.bin','content_b64':bad}])
    assert not applied and problems
    assert not (dest/'asset.bin').exists()


@pytest.mark.parametrize('path', ['harness.json', './harness.json', '../outside',
                                   '/absolute', 'x/../../outside', 'C:\\outside'])
def test_binary_and_mode_forms_keep_path_boundary(tmp_path,path):
    base=harness(tmp_path/'base')
    for form in ({'content_b64':'AA=='}, {'executable':True}):
        applied,problems=editor.candidate.apply(base,tmp_path/'dest',[{'path':path,**form}])
        assert not applied and problems


def test_editing_a_source_alias_is_refused(tmp_path):
    base=harness(tmp_path/'base')
    (base/'alias').symlink_to(base/'mode-only.sh')
    applied,problems=editor.candidate.apply(base,tmp_path/'dest',
        [{'path':'alias','content_b64':'AA==','executable':True}])
    assert not applied and any('symlink' in p for p in problems)
    assert (base/'mode-only.sh').read_bytes()==b'#!/bin/sh\nexit 0\n'


def test_new_cli_source_symlink_is_not_a_silent_no_change(tmp_path):
    base=harness(tmp_path/'base');candidate=harness(tmp_path/'candidate')
    (candidate/'link').symlink_to(base/'agent.py')
    with pytest.raises(ValueError,match='symlink'):
        cli_improver._changed_files(candidate,base)


def test_candidate_root_alias_cannot_choose_another_tree(tmp_path):
    base=harness(tmp_path/'base');outside=harness(tmp_path/'outside')
    link=tmp_path/'candidate';link.symlink_to(outside,target_is_directory=True)
    with pytest.raises(ValueError,match='root.*symlink'):
        cli_improver.candidate_edits(link,base,files=['agent.py'])


@pytest.mark.parametrize('edit', [
    {'content_b64':'AA==','content':'text'},
    {'content_b64':'AA==','find':'a','replace':'b'},
    {'delete':True,'content_b64':'AA=='},
    {'content':'text','executable':1},
    {'content':'text','executable':'true'},
])
def test_ambiguous_binary_and_executable_forms_are_refused(tmp_path,edit):
    base=harness(tmp_path/'base')
    applied,problems=editor.candidate.apply(base,tmp_path/'dest',[{'path':'asset.bin',**edit}])
    assert not applied and problems


def test_executable_only_existing_file_and_binary_size_bound(tmp_path,monkeypatch):
    base=harness(tmp_path/'base');dest=tmp_path/'dest'
    applied,problems=editor.candidate.apply(base,dest,[{'path':'mode-only.sh','executable':True}])
    assert not problems and applied==['mode-only.sh']
    assert (dest/'mode-only.sh').stat().st_mode & 0o111
    monkeypatch.setattr(editor.candidate,'MAX_EDIT_BYTES',2)
    applied,problems=editor.candidate.apply(base,dest,[
        {'path':'large.bin','content_b64':base64.b64encode(b'abc').decode()}])
    assert not applied and any('larger' in p for p in problems)
    assert not (dest/'large.bin').exists()
