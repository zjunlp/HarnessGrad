"""Claude native payload selection and trusted external-runtime reporting."""
import json
from pathlib import Path
import shutil
import tempfile

import pytest

from tools import install_harness
from eval.containers import external_runtime


@pytest.mark.parametrize('version', ['2.1.201', '2.1.335', '2.1.337', '2.1.341', '2.1.346', '2.1.348', '2.1.351'])
def test_native_claude_recipe_checks_integrity_without_install_scripts(tmp_path, version):
    release = install_harness._recipe('claude-code', version)
    assert release.package == '@anthropic-ai/claude-code-linux-x64'
    assert release.rebuild is False
    lock = tmp_path / 'package-lock.json'
    entry = {'version': release.version, 'integrity': release.integrity}
    key = 'node_modules/' + release.package
    lock.write_text(json.dumps({'packages': {key: entry}}))
    assert install_harness._locked_integrity(lock, release) == release.integrity
    entry['integrity'] = 'sha512-' + 'A' * 86 + '=='
    lock.write_text(json.dumps({'packages': {key: entry}}))
    with pytest.raises(ValueError, match='does not match'):
        install_harness._locked_integrity(lock, release)
    with pytest.raises(ValueError, match='exact'):
        install_harness._recipe('claude-code', 'latest')


def test_claude_cli_selects_explicit_verified_default(tmp_path, monkeypatch, capsys):
    seen = []
    monkeypatch.setattr(install_harness, 'install_harness',
                        lambda name, version, root: seen.append((name, version, root)) or root)
    assert install_harness.main(['install', 'claude-code', '--install-root', str(tmp_path)]) == 0
    assert seen == [('claude-code', '2.1.351', tmp_path)]
    assert 'Using latest verified Claude Code version 2.1.351' in capsys.readouterr().err


def test_fixed_claude_reuses_only_the_original_native_payload(monkeypatch):
    version = '2.1.348'
    installed = []

    def install_package(instance, node_root, release):
        package = instance / 'package'
        binary = package / 'node_modules' / release.package / 'claude'
        binary.parent.mkdir(parents=True)
        shutil.copyfile('/bin/true', binary)
        binary.chmod(0o755)
        installed.append(binary)
        lock = package / 'package-lock.json'
        lock.write_text(json.dumps({'packages': {'node_modules/' + release.package: {
            'version': version, 'integrity': release.integrity}}}))
        return lock

    def configure(harness, launcher, *, expected_version):
        helper = install_harness.claude._helper(harness)
        record = helper.installation(launcher, version=expected_version)
        path = harness / 'harness.json'
        manifest = json.loads(path.read_text())
        manifest.update(runtime_paths=record['runtime_paths'], _claude_runtime=record)
        path.write_text(json.dumps(manifest))
        return record

    monkeypatch.setattr(install_harness.platform, 'system', lambda: 'Linux')
    monkeypatch.setattr(install_harness.platform, 'machine', lambda: 'x86_64')
    monkeypatch.setattr(install_harness, '_toolchain', lambda root: root / 'node')
    monkeypatch.setattr(install_harness, '_installed_toolchain', lambda root, toolchain: root / toolchain.dist)
    monkeypatch.setattr(install_harness, '_install_package', install_package)
    monkeypatch.setattr(install_harness.claude, 'configure', configure)
    with tempfile.TemporaryDirectory(prefix='hg-claude-installer-', dir='/var/tmp') as directory:
        root = Path(directory)
        package = install_harness.install_harness('claude-code', version, root, runtime_only=True)
        assert installed[0].is_relative_to(package)
        assert not install_harness.installation_store.versions(root, 'claude-code', 'fixed')
        harness = install_harness.install_harness('claude-code', version, root)
        assert harness == package.parent / 'harness'
        assert install_harness.installation_store.versions(root, 'claude-code', 'fixed') == {version}
        assert install_harness.install_harness('claude-code', version, root, mode='fixed') == harness
        assert len(installed) == 1
        # The native launcher is identical for both supported toolchains.
        # A disagreement between same-instance receipts must still fail.
        receipt = package.parent.parent / 'x86_64/runtime.json'
        original = json.loads(receipt.read_bytes())
        stale = {**original, 'node_version': '24.22.2', 'npm_version': '11.19.1'}
        install_harness.atomic_json(receipt, stale)
        with pytest.raises(ValueError, match=r'different Node\.js toolchains'):
            install_harness.install_harness('claude-code', version, root)
        assert json.loads(receipt.read_bytes()) == stale
        install_harness.atomic_json(receipt, original)
        installed[0].write_bytes(installed[0].read_bytes() + b'changed')
        with pytest.raises(ValueError, match='changed|differs|mismatch'):
            install_harness.install_harness('claude-code', version, root)
        assert len(installed) == 1


def test_unprepared_claude_template_cannot_claim_external_identity(tmp_path):
    template = install_harness.ROOT / 'base_harness/claude-code/harness.json'
    (tmp_path / 'harness.json').write_bytes(template.read_bytes())
    assert external_runtime.identities(tmp_path, {}) == {
        'claude': {'kind': 'claude', 'complete': False, 'cacheable': False}}


def test_platform_uses_trusted_claude_provider_not_candidate_python(tmp_path, monkeypatch):
    import types
    (tmp_path / 'harness.json').write_text(json.dumps({
        'name': 'claude-code', 'entrypoint': 'agent.py', '_claude_runtime': {'schema': 1}}))
    (tmp_path / 'claude_runtime.py').write_text('raise AssertionError("candidate provider executed")')
    record = {'version': '2.1.201', 'cacheable': False}
    seen = []
    def provider(path):
        seen.append(path)
        return types.SimpleNamespace(resolve=lambda *args, **kwargs: record)
    monkeypatch.setattr(external_runtime, '_provider', provider)
    result = external_runtime.identities(tmp_path, {})
    assert seen == ['claude-code/claude_runtime.py']
    assert result['claude']['installation_sha256']
    assert result['claude']['complete'] is False
