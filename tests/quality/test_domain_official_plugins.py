"""Offline checks for selecting official releases during domain customization."""

from pathlib import Path

import pytest

from harnessgrad.customization.workflow import candidates
from harnessgrad.customization.workflow.contracts import configuration
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.plugins import archive, catalog, install, library

from test_domain_customization import ROOT, fixture_config


pytestmark = pytest.mark.usefixtures('offline_pi_runtime')


def official_skill(tmp_path, *, network=False):
    source = tmp_path / 'skill'
    source.mkdir()
    (source / 'SKILL.md').write_text('---\nname: sea-sample\ndescription: Read a synthetic profile.\n---\n')
    package = library.import_package(
        source, tmp_path / 'release-source', publisher='fixture',
        external_knowledge=network, network=network)
    entry = catalog.make_entry(
        package, description='Read a synthetic profile.', domains=['ocean'], categories=['data-access'],
        license='MIT', upstream={'repository': 'https://github.com/example/fixtures',
                                 'commit': 'a' * 40, 'path': 'skills/sea-sample'},
        release_tag='plugins-test',
    )
    return package, {**entry, 'local': False, 'official': True}


@pytest.mark.parametrize('explicit_available', [False, True])
def test_official_package_is_resolved_only_after_improve_chooses_it(tmp_path, monkeypatch, explicit_available):
    package, row = official_skill(tmp_path)
    ref = row['ref']
    local = tmp_path / 'local'
    release = tmp_path / 'release.zip'
    archive.write(package, release)
    downloads = []

    def fetch(url, limit):
        assert url == row['download_url']
        assert release.stat().st_size <= limit
        downloads.append(url)
        return release.read_bytes()

    monkeypatch.delenv('HG_PLUGIN_CATALOG_OFFLINE', raising=False)
    monkeypatch.setattr(catalog, 'list_plugins', lambda root, *, refresh: [row])
    monkeypatch.setattr(catalog, '_fetch', fetch)
    config = fixture_config(tmp_path)
    config['harness'] = str(ROOT / 'base_harness' / 'codex')
    config['plugins'] = {'library': str(local)}
    if explicit_available:
        config['plugins']['available'] = [ref]
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(configuration(config, base=tmp_path))
    state = flow.store.read()
    assert not downloads
    assert not state['plugin_pins']
    assert state['plugin_catalog'] == [row]

    options = candidates.search(flow.root, state, 'ocean', env=flow.env)
    [option] = options['available']
    assert option['installable'] and not option['issues']
    assert option['ref'] == ref
    assert option['description'] == row['description']
    assert option['domains'] == ['ocean']
    assert option['categories'] == ['data-access']
    assert 'download_url' not in option
    # A later update to the official catalog cannot change an in-progress run.
    updated = {**row, 'download_url': row['download_url'].replace('plugins-test', 'plugins-new')}
    monkeypatch.setattr(catalog, 'list_plugins', lambda root, *, refresh: [updated])

    changes = {'install': [ref], 'remove': []}
    candidate = candidates.assemble_candidate(flow.root, state, 'official-skill', changes, env=flow.env)
    assert downloads == [row['download_url']]
    assert library.load(ref, local).receipt() == package.receipt()
    assert install.installed(Path(candidate['path']))[0]['ref'] == ref
    assert not install.installed(Path(state['current']['path']))
    assert list((flow.store.root / 'plugin-pins').glob('*.zip'))

    local.rename(tmp_path / 'unavailable-library')
    replayed = candidates.assemble_candidate(flow.root, flow.store.read(), 'another-candidate', changes,
                                              env=flow.env)
    assert replayed['sha256'] == candidate['sha256']
    assert downloads == [row['download_url']]


@pytest.mark.parametrize(
    'requires_network, scoped_env, error, message',
    [
        (True, {}, ValueError, 'forbidden by the evaluation protocol'),
        (False, {'HG_PLUGIN_CATALOG_OFFLINE': '1'}, OSError, 'HG_PLUGIN_CATALOG_OFFLINE'),
    ],
)
def test_blocked_official_preinstallation_does_not_download(
        tmp_path, monkeypatch, requires_network, scoped_env, error, message):
    _, row = official_skill(tmp_path, network=requires_network)
    monkeypatch.delenv('HG_PLUGIN_CATALOG_OFFLINE', raising=False)
    monkeypatch.setattr(catalog, 'list_plugins', lambda root, *, refresh: [row])

    def unexpected_download(*args, **kwargs):
        pytest.fail('a package forbidden by the protocol reached download')

    monkeypatch.setattr(catalog, '_fetch', unexpected_download)
    config = fixture_config(tmp_path)
    config['harness'] = str(ROOT / 'base_harness' / 'codex')
    config['plugins'] = {'library': str(tmp_path / 'local'), 'install': [row['ref']]}
    flow = Workflow(tmp_path / 'run', env=scoped_env)
    with pytest.raises(error, match=message):
        flow.initialize(configuration(config, base=tmp_path))
    assert not (flow.store.root / 'versions' / 'baseline').exists()


def test_preview_and_improve_apply_same_plugin_availability_rules(tmp_path, monkeypatch):
    from harnessgrad.customization.workflow import plugin_delivery

    package, entry = official_skill(tmp_path, network=True)
    harness = ROOT / 'base_harness' / 'codex'
    local = tmp_path / 'local'
    config = fixture_config(tmp_path)
    config['harness'] = str(harness)
    config['plugins'] = {'library': str(local)}
    protocol = config['protocol']
    snapshot = [str(local), [entry]]
    offline_env = {'HG_PLUGIN_CATALOG_OFFLINE': '1'}

    def unexpected_download(*args, **kwargs):
        pytest.fail('metadata checks must not open or download a plugin')

    monkeypatch.setattr(catalog, '_fetch', unexpected_download)
    assert plugin_delivery.plugin_availability(harness, {}, protocol, [entry], env=offline_env) == {
        'available': 0, 'official_available': 0, 'total': 1,
        'reasons': {'external_knowledge': 1, 'network': 1, 'offline': 1},
    }

    protocol.update(external_knowledge=True, network='internet')
    flow = Workflow(tmp_path / 'run', env=offline_env)
    flow.initialize(configuration(config, base=tmp_path), plugin_snapshot=snapshot)
    state = flow.store.read()
    [option] = candidates.search(flow.root, state, env=flow.env)['available']
    assert not option['installable'] and option['issues'] == ['offline']
    pin = flow.store.root / 'plugin-pins' / f"{entry['sha256']}.zip"
    pin.parent.mkdir()
    archive.write(package, pin)
    [option] = candidates.search(flow.root, state, env=flow.env)['available']
    assert option['installable'] and not option['issues']
