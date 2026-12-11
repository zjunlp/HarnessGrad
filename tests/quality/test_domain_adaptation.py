"""Customization starts only from a prepared Base Harness."""
from pathlib import Path

import pytest

from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow.runs import Workflow
from test_domain_customization import fixture_config


pytestmark = pytest.mark.usefixtures('offline_pi_runtime')


@pytest.fixture
def base_config(tmp_path):
    config = fixture_config(tmp_path)
    config['plugins'] = {'available': [], 'library': str(tmp_path / 'plugin-library')}
    return config, Path(config['harness'])


@pytest.mark.parametrize('missing_file', ['harness.json', 'agent.py'])
def test_initialization_rejects_unprepared_base_harness(tmp_path, base_config, missing_file):
    config, source = base_config
    (source / missing_file).unlink()
    before = identity(source)
    root = tmp_path / 'run'
    flow = Workflow(root, env={})

    with pytest.raises(ValueError, match='^Base Harness must be prepared before customization:'):
        flow.initialize(config)

    assert identity(source) == before
    assert not (root / 'state.json').exists()
    assert not (root / 'versions' / 'baseline').exists()


def test_initialization_copies_prepared_base_without_rewriting_it(tmp_path, base_config):
    config, source = base_config
    (source / 'system.txt').write_text('Original behavior', encoding='utf-8')
    before = identity(source)
    flow = Workflow(tmp_path / 'run', env={})
    flow.initialize(config)

    state = flow.store.read()
    baseline = Path(state['current']['path'])
    assert state['runner'] == 'pi'
    assert baseline != source
    assert identity(baseline) == state['current']['sha256'] == before
    assert identity(source) == before
