"""Stale inventory counts must not hide missing subprocess decoding policies."""
from __future__ import annotations

from test_harness_decoding import EXPECTED_CALLS, STRICT_IDENTITY_SITES, _decoding_guard_findings, _decoding_problem


def test_guard_reports_both_inventory_drift_and_unreviewed_sites():
    counts = {**EXPECTED_CALLS, 'tools': EXPECTED_CALLS['tools'] + 1}
    findings = _decoding_guard_findings(counts, ['tools/example.py:42'])
    assert len(findings) == 2
    assert 'inventory changed' in findings[0]
    assert 'tools/example.py:42' in findings[1]


def test_guard_still_fails_for_either_kind_of_finding():
    assert _decoding_guard_findings(EXPECTED_CALLS, ['tools/example.py:42'])
    assert _decoding_guard_findings({}, [])
    assert _decoding_guard_findings(EXPECTED_CALLS, []) == []


def test_guard_distinguishes_reviewed_identity_from_unreviewed_modes():
    site = next(iter(STRICT_IDENTITY_SITES))
    assert _decoding_problem(site, 'strict') is None
    assert _decoding_problem('tools/unknown.py:1', 'strict')
    assert _decoding_problem('tools/unknown.py:1', 'ignore')
    assert _decoding_problem('tools/unknown.py:1', '<dynamic>')
    assert _decoding_problem('tools/unknown.py:1', None)
    assert _decoding_problem('tools/unknown.py:1', 'replace') is None
    assert _decoding_problem('tools/unknown.py:1', 'surrogateescape') is None


def test_scanner_extracts_literal_and_dynamic_error_modes(tmp_path, monkeypatch):
    import test_harness_decoding as guard
    monkeypatch.setattr(guard, 'ROOT', tmp_path)
    source = tmp_path / 'sample.py'
    source.write_text("import subprocess\n"
                      "subprocess.run([], text=True, errors='ignore')\n"
                      "subprocess.run([], text=True, errors=policy)\n"
                      "subprocess.run([], text=True)\n")
    assert guard._subprocess_text_modes(source) == [(2, 'ignore'), (3, '<dynamic>'), (4, None)]


def test_upstream_exemption_requires_exact_source_provenance_and_license(tmp_path, monkeypatch):
    import hashlib
    import json
    import shutil
    import test_harness_decoding as guard

    site, spec = next(iter(guard.UPSTREAM_DECODING_SITES.items()))
    relative = site.rsplit(':', 1)[0]
    paths = [relative, 'base_harness/miniswe/SOURCE_PROVENANCE.json', 'base_harness/miniswe/LICENSE.miniswe.md']
    for relative_path in paths:
        target = tmp_path / relative_path
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(guard.ROOT / relative_path, target)
    monkeypatch.setattr(guard, 'ROOT', tmp_path)
    assert guard._verified_upstream_site(site)
    assert guard._decoding_problem(site, None) is None
    source = tmp_path / relative
    original = source.read_bytes()
    source.write_bytes(original + b'\n# changed source\n')
    assert not guard._verified_upstream_site(site)
    assert guard._decoding_problem(site, None) == site
    # Updating the mutable provenance entry cannot bless different upstream bytes.
    provenance = tmp_path / 'base_harness/miniswe/SOURCE_PROVENANCE.json'
    original_provenance = provenance.read_bytes()
    record = json.loads(original_provenance)
    record['files'][spec['source']] = hashlib.sha256(source.read_bytes()).hexdigest()
    provenance.write_text(json.dumps(record))
    assert not guard._verified_upstream_site(site)
    source.write_bytes(original)
    provenance.write_bytes(original_provenance)
    license_path = tmp_path / 'base_harness/miniswe/LICENSE.miniswe.md'
    license_path.unlink()
    assert not guard._verified_upstream_site(site)


def test_new_files_under_upstream_tree_do_not_inherit_exemption():
    import test_harness_decoding as guard

    assert guard._decoding_problem('base_harness/miniswe/runtime/minisweagent/new_helper.py:1', None)


def test_gr00t_git_probe_refuses_dirty_non_utf8_paths_without_decode_failure(tmp_path):
    import os
    import shutil
    import subprocess
    import pytest
    from eval.action_policies.gr00t_n15 import source_revision

    if os.name != 'posix' or shutil.which('git') is None:
        pytest.skip('This control needs POSIX filename bytes and local Git')
    source = tmp_path / 'source'
    policy = source / 'gr00t/model/policy.py'
    policy.parent.mkdir(parents=True)
    policy.write_text('# authored source-revision probe\n')
    env = dict(os.environ, GIT_CONFIG_NOSYSTEM='1', HOME=str(tmp_path / 'home'))
    def git(*args):
        return subprocess.run(['git', '-C', str(source), '-c', 'core.hooksPath=/dev/null',
                               '-c', 'commit.gpgsign=false', '-c', 'user.name=Source probe',
                               '-c', 'user.email=source-probe@example.invalid', *args],
                              env=env, check=True, capture_output=True, text=True,
                              encoding='utf-8', errors='strict').stdout.strip()
    git('init', '-q')
    git('config', 'core.quotePath', 'false')
    git('add', 'gr00t/model/policy.py')
    git('commit', '-qm', 'authored source control')
    assert source_revision(source) == git('rev-parse', 'HEAD')
    dirty = os.fsencode(source) + b'/untracked-\xff.txt'
    descriptor = os.open(dirty, os.O_CREAT | os.O_WRONLY, 0o600)
    os.close(descriptor)
    with pytest.raises(ValueError, match='checkout must be clean'):
        source_revision(source)
