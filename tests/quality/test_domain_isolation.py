"""Private evaluator archives must survive explicit runtime mount declarations."""
from pathlib import Path

import pytest

from eval.containers.private_mounts import reject_visible
from harnessgrad.customization.workflow import artifacts, execution, final_test
from harnessgrad.customization.workflow.engine import Workflow
from harnessgrad.customization.workflow.store import Store, atomic
from test_domain_customization import fixture_config, fixture_questions


@pytest.mark.parametrize('artifact', [
    'validation-versions/version.json', 'plugin-pins/package.zip',
    'delivery/plugin-bundle.json', 'delivery/plugins/package.zip',
])
@pytest.mark.parametrize('mount', ['directory', 'file', 'alias'])
def test_private_archive_cannot_be_exposed_by_runtime_mount(tmp_path, monkeypatch, mount, artifact):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config = fixture_config(tmp_path)
    root = tmp_path / 'run'
    private = root / artifact
    atomic(private, {'reference': 'synthetic-private-reference'})
    target = private if mount == 'file' else private.parent
    if mount == 'alias':
        alias = tmp_path / 'runtime-alias'
        alias.symlink_to(target, target_is_directory=True)
        target = alias
    source = Path(config['harness'])
    rows = fixture_questions(1)
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': artifacts.identity(source)},
               'questions': rows, 'models': {}, 'sample': 'validation', 'run_id': 'private-archive'}

    def actor(repo, task, **kwargs):
        # Use the same final-mount visibility validator as the native runner.
        # This deliberately visible mount is independent of the host's /tmp layout.
        reject_visible(['--ro-bind', str(target), '/actor/runtime'], kwargs['_private_paths'])
        return {'answer': 'synthetic-private-reference', 'trace': '', 'exit_code': 0, 'verdict': {}}

    with pytest.raises(ValueError, match='visible through sandbox mount'):
        execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert not list((root / 'observations').glob('*.json'))
    assert private.read_text().find('synthetic-private-reference') >= 0


@pytest.mark.parametrize('artifact', [
    'state.json', 'jobs/private.json', 'observations/private.json',
    'delivery.json', 'delivery/plugin-bundle.json', 'delivery/plugins/package.zip', 'plugin-pins/package.zip',
    'imports/private.json', 'validation-versions/private.json', 'final-input.json',
    'checkpoints/private.json', 'grading/private.json', 'relations/private.json',
])
def test_final_actor_cannot_mount_parent_development_artifacts(tmp_path, monkeypatch, artifact):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    root = tmp_path / 'run'
    flow = Workflow(root)
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    state['stage'] = 'frozen'
    flow.store.save(state)
    private = root / artifact
    if artifact != 'state.json':
        atomic(private, {'reference': 'synthetic-private-reference'})
    final = root / 'final-input.json'
    atomic(final, {'questions': fixture_questions(1)})
    before = (root / 'state.json').read_bytes()
    submitted = []
    monkeypatch.setattr(Store, 'submit',
                        lambda self, state, kind, payload, **kwargs: submitted.append(payload))
    assert final_test.launch(flow, final)['status'] == 'running'

    def actor(repo, task, **kwargs):
        reject_visible(['--ro-bind', str(private), '/actor/private.json'], kwargs['_private_paths'])
        raise AssertionError('private mount was not rejected')

    with pytest.raises(ValueError, match='visible through sandbox mount'):
        execution.measure(submitted[0], run_root=root / 'final-test', progress=lambda _: None, actor=actor)
    assert (root / 'state.json').read_bytes() == before
    assert not list((root / 'final-test' / 'observations').glob('*.json'))
