"""Offline integration tests for delivering the plugins of a frozen Harness."""

from pathlib import Path
from zipfile import ZipFile

import pytest

from harnessgrad.customization.workflow import artifacts
from harnessgrad.customization.workflow.contracts import configuration, digest, read_json
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.entrypoints.customization_plugins import main as plugin_cli
from harnessgrad.plugins import install, library

from test_domain_customization import ROOT, fixture_config, fixture_questions, measurement


CODEX = ROOT / 'base_harness' / 'codex'
UNIT_CHECK_REF = 'unit-check@1.0.0'
LOCK_PATH = Path('delivery/plugin-bundle.json')
CODEX_MARKETS = Path('plugins/.harnessgrad-marketplaces')


def codex_skill(root, name, market='local'):
    return Path(root) / CODEX_MARKETS / market / 'packages' / name / 'skills' / name / 'SKILL.md'


def import_skill(tmp_path, name, plugin_library, *, license_text=None, **requirements):
    source = tmp_path / name
    source.mkdir()
    skill = source / 'SKILL.md'
    skill.write_text(f'---\nname: {name}\ndescription: A synthetic test skill.\n---\n\n{name} instructions.\n')
    if license_text is not None:
        (source / 'LICENSE').write_bytes(license_text)
    return library.import_package(source, plugin_library, **requirements)


def start_workflow(tmp_path, plugins=None, *, base=CODEX, env=None):
    config = fixture_config(tmp_path)
    config.update(harness=str(base), target=.5)
    if plugins is not None:
        config['plugins'] = plugins
    flow = Workflow(tmp_path / 'run', env={} if env is None else env)
    flow.initialize(configuration(config, base=tmp_path))
    state = flow.store.read()
    rows = fixture_questions(18)
    state['dataset'] = {'train': rows[:6], 'validation': rows[6:]}
    state['validation_measurements'] = measurement(rows[6:], 0)
    flow._seal_validation(state)
    return flow, state


def propose(flow, state, job, reply):
    state['awaiting'] = 'edit'
    request = {'payload': {'context': flow._edit_context(state)}}
    flow._consume(state, {'reply': reply}, job, request=request)
    assert state['stage'] == 'validate_candidate'


def compare_candidate(flow, state, scores):
    state['awaiting'] = 'validate_candidate'
    flow._consume(state, {'measurements': scores}, f"synthetic-candidate-measurement-{state['attempt']}")
    assert state['stage'] == 'accept'
    flow.store.save(state)
    flow.step()
    return flow.store.read()


def improvement_scores(state):
    rows = state['dataset']['validation']
    scores = measurement(rows, 0)
    for row in rows[:6]:
        scores[row['id']][0]['score'] = 1
    return scores


def finish(flow, state):
    candidate = state['current']['sha256']
    state['train_measurements'] = {
        row['id']: [{
            'identity': digest([candidate, row['id']]),
            'status': 'scored',
            'candidate_sha256': candidate,
            'question_sha256': digest(row),
            'trial': 0,
            'sample': 'formal',
            'score': 1,
            'turns': [{'answer': 'Synthetic training answer.', 'score': 1}],
        }]
        for row in state['dataset']['train']
    }
    state['stage'] = 'plan'
    flow._decide(state, {'action': 'finish', 'reason': 'The measured target was reached.',
                         'attempted': [], 'unresolved': [], 'confidence': 1})
    flow.store.save(state)
    result = flow.status()
    assert result['stage'] == 'frozen'
    return result


def test_frozen_bundle_contains_only_adopted_plugins_in_install_order(tmp_path, unit_check_library):
    plugin_library = unit_check_library
    unit_check = library.load(UNIT_CHECK_REF, plugin_library)
    license_text = b'Copyright 2026 Fixture Authors\n\nPermission to use these fixtures.\n'
    first = import_skill(tmp_path, 'z-first', plugin_library, publisher='k-dense', license_text=license_text)
    second = import_skill(tmp_path, 'a-second', plugin_library, license_text=license_text)
    rejected = import_skill(tmp_path, 'rejected', plugin_library)
    refs = [package.receipt()['ref'] for package in (first, second, rejected)]
    assert refs == ['k-dense/z-first@0.1.0', 'a-second@0.1.0', 'rejected@0.1.0']
    flow, state = start_workflow(tmp_path, {'install': [UNIT_CHECK_REF], 'available': refs,
                                           'library': str(plugin_library)})
    flow.store.save(state)
    plugin_library.rename(tmp_path / 'unavailable-library')
    flow = Workflow(flow.store.root, env={})
    state = flow.store.read()
    lock_path = flow.store.root / LOCK_PATH

    propose(flow, state, 'adopted-plugin-edit',
            {'hypothesis': 'Install two selected Skills.', 'plugin_changes': {'install': refs[:2], 'remove': []}})
    candidate = state['candidate']['sha256']
    assert not lock_path.exists()
    scores = improvement_scores(state)
    state = compare_candidate(flow, state, scores)
    assert state['stage'] == 'train'
    assert state['current']['sha256'] == candidate
    assert state['history'][-1]['adopted']
    adopted = Path(state['current']['path'])
    assert codex_skill(adopted, 'z-first', 'k-dense').read_bytes() == first.files['SKILL.md'][0]
    assert codex_skill(adopted, 'a-second').read_bytes() == second.files['SKILL.md'][0]
    market = read_json(adopted / CODEX_MARKETS / 'k-dense/.agents/plugins/marketplace.json')
    assert market['name'] == 'k-dense'
    assert [entry['name'] for entry in market['plugins']] == ['z-first']
    assert [row['codex_plugin'] for row in install.installed(adopted)] == [
        'unit-check@local', 'z-first@k-dense', 'a-second@local',
    ]
    assert not lock_path.exists()

    propose(flow, state, 'rejected-plugin-edit',
            {'hypothesis': 'Try an additional Skill.', 'plugin_changes': {'install': refs[2:], 'remove': []}})
    state = compare_candidate(flow, state, scores)
    assert state['stage'] == 'analyze'
    assert state['current']['sha256'] == candidate
    assert not state['history'][-1]['adopted']

    status = finish(flow, state)
    assert status['plugin_bundle']['status'] == 'ready'
    assert status['plugin_bundle']['manifest'] == str(LOCK_PATH)
    lock = read_json(lock_path)
    assert lock['schema'] == 'harnessgrad.plugin-bundle.v1'
    assert lock['base_harness'] == {
        'name': 'codex',
        'version': read_json(CODEX / 'harness.json')['version'],
        'sha256': artifacts.identity(CODEX),
    }
    assert lock['harness_sha256'] == candidate
    assert lock['remove'] == []
    packages = [unit_check, first, second]
    archive_names = ['unit-check@1.0.0.zip', 'k-dense--z-first@0.1.0.zip', 'a-second@0.1.0.zip']
    assert lock['plugins'] == [
        {**package.receipt(), 'archive': f'plugins/{name}'}
        for package, name in zip(packages, archive_names, strict=True)
    ]
    assert str(tmp_path) not in lock_path.read_text()
    archives = lock_path.parent / 'plugins'
    assert {file.name for file in archives.iterdir()} == set(archive_names)
    for row, package in zip(lock['plugins'], packages, strict=True):
        with ZipFile(lock_path.parent / row['archive']) as archive:
            assert set(archive.namelist()) == set(package.files)
            assert all(archive.read(name) == content for name, (content, _) in package.files.items())

    replayed = tmp_path / 'replayed'
    assert plugin_cli(['install', '--bundle', str(lock_path), '--harness', str(CODEX),
                       '--output', str(replayed)]) == 0
    assert artifacts.identity(replayed) == candidate
    assert codex_skill(replayed, 'z-first', 'k-dense').read_bytes() == first.files['SKILL.md'][0]
    assert codex_skill(replayed, 'z-first', 'k-dense').with_name('LICENSE').read_bytes() == license_text


def test_frozen_adopted_source_edit_requires_source_changes(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'install': [UNIT_CHECK_REF],
                                           'library': str(unit_check_library)})
    instruction = 'Follow the synthetic delivery rule.\n'
    propose(flow, state, 'adopted-source-edit',
            {'hypothesis': 'Change the base instructions.',
             'files': [{'path': 'AGENTS.md', 'content': instruction}]})
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['stage'] == 'train'
    assert (Path(state['current']['path']) / 'AGENTS.md').read_text() == instruction

    status = finish(flow, state)
    assert status['plugin_bundle']['status'] == 'source_changes_required'
    assert not (flow.store.root / LOCK_PATH).exists()
    assert not list((flow.store.root / 'delivery/plugins').glob('*.zip'))


def test_bundle_replays_removal_from_the_exact_base(tmp_path, unit_check_library):
    base = tmp_path / 'base-with-plugin'
    base_sha, _ = artifacts.assemble(CODEX, base, [UNIT_CHECK_REF], library=unit_check_library)
    assert codex_skill(base, 'unit-check').is_file()
    flow, state = start_workflow(tmp_path, {'available': [UNIT_CHECK_REF],
                                           'library': str(unit_check_library)}, base=base)
    propose(flow, state, 'adopted-removal',
            {'hypothesis': 'Remove the inherited Skill.',
             'plugin_changes': {'install': [], 'remove': ['unit-check']}})
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']
    status = finish(flow, state)
    assert status['plugin_bundle']['status'] == 'ready'
    lock_path = flow.store.root / LOCK_PATH
    lock = read_json(lock_path)
    assert lock['base_harness']['sha256'] == base_sha
    assert lock['plugins'] == []
    assert lock['remove'] == ['unit-check']

    replayed = tmp_path / 'replayed'
    assert plugin_cli(['install', '--bundle', str(lock_path), '--harness', str(base),
                       '--output', str(replayed)]) == 0
    assert artifacts.identity(replayed) == lock['harness_sha256']
    assert not codex_skill(replayed, 'unit-check').exists()


@pytest.mark.usefixtures('delivery_check_library')
def test_default_codex_can_choose_a_compatible_local_plugin(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, env={'HG_PLUGIN_LIBRARY': str(unit_check_library)})
    assert 'plugins' not in state['config']
    refs = {row['ref'] for row in flow._edit_context(state)['plugin_options']['install']}
    assert UNIT_CHECK_REF in refs
    assert 'delivery-check@1.0.0' not in refs
    assert not list((flow.store.root / 'plugin-pins').glob('*.zip'))

    propose(flow, state, 'default-plugin-edit',
            {'hypothesis': 'Use the local unit check Skill.',
             'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    assert codex_skill(state['candidate']['path'], 'unit-check').is_file()
    assert not codex_skill(state['current']['path'], 'unit-check').exists()


@pytest.mark.parametrize('library_source', ['deployment', 'per-run'])
def test_automatic_catalog_pins_only_selected_packages_and_reuses_the_pin(
        tmp_path, monkeypatch, library_source, unit_check_library):
    plugin_library = unit_check_library
    chosen = import_skill(tmp_path, 'chosen', plugin_library)
    unused = import_skill(tmp_path, 'unused', plugin_library)
    forbidden = import_skill(tmp_path, 'needs-network', plugin_library,
                             external_knowledge=True, network=True)
    env = {'HG_PLUGIN_LIBRARY': str(plugin_library)}
    plugins = None
    if library_source == 'per-run':
        env['HG_PLUGIN_LIBRARY'] = str(tmp_path / 'unused-deployment-library')
        plugins = {'library': str(plugin_library)}

    original_load = library.load
    loads = []

    def load(ref, *args, **kwargs):
        loads.append(ref)
        return original_load(ref, *args, **kwargs)

    monkeypatch.setattr(library, 'load', load)
    flow, state = start_workflow(tmp_path, plugins, env=env)
    refs = {row['ref'] for row in flow._edit_context(state)['plugin_options']['install']}
    chosen_ref = chosen.receipt()['ref']
    assert {UNIT_CHECK_REF, chosen_ref, unused.receipt()['ref']} <= refs
    assert forbidden.receipt()['ref'] not in refs
    assert not loads
    pins = flow.store.root / 'plugin-pins'
    assert not list(pins.glob('*.zip'))

    flow.store.save(state)
    reply = {'hypothesis': 'Use the selected local Skill.',
             'plugin_changes': {'install': [chosen_ref], 'remove': []}}
    propose(flow, state, 'first-plugin-edit', reply)
    first = state['candidate']['sha256']
    assert loads == [chosen_ref]
    assert {file.name for file in pins.glob('*.zip')} == {f'{chosen.sha256}.zip'}

    # The receipt and pin survived even though candidate state was never committed.
    plugin_library.rename(tmp_path / 'unavailable-library')
    flow = Workflow(flow.store.root, env=env)
    state = flow.store.read()
    propose(flow, state, 'first-plugin-edit', reply)
    assert state['candidate']['sha256'] == first
    state = compare_candidate(flow, state, state['validation_measurements'])
    assert not state['history'][-1]['adopted']

    propose(flow, state, 'later-plugin-edit', reply)
    assert loads == [chosen_ref]
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']
    assert finish(flow, state)['plugin_bundle']['status'] == 'ready'
    lock = read_json(flow.store.root / LOCK_PATH)
    assert [row['ref'] for row in lock['plugins']] == [chosen_ref]


def test_explicit_empty_available_disables_automatic_catalog(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'available': [], 'library': str(unit_check_library)})
    assert not flow._edit_context(state).get('plugin_options', {}).get('install')
    with pytest.raises(ValueError, match='outside the authorized catalog'):
        propose(flow, state, 'opted-out-plugin-edit',
                {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    assert state['candidate'] is None


def test_automatic_catalog_does_not_authorize_removing_inherited_plugins(tmp_path, unit_check_library):
    base = tmp_path / 'base-with-plugin'
    artifacts.assemble(CODEX, base, [UNIT_CHECK_REF], library=unit_check_library)
    flow, state = start_workflow(tmp_path, base=base, env={'HG_PLUGIN_LIBRARY': str(unit_check_library)})
    assert 'unit-check' not in flow._edit_context(state).get('plugin_options', {}).get('remove', [])
    with pytest.raises(ValueError, match='outside the authorized catalog'):
        propose(flow, state, 'inherited-plugin-removal',
                {'plugin_changes': {'install': [], 'remove': ['unit-check']}})
    assert state['candidate'] is None
