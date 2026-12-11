"""Offline integration tests for delivering the plugins of a frozen Harness."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import acceptance, artifacts, candidates, evaluation, timeline
from harnessgrad.customization.workflow.contracts import configuration, digest, read_json
from harnessgrad.customization.workflow.plugin_delivery import adopted_changes
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.entrypoints.customization_plugins import main as plugin_cli
from harnessgrad.entrypoints.domain_customization import main as workflow_cli
from harnessgrad.plugins import install, library, local_store

from test_domain_customization import ROOT, fixture_config, fixture_questions, measurement


pytestmark = pytest.mark.usefixtures('offline_pi_runtime')

CODEX = ROOT / 'base_harness' / 'codex'
UNIT_CHECK_REF = 'unit-check@1.0.0'
LOCK_PATH = Path('delivery/plugin-bundle.json')
CODEX_MARKETS = Path('plugins/.harnessgrad-marketplaces')


def timeline_rows(flow):
    raw = (flow.store.root / timeline.FILENAME).read_text()
    return [json.loads(line) for line in raw.splitlines()]


def test_adopted_changes_include_versions_and_derived_replacements():
    def receipt(ref):
        return {'ref': ref, 'sha256': '0' * 64, 'external_knowledge': False, 'network': False}

    base = [receipt(ref) for ref in ('unchanged@1.0.0', 'upgrade@1.0.0', 'upstream/skill@1.0.0', 'unused@1.0.0')]
    adopted = [receipt(ref) for ref in ('new@1.0.0', 'unchanged@1.0.0', 'upgrade@2.0.0', 'generated/skill@1.0.1')]
    authored = {
        'generated/skill@1.0.0': {'source': {'derived_from': {'ref': 'upstream/skill@1.0.0'}}},
        'generated/skill@1.0.1': {'source': {'derived_from': {'ref': 'generated/skill@1.0.0'}}},
    }
    assert adopted_changes(base, base, {}) == {'added': [], 'removed': [], 'modified': []}
    assert adopted_changes(base, adopted, authored) == {
        'added': ['new@1.0.0'], 'removed': ['unused@1.0.0'],
        'modified': [
            {'from': 'upgrade@1.0.0', 'to': 'upgrade@2.0.0'},
            {'from': 'upstream/skill@1.0.0', 'to': 'generated/skill@1.0.1'},
        ],
    }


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
    config.update(harness=str(base), target=.5, sources=[])
    if plugins is not None:
        config['plugins'] = plugins
    flow = Workflow(tmp_path / 'run', env={'HG_PLUGIN_CATALOG_OFFLINE': '1', **(env or {})})
    flow.initialize(configuration(config, base=tmp_path))
    state = flow.store.read()
    rows = fixture_questions(18)
    state['dataset'] = {'train': rows[:6], 'validation': rows[6:]}
    state['validation_measurements'] = measurement(rows[6:], 0)
    return flow, state


def save_drafts(flow, state, job, drafts):
    refs = []
    for draft in drafts:
        name, base = draft['name'], draft.get('base')
        with TemporaryDirectory(dir=flow.root) as workspace:
            if base:
                candidates.checkout(flow.root, state, workspace, base, name, env=flow.env)
            for edit in draft['files']:
                path = Path(workspace) / name / edit['path']
                if edit.get('delete'):
                    path.unlink()
                else:
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(edit['content'])
            record = candidates.author(flow.root, state, workspace, name, job, name=name, base=base, env=flow.env)
        state['authored_drafts'][record['ref']] = record
        refs.append(record['ref'])
    return refs


def propose(flow, state, job, reply):
    changes = dict(reply['plugin_changes'])
    if drafts := reply.get('fixture_drafts'):
        changes['install'] = save_drafts(flow, state, job, drafts)
    inputs = {'current': state['current'], 'changes': changes, 'hypothesis': reply.get('hypothesis', '')}
    entry = {'id': job, 'kind': 'assemble', 'inputs': inputs}
    ops = flow.jobs.ops
    ops.check_job(state, 'assemble', inputs)
    with timeline.bind(flow.root / 'jobs' / job, env=flow.env):
        result = ops.run(state, entry)
        ops.commit(state, entry, result)


def validation_result(flow, state, candidate, scores):
    binding = evaluation.measure_spec(flow.root, state, 'validation', candidate, env=flow.env)
    trials = {key: [{**row, 'identity': digest([binding, key, i])} for i, row in enumerate(values)]
              for key, values in scores.items()}
    summary = acceptance.summary(state['dataset']['validation'], trials, state['config']['execution']['trials'])
    return {'measurements': trials, 'binding': binding, 'models': binding['models'],
            'summary': {key: value for key, value in summary.items() if key != 'per_task'}}


def compare_candidate(flow, state, scores):
    baseline = validation_result(flow, state, state['current'], state['validation_measurements'])
    proposed = validation_result(flow, state, state['candidate'], scores)
    result = {'current': state['current'], 'candidate': state['candidate'], 'baseline': baseline,
              'measurement': proposed, 'decision': evaluation.compare(state, baseline, proposed)}
    entry = {'kind': 'compare', 'id': 'compare-' + state['candidate']['job'], 'inputs': {}}
    flow.jobs.ops.commit(state, entry, result)
    flow.store.save(state)
    return flow.store.read()


def improvement_scores(state):
    rows = state['dataset']['validation']
    scores = measurement(rows, 0)
    for row in rows[:6]:
        scores[row['id']][0]['score'] = 1
    return scores


def finish(flow, state):
    evaluation_ops = flow.jobs.ops.evaluation
    if not state.get('validation_binding'):
        validation = validation_result(flow, state, state['current'], state['validation_measurements'])
        evaluation_ops.commit(state, {'kind': 'validate', 'id': 'baseline'},
                              {'current': state['current'], 'measurement': validation})
    request = evaluation_ops.finish_request(state, 'The measured target was reached.', [])
    evaluation_ops.deliver(state, request)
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
    assert state['stage'] == 'plan'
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
    assert state['stage'] == 'plan'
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
        'sha256': identity(CODEX),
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
    assert identity(replayed) == candidate
    assert codex_skill(replayed, 'z-first', 'k-dense').read_bytes() == first.files['SKILL.md'][0]
    assert codex_skill(replayed, 'z-first', 'k-dense').with_name('LICENSE').read_bytes() == license_text


def test_rejected_direct_edits_preserve_plugin_delivery(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'install': [UNIT_CHECK_REF],
                                           'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})

    def assert_direct_edits_rejected(*paths):
        current = Path(state['current']['path'])
        receipts = install.installed(current)
        for index, path in enumerate(paths):
            original = path.read_bytes()
            with pytest.raises(ValueError, match='plugin_changes needs install and remove lists'):
                propose(flow, state, f'direct-edit-{state["attempt"]}-{index}',
                        {'hypothesis': 'Replace the instructions in place.',
                         'plugin_changes': {'install': [], 'remove': [], 'files': [
                             {'path': path.relative_to(current).as_posix(), 'content': 'Changed instruction.'},
                         ]}})
            assert path.read_bytes() == original
        assert state['candidate'] is None
        assert install.installed(current) == receipts

    current = Path(state['current']['path'])
    assert_direct_edits_rejected(current / 'AGENTS.md', codex_skill(current, 'unit-check'))

    name = 'observation-check'
    tested = skill_text(name, 'The checked observation.')
    propose(flow, state, 'author-plugin', authored_reply(name, [
        {'path': 'SKILL.md', 'content': tested},
    ]))
    _, authored = install.installed(state['candidate']['path'])
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']
    assert_direct_edits_rejected(codex_skill(state['current']['path'], name, 'generated'))

    status = finish(flow, state)['plugin_bundle']
    assert status['status'] == 'ready'
    lock_path = flow.store.root / LOCK_PATH
    lock = read_json(lock_path)
    assert lock['harness_sha256'] == state['current']['sha256']
    assert [package['ref'] for package in lock['plugins']] == [UNIT_CHECK_REF, authored['ref']]
    with ZipFile(lock_path.parent / lock['plugins'][1]['archive']) as archive:
        assert archive.read('SKILL.md').decode() == tested
    assert {row['ref'] for row in library.list_plugins(unit_check_library)} == {UNIT_CHECK_REF, authored['ref']}
    assert status['library']['published'] == [authored['ref']]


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
    assert identity(replayed) == lock['harness_sha256']
    assert not codex_skill(replayed, 'unit-check').exists()


@pytest.mark.usefixtures('delivery_check_library')
def test_default_codex_can_choose_a_compatible_local_plugin(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, env={'HG_PLUGIN_LIBRARY': str(unit_check_library)})
    assert 'plugins' not in state['config']
    options = candidates.search(flow.root, state, env=flow.env)
    refs = {row['ref'] for row in options['available'] if row['installable']}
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
    options = candidates.search(flow.root, state, env=flow.env)
    refs = {row['ref'] for row in options['available'] if row['installable']}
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
    rows = timeline_rows(flow)
    catalog = next(row for row in rows if row['event'] == 'plugin_catalog_snapshot' and row['status'] == 'completed')
    assert catalog['fields']['count'] >= 3
    resolved = [row for row in rows if row['event'] == 'plugin_package_resolve'
                and row['fields']['operation'] == 'on_demand' and row['status'] != 'started']
    assert [(row['job'], row['status'], row['fields']['plugin_ref']) for row in resolved] == [
        ('first-plugin-edit', 'completed', chosen_ref), ('later-plugin-edit', 'reused', chosen_ref)]
    applied = [row for row in rows if row['event'] == 'plugin_candidate_install'
               and row['fields']['operation'] == 'install']
    assert [row['fields']['plugin_ref'] for row in applied] == [chosen_ref, chosen_ref]


def test_explicit_empty_available_disables_automatic_catalog(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'available': [], 'library': str(unit_check_library)})
    assert not candidates.search(flow.root, state, env=flow.env)['available']
    with pytest.raises(ValueError, match='outside the authorized catalog'):
        propose(flow, state, 'opted-out-plugin-edit',
                {'plugin_changes': {'install': [UNIT_CHECK_REF], 'remove': []}})
    assert state['candidate'] is None


def test_automatic_catalog_does_not_authorize_removing_inherited_plugins(tmp_path, unit_check_library):
    base = tmp_path / 'base-with-plugin'
    artifacts.assemble(CODEX, base, [UNIT_CHECK_REF], library=unit_check_library)
    flow, state = start_workflow(tmp_path, base=base, env={'HG_PLUGIN_LIBRARY': str(unit_check_library)})
    assert 'unit-check' not in candidates.search(flow.root, state, env=flow.env)['removable']
    with pytest.raises(ValueError, match='outside the authorized catalog'):
        propose(flow, state, 'inherited-plugin-removal',
                {'plugin_changes': {'install': [], 'remove': ['unit-check']}})
    assert state['candidate'] is None


def authored_reply(name, files, *, base=None, remove=()):
    draft = {'name': name, 'files': files}
    if base is not None:
        draft['base'] = base
    return {'hypothesis': 'Improve the synthetic observation workflow.',
            'plugin_changes': {'install': [], 'remove': list(remove)}, 'fixture_drafts': [draft]}


def skill_text(name, instructions):
    return f'---\nname: {name}\ndescription: A synthetic test skill.\n---\n\n{instructions}\n'


def test_frozen_bundle_promotes_only_the_tested_authored_revision(tmp_path, unit_check_library):
    config = {'library': str(unit_check_library)}
    env = {'HG_PLUGIN_CATALOG_OFFLINE': '1'}
    flow, state = start_workflow(tmp_path, config, env=env)
    name = 'observations'
    manifest = {'schema': 'harnessgrad.plugin.v1', 'name': name, 'components': [
        {'kind': 'skill', 'name': name, 'path': 'skill'},
        {'kind': 'workbench', 'name': name, 'path': 'workbench'},
    ]}
    workbench = '<html><title>Observation Viewer</title></html>\n'
    original = authored_reply(name, [
        {'path': 'plugin.json', 'content': json.dumps(manifest)},
        {'path': 'skill/SKILL.md', 'content': skill_text(name, 'Read the original observation.')},
        {'path': 'skill/scratch.txt', 'content': 'A temporary note.\n'},
        {'path': 'workbench/index.html', 'content': workbench},
    ])
    flow.store.save(state)
    propose(flow, state, 'author-plugin', original)
    first_candidate = state['candidate']
    first, = install.installed(first_candidate['path'])
    identifier, _ = library.parse_reference(first['ref'])
    assert identifier == f'generated/{name}'
    assert {component['kind'] for component in first['components']} == {'skill', 'workbench'}
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]

    # Replaying the same completed proposal keeps its exact pre-evaluation version.
    flow = Workflow(flow.store.root, env=env)
    state = flow.store.read()
    propose(flow, state, 'author-plugin', original)
    assert state['candidate'] == first_candidate
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']
    assert identifier in candidates.search(flow.root, state, env=flow.env)['removable']

    revised = skill_text(name, 'Read the revised observation.')
    propose(flow, state, 'revise-plugin', authored_reply(name, [
        {'path': 'skill/SKILL.md', 'content': revised},
        {'path': 'skill/scratch.txt', 'delete': True},
    ], base=first['ref'], remove=[identifier]))
    second, = install.installed(state['candidate']['path'])
    assert second['ref'] != first['ref']
    assert library.parse_reference(second['ref'])[0] == identifier
    assert codex_skill(state['candidate']['path'], name, 'generated').read_text() == revised
    assert not codex_skill(state['candidate']['path'], name, 'generated').with_name('scratch.txt').exists()
    state = compare_candidate(flow, state, measurement(state['dataset']['validation'], 1))
    assert state['history'][-1]['adopted']

    propose(flow, state, 'reject-plugin', authored_reply('unused-observation', [
        {'path': 'SKILL.md', 'content': skill_text('unused-observation', 'An unused alternative.')},
    ]))
    rejected, = [row for row in install.installed(state['candidate']['path']) if row['ref'] != second['ref']]
    state = compare_candidate(flow, state, state['validation_measurements'])
    assert not state['history'][-1]['adopted']
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]

    propose(flow, state, 'install-rejected-draft', {'plugin_changes': {'install': [rejected['ref']], 'remove': []}})
    assert rejected['ref'] in {row['ref'] for row in install.installed(state['candidate']['path'])}
    state = compare_candidate(flow, state, state['validation_measurements'])
    assert not state['history'][-1]['adopted']
    revised_rejection = skill_text('unused-observation', 'Reconsider the failed approach.')
    propose(flow, state, 'revise-rejected-draft', authored_reply('unused-observation', [
        {'path': 'SKILL.md', 'content': revised_rejection},
    ], base=rejected['ref']))
    revised_ref, = set(row['ref'] for row in install.installed(state['candidate']['path'])) - {second['ref']}
    assert revised_ref != rejected['ref']
    assert codex_skill(state['candidate']['path'], 'unused-observation', 'generated').read_text() == revised_rejection
    state = compare_candidate(flow, state, state['validation_measurements'])
    assert not state['history'][-1]['adopted']

    status = finish(flow, state)['plugin_bundle']
    assert status['status'] == 'ready'
    assert status['library']['published'] == [second['ref']]
    assert {row['ref'] for row in library.list_plugins(unit_check_library)} == {UNIT_CHECK_REF, second['ref']}
    lock_path = flow.store.root / LOCK_PATH
    delivered, = read_json(lock_path)['plugins']
    assert delivered['ref'] == second['ref']
    assert delivered['sha256'] == second['sha256']
    assert rejected['ref'] not in lock_path.read_text()
    assert revised_ref not in lock_path.read_text()
    package = library.load(second['ref'], unit_check_library)
    assert package.files['skill/SKILL.md'][0].decode() == revised
    assert package.files['workbench/index.html'][0].decode() == workbench
    assert 'skill/scratch.txt' not in package.files
    with ZipFile(lock_path.parent / delivered['archive']) as archive:
        assert {path: archive.read(path) for path in archive.namelist()} == {
            path: contents for path, (contents, _) in package.files.items()}

    replayed = tmp_path / 'replayed'
    assert plugin_cli(['install', '--bundle', str(lock_path), '--harness', str(CODEX),
                       '--output', str(replayed)]) == 0
    assert identity(replayed) == state['current']['sha256']


def test_removing_an_authored_plugin_keeps_it_out_of_final_library(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    name = 'temporary-check'
    propose(flow, state, 'create-temporary-plugin', authored_reply(name, [
        {'path': 'SKILL.md', 'content': skill_text(name, 'A temporary observation check.')},
    ]))
    package, = install.installed(state['candidate']['path'])
    identifier, _ = library.parse_reference(package['ref'])
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']

    propose(flow, state, 'remove-temporary-plugin', {'hypothesis': 'Remove the temporary proposal.',
            'plugin_changes': {'install': [], 'remove': [identifier]}})
    assert not install.installed(state['candidate']['path'])
    state = compare_candidate(flow, state, measurement(state['dataset']['validation'], 1))
    assert state['history'][-1]['adopted']

    assert finish(flow, state)['plugin_bundle']['status'] == 'ready'
    assert read_json(flow.store.root / LOCK_PATH)['plugins'] == []
    assert not list((flow.store.root / 'delivery/plugins').iterdir())
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]


def test_forked_authored_plugin_keeps_upstream_content_and_license(tmp_path, unit_check_library):
    license_text = b'Copyright Fixture Author\n\nPermission to use this synthetic fixture.\n'
    upstream = import_skill(tmp_path, 'source-check', unit_check_library,
                            publisher='fixture-publisher', license_text=license_text)
    upstream_ref = upstream.receipt()['ref']
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    name = 'derived-check'
    derived_text = skill_text(name, 'A revised check for this synthetic workflow.')
    propose(flow, state, 'fork-upstream-plugin', authored_reply(name, [
        {'path': 'SKILL.md', 'content': derived_text},
    ], base=upstream_ref))
    derived, = install.installed(state['candidate']['path'])
    assert library.parse_reference(derived['ref'])[0] == f'generated/{name}'
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']

    assert finish(flow, state)['plugin_bundle']['status'] == 'ready'
    package = library.load(derived['ref'], unit_check_library)
    assert package.files['SKILL.md'][0].decode() == derived_text
    assert package.files['LICENSE'][0] == license_text
    assert package.source['derived_from'] == {'ref': upstream_ref, 'sha256': upstream.sha256}
    assert library.load(upstream_ref, unit_check_library).files == upstream.files


def test_explicit_available_scope_cannot_be_bypassed_by_authoring(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'available': [UNIT_CHECK_REF], 'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    name = 'unapproved-check'
    with pytest.raises(ValueError, match='plugin authoring is disabled'):
        propose(flow, state, 'draft-outside-catalog', authored_reply(name, [
            {'path': 'SKILL.md', 'content': skill_text(name, 'Outside the explicit selection.')},
        ]))
    assert state['candidate'] is None
    assert [row['ref'] for row in library.list_plugins(unit_check_library)] == [UNIT_CHECK_REF]


def test_frozen_delivery_retries_library_promotion_without_new_measurements(
        tmp_path, unit_check_library, monkeypatch):
    flow, state = start_workflow(tmp_path, {'library': str(unit_check_library)},
                                 env={'HG_PLUGIN_CATALOG_OFFLINE': '1'})
    names = ('ready-observation', 'retry-observation')
    drafts = [{'name': name, 'files': [{'path': 'SKILL.md',
              'content': skill_text(name, 'The observation to keep.')}]} for name in names]
    propose(flow, state, 'author-before-retry', {'hypothesis': 'Exercise both promotion outcomes.',
            'plugin_changes': {'install': [], 'remove': []}, 'fixture_drafts': drafts})
    already_ready, package = install.installed(state['candidate']['path'])
    state = compare_candidate(flow, state, improvement_scores(state))
    assert state['history'][-1]['adopted']

    original_save = local_store.save

    def fail_save(root, candidate, *args, **kwargs):
        if candidate.name == names[1]:
            raise OSError('Synthetic library write failure.')
        return original_save(root, candidate, *args, **kwargs)

    with monkeypatch.context() as unavailable:
        unavailable.setattr(local_store, 'save', fail_save)
        status = finish(flow, state)
    assert status['plugin_bundle']['status'] == 'ready'
    assert status['plugin_bundle']['library']['status'] == 'pending'
    assert status['plugin_bundle']['library']['published'] == [already_ready['ref']]
    lock_path = flow.store.root / LOCK_PATH
    lock_bytes = lock_path.read_bytes()
    adopted = status['current']
    measurements = flow.store.read()['validation_measurements']
    pin = flow.store.root / 'plugin-pins' / f"{package['sha256']}.zip"
    pin.write_bytes(b'damaged pin with a verified delivery ZIP')

    flow.resume()
    assert flow.status()['plugin_bundle']['library']['published'] == [already_ready['ref'], package['ref']]
    assert flow.status()['current'] == adopted
    assert flow.store.read()['validation_measurements'] == measurements
    assert lock_path.read_bytes() == lock_bytes
    assert library.load(package['ref'], unit_check_library).sha256 == package['sha256']
    rows = timeline_rows(flow)
    promoted = [row for row in rows if row['event'] == 'plugin_library_publish'
                and row['fields']['operation'] == 'promote' and row['status'] != 'started']
    assert [(row['fields']['plugin_ref'], row['status']) for row in promoted] == [
        (already_ready['ref'], 'completed'), (package['ref'], 'failed'), (package['ref'], 'completed')]
    assert promoted[1]['fields']['error_type'] == 'OSError'
    assert any(row['event'] == 'plugin_library_publish' and row['status'] == 'partial'
               and row['fields']['code'] == 'pending_promotion' for row in rows)
    assert 'Synthetic library write failure.' not in (flow.store.root / timeline.FILENAME).read_text()


@pytest.mark.parametrize('pin_state', ['valid', 'missing', 'damaged'])
def test_missing_delivery_zip_is_reported_and_repaired_from_the_pin(tmp_path, unit_check_library,
                                                                  capsys, pin_state):
    flow, state = start_workflow(tmp_path, {'install': [UNIT_CHECK_REF], 'library': str(unit_check_library)})
    state['validation_measurements'] = measurement(state['dataset']['validation'], 1)
    status = finish(flow, state)
    root = flow.store.root
    manifest_path = root / LOCK_PATH
    manifest_bytes = manifest_path.read_bytes()
    plugin, = read_json(manifest_path)['plugins']
    report_path = root / 'delivery.json'
    frozen_report = read_json(report_path)
    pin = root / 'plugin-pins' / f"{plugin['sha256']}.zip"
    original = pin.read_bytes()
    zip_path = manifest_path.parent / plugin['archive']
    zip_path.unlink()
    if pin_state == 'missing':
        pin.unlink()
    elif pin_state == 'damaged':
        pin.write_bytes(b'nonempty damaged ZIP')

    unavailable = {'status': 'package_unavailable', 'ref': UNIT_CHECK_REF}
    unchanged_timeline = (root / timeline.FILENAME).read_bytes()
    assert flow.status()['plugin_bundle'] == unavailable
    assert (root / timeline.FILENAME).read_bytes() == unchanged_timeline
    assert read_json(report_path) == frozen_report
    if pin_state != 'valid':
        unit_check_library.rename(tmp_path / 'unavailable-plugin-library')
        if pin_state == 'damaged':
            other = import_skill(tmp_path, 'unit-check', unit_check_library, version='1.0.0')
            assert other.receipt()['ref'] == UNIT_CHECK_REF and other.sha256 != plugin['sha256']
        failure = {**unavailable, 'reason': 'pin_unavailable' if pin_state == 'missing' else 'pin_invalid'}
        assert flow.resume()['plugin_bundle'] == failure
        assert read_json(report_path)['plugin_bundle'] == failure
        assert not zip_path.exists()
        pin.write_bytes(original)

    code = workflow_cli(['resume', '--run-dir', str(root)], env={'HG_CUSTOMIZATION_MODEL': 'different-model'})
    assert code == 0
    assert json.loads(capsys.readouterr().out)['plugin_bundle'] == status['plugin_bundle']
    assert zip_path.read_bytes() == original
    assert manifest_path.read_bytes() == manifest_bytes
    assert read_json(report_path) == frozen_report
    assert flow.store.read()['current'] == status['current']
    assert flow.store.read()['validation_measurements'] == state['validation_measurements']
    rows = timeline_rows(flow)
    repairs = [row for row in rows if row['event'] == 'plugin_bundle_repair' and row['status'] != 'started']
    assert repairs[-1]['status'] == 'completed'
    if pin_state != 'valid':
        assert repairs[0]['status'] == 'failed'
        assert repairs[0]['fields']['code'] == failure['reason']
    assert any(row['event'] == 'plugin_bundle_archive' and row['status'] == 'completed'
               and row['fields']['operation'] == 'verify_pin' and row['fields']['plugin_ref'] == UNIT_CHECK_REF
               for row in rows)

    pin.unlink()
    assert flow.status()['plugin_bundle']['status'] == 'ready'
    restored = tmp_path / 'restored-harness'
    assert plugin_cli(['install', '--bundle', str(manifest_path), '--harness', str(CODEX),
                       '--output', str(restored)]) == 0
    assert identity(restored) == status['current']['sha256']


def test_repair_rebuilds_manifest_and_archive_from_the_exact_local_version(tmp_path, unit_check_library):
    flow, state = start_workflow(tmp_path, {'install': [UNIT_CHECK_REF], 'library': str(unit_check_library)})
    state['validation_measurements'] = measurement(state['dataset']['validation'], 1)
    frozen = finish(flow, state)
    root = flow.store.root
    manifest = root / LOCK_PATH
    expected_manifest = manifest.read_bytes()
    receipt, = read_json(manifest)['plugins']
    path = manifest.parent / receipt['archive']
    expected_archive = path.read_bytes()
    path.unlink()
    manifest.write_bytes(b'damaged manifest')
    (root / 'plugin-pins' / f"{receipt['sha256']}.zip").unlink()

    assert flow.resume()['plugin_bundle'] == frozen['plugin_bundle']
    assert manifest.read_bytes() == expected_manifest
    assert path.read_bytes() == expected_archive
    assert flow.store.read()['validation_measurements'] == state['validation_measurements']
    assert any(row['event'] == 'plugin_bundle_archive' and row['status'] == 'completed'
               and row['fields']['operation'] == 'verify_local_version' for row in timeline_rows(flow))
