"""Checkpoint identity comes from bytes even when Git's stat cache looks clean."""
from __future__ import annotations

import json
import os
import subprocess

import pytest

from eval.ckpt.git_state import commit_state, content_sha, init_repo, materialize


def git(repo, *args):
    return subprocess.check_output(['git', '-C', str(repo), *args], text=True)


def repo(tmp_path):
    work = tmp_path / 'harness'
    work.mkdir()
    (work / 'agent.py').write_text("print('round 0')\n")
    return work


def test_commit_rehashes_bytes_when_preserved_metadata_hides_a_change(tmp_path):
    work = repo(tmp_path)
    path = work / 'agent.py'
    # An old timestamp avoids Git's same-second index-write protection. Ignoring
    # ctime is a supported Git configuration; copying saved files preserves mtime.
    old = 1_700_000_000_000_000_000
    os.utime(path, ns=(old, old))
    init_repo(work)
    git(work, 'config', 'core.trustctime', 'false')
    before = content_sha(work)
    path.write_text("print('round 1')\n")  # equal-size bytes, same inode
    os.utime(path, ns=(old, old))

    after = commit_state(work, 'restored round 1')

    assert git(work, 'show', f'{after}:agent.py') == "print('round 1')\n"
    assert after != before


def test_refresh_preserves_tracked_ignored_files_and_excludes_new_scratch(tmp_path):
    work = repo(tmp_path)
    (work / 'tracked.txt').write_text('before')
    init_repo(work)
    with (work / '.gitignore').open('a') as handle:
        handle.write('tracked.txt\nscratch.txt\n')
    (work / 'tracked.txt').write_text('after')
    (work / 'scratch.txt').write_text('private scratch')
    (work / '.state' / 'cache').write_text('runtime scratch')

    state = commit_state(work, 'tracked code and scratch')

    assert git(work, 'show', f'{state}:tracked.txt') == 'after'
    names = git(work, 'ls-tree', '-r', '--name-only', state).splitlines()
    assert 'scratch.txt' not in names
    assert '.state/cache' not in names


def test_refresh_keeps_noop_identity_and_records_add_delete_and_symlink(tmp_path):
    work = repo(tmp_path)
    init_repo(work)
    before = content_sha(work)
    assert commit_state(work, 'unchanged') == before
    (work / 'agent.py').unlink()
    (work / 'new.py').write_text('new source')
    (work / 'alias.py').symlink_to('new.py')

    state = commit_state(work, 'replace source')

    names = git(work, 'ls-tree', '-r', '--name-only', state).splitlines()
    assert 'agent.py' not in names
    assert 'new.py' in names
    assert '120000 blob' in git(work, 'ls-tree', state, 'alias.py')
    assert git(work, 'show', f'{state}:alias.py') == 'new.py'


def test_later_commits_retain_declared_ignored_source(tmp_path):
    work = repo(tmp_path)
    (work / '.gitignore').write_text('export*\n')
    declaration = work / 'harness.json'
    declaration.write_text('{}')
    init_repo(work)

    for revision in (1, 2):
        ignored_source = f'export[{revision}].py'
        (work / ignored_source).write_text(f'REVISION = {revision}\n')
        declaration.write_text(json.dumps({
            'checkpoint_files': [f'export[{n}].py' for n in range(1, revision + 1)],
        }))
        sha = commit_state(work, f'round {revision}', check_source=True)
        restored = tmp_path / 'restored'
        materialize(work, sha, restored)
        assert (restored / ignored_source).read_text() == f'REVISION = {revision}\n'


def test_candidate_checkpoint_requires_ignored_source_to_be_included(tmp_path):
    work = repo(tmp_path)
    ignore = work / '.gitignore'
    ignore.write_text('export*.py\nnode_modules/\n')
    init_repo(work)
    h0 = content_sha(work)
    omitted = work / 'export_helper.py'
    omitted.write_text('VALUE = 1\n')
    (work / '.state/session').write_text('runtime')
    (work / 'agent.py.bak').write_text('editor backup')
    (work / 'node_modules').mkdir()
    (work / 'node_modules/package.js').write_text('dependency')

    with pytest.raises(ValueError, match=r"Git would omit candidate source: 'export_helper\.py'"):
        commit_state(work, 'refused', check_source=True)
    assert content_sha(work) == h0
    with ignore.open('a') as stream:
        stream.write('!/export_helper.py\n')
    sha = commit_state(work, 'round 1', check_source=True)
    restored = tmp_path / 'restored'
    materialize(work, sha, restored)
    assert (restored / omitted.name).read_bytes() == omitted.read_bytes()
    assert not any((restored / name).exists()
                   for name in ('.state', 'node_modules', 'agent.py.bak'))


def test_failed_source_check_does_not_force_add_to_rejected_checkpoint(tmp_path):
    work = repo(tmp_path)
    (work / '.gitignore').write_text('*.txt\n')
    init_repo(work)
    (work / 'declared.txt').write_text('declared\n')
    (work / 'omitted.txt').write_text('omitted\n')
    (work / 'harness.json').write_text(json.dumps({'checkpoint_files': ['declared.txt']}))

    with pytest.raises(ValueError, match='omitted.txt'):
        commit_state(work, 'failed', check_source=True)
    commit_state(work, 'rejected', rejected_candidate=True)

    assert git(work, 'ls-files', '--', '*.txt') == ''
    assert (work / 'declared.txt').is_file()
