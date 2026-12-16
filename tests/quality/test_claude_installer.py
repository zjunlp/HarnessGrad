"""Claude native payload selection and trusted external-runtime reporting."""
import json

import pytest

from tools import install_harness
from eval.containers import external_runtime


@pytest.mark.parametrize('version', ['2.1.201', '2.1.335', '2.1.337', '2.1.341', '2.1.346', '2.1.348'])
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
    assert seen == [('claude-code', '2.1.348', tmp_path)]
    assert 'Using latest verified Claude Code version 2.1.348' in capsys.readouterr().err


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
