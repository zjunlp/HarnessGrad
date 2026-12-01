"""Baseline compatibility cannot rewrite the supplied behavior before measurement."""
import json
from pathlib import Path

import pytest

from harnessgrad.customization.workflow import artifacts
from harnessgrad.customization.workflow.engine import Workflow
from test_domain_customization import endpoint, fixture_config, actor_source, drive


@pytest.mark.parametrize('edit', [
    {'path': 'system.txt', 'content': 'New domain policy'},
    {'path': 'system.txt', 'delete': True},
    {'path': 'agent.py', 'content': actor_source(True)},
    {'path': 'system.txt', 'old': 'Original behavior', 'new': 'Changed behavior'},
    {'path': 'agent.py', 'executable': True},
])
def test_adaptation_rejects_existing_prompt_or_code_changes(tmp_path, edit):
    config = fixture_config(tmp_path); parent = Path(config['harness'])
    (parent / 'system.txt').write_text('Original behavior')
    before = artifacts.identity(parent)
    result = artifacts.apply_proposal(parent, tmp_path / 'candidate', {'files': [edit]}, adaptation=True)
    assert any('existing behavior files' in problem for problem in result['problems'])
    assert artifacts.identity(parent) == before


def test_adaptation_allows_identical_files_manifest_correction_and_added_wrapper(tmp_path):
    config = fixture_config(tmp_path); parent = Path(config['harness'])
    manifest = json.loads((parent / 'harness.json').read_text()); manifest['entrypoint'] = 'wrapper.py'
    wrapper = "import runpy\nfrom pathlib import Path\nrunpy.run_path(str(Path(__file__).with_name('agent.py')), run_name='__main__')\n"
    result = artifacts.apply_proposal(parent, tmp_path / 'candidate', {'files': [
        {'path': 'harness.json', 'content': json.dumps(manifest)},
        {'path': 'agent.py', 'content': (parent / 'agent.py').read_text()},
        {'path': 'wrapper.py', 'content': wrapper}]}, adaptation=True)
    assert not result['problems']
    assert (tmp_path / 'candidate/agent.py').read_bytes() == (parent / 'agent.py').read_bytes()
    assert json.loads((parent / 'harness.json').read_text())['entrypoint'] == 'agent.py'


def test_improvement_after_baseline_can_still_edit_behavior(tmp_path):
    config = fixture_config(tmp_path); parent = Path(config['harness'])
    result = artifacts.apply_proposal(parent, tmp_path / 'candidate', {'files': [
        {'path': 'agent.py', 'content': actor_source(True)}]}, adaptation=False)
    assert result['changed'] and not result['problems']


def test_improvement_records_a_mode_only_edit(tmp_path):
    config = fixture_config(tmp_path)
    parent = Path(config['harness'])
    candidate = tmp_path / 'candidate'
    result = artifacts.apply_proposal(parent, candidate, {'files': [
        {'path': 'agent.py', 'executable': True}]})
    assert result['changed'] and not result['problems']
    change, = artifacts.source_changes(parent, candidate)
    assert change['path'] == 'agent.py'
    assert change['before_sha256'] == change['after_sha256']
    assert change['before_executable'] is False and change['after_executable'] is True


def test_real_workers_reject_rewritten_baseline_then_repair_without_preflight(tmp_path, endpoint):
    env, requests, mode = endpoint
    mode.update(rewrite_adapt_once=True, retry_errors=True)
    config = fixture_config(tmp_path); parent = Path(config['harness'])
    (parent / 'harness.json').unlink(); before = artifacts.identity(parent)
    flow = Workflow(tmp_path / 'run', env=env); flow.initialize(config)
    state = drive(flow, timeout=100)
    assert state['stage'] == 'frozen', state.get('error')
    assert artifacts.identity(parent) == before
    contexts = [json.loads(r['messages'][1]['content']) for r in requests
                if 'You adapt a user-provided Harness' in r['messages'][0]['content']]
    assert len(contexts) == 2
    assert 'existing behavior files' in contexts[1]['repair']['error']
    checks = [e for e in state['events'] if e['kind'] == 'candidate_checked']
    assert checks[0]['proposal']['problems'] and not checks[1]['proposal']['problems']
    baseline = next(e for e in state['events'] if e['kind'] == 'baseline_measured')
    assert checks[1]['sequence'] < baseline['sequence']
    proposal = Path(checks[1]['proposal']['path'])
    assert (proposal / 'agent.py').read_bytes() == (parent / 'agent.py').read_bytes()
