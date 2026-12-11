"""Reuse completed evaluation work and reject inconsistent run or Harness versions."""
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from eval.ckpt import source_tree
from harnessgrad.core.source_tree import identity
from harnessgrad.customization.workflow import execution
from harnessgrad.customization.workflow.contracts import ToolError, read_json
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.store import atomic
from harnessgrad.entrypoints.domain_customization import main
from test_domain_customization import fixture_config, fixture_questions


def test_build_replay_is_scoped_to_a_dispatch_or_an_active_assignment(tmp_path):
    jobs = Workflow(tmp_path / 'run', env={}).jobs
    state = {'operations': {}, 'work': {}}
    task = {'task': 'Complete the remaining cases.'}
    first = jobs.queue(state, 'build', task, parent='main')
    assert jobs.queue(state, 'build', task, parent='main') is first
    first['status'] = 'completed'
    second = jobs.queue(state, 'build', task, parent='main')
    assert second['id'] != first['id'] and second['session'] != first['session']
    second['status'] = 'completed'
    keyed = jobs.queue(state, 'build', task, parent='main', request_key='revision')
    keyed['status'] = 'completed'
    assert jobs.queue(state, 'build', task, parent='main', request_key='revision') is keyed
    with pytest.raises(ToolError, match='different assignment'):
        jobs.queue(state, 'build', {'task': 'Another task.'}, parent='main', request_key='revision')


def test_resume_replays_receipts_only_until_pi_finishes_the_turn(tmp_path):
    flow = Workflow(tmp_path / 'run', env={})
    flow.store.save({'runner': 'pi',
                     'work': {'child': {'id': 'child', 'kind': 'search', 'parent': 'build',
                                       'status': 'completed', 'result': {'results': []}}},
                     'pi_sessions': {'build': {'id': 'session', 'received': []}}})
    messages = []
    pi = SimpleNamespace(prompt=messages.append)
    entry = {'id': 'build', 'session': 'session'}

    def resume():
        observed = flow.jobs._start_turn(pi, entry, flow.store.read(), 'initial assignment', set())
        assert 'initial assignment' not in messages[-1]
        summary = json.loads(messages[-1].split('\n', 1)[1])
        return observed, [job['id'] for job in summary['completed_jobs']]

    # The first resume was interrupted before Pi finished processing the result.
    assert resume()[1] == ['child']
    observed, results = resume()
    assert results == ['child']
    flow.jobs._acknowledge_turn('build', observed)
    assert resume()[1] == []


@pytest.mark.usefixtures('offline_pi_runtime')
def test_cli_replaces_one_failed_reference_while_remaining_paused(tmp_path):
    config = fixture_config(tmp_path)
    config['plugins'] = {'library': str(tmp_path / 'library'), 'available': []}
    path = tmp_path / 'config.json'
    atomic(path, config)
    root = tmp_path / 'run'
    args = ['--run-dir', str(root)]
    assert main(['init', *args, '--config', str(path)], env={}) == 0
    assert main(['pause', *args], env={}) == 0
    flow = Workflow(root, env={})
    original = flow.store.read()['work']
    assert main(['add-reference', *args, '--id', 'extra', '--path', str(tmp_path / 'missing')], env={}) == 1
    assert [row['id'] for row in flow.store.read()['source_failures']] == ['extra']
    assert main(['retry-reference', *args, '--id', 'extra', '--text', 'Replacement.'], env={}) == 0
    state = flow.store.read()
    assert flow.store.pause_requested()
    assert not state['source_failures']
    assert [(source['id'], source['text']) for source in state['sources']] == [('extra', 'Replacement.')]
    assert all(state['work'][key] == job for key, job in original.items())


@pytest.mark.usefixtures('offline_pi_runtime')
def test_resume_rejects_implementation_changes_before_measurement(tmp_path):
    flow = Workflow(tmp_path / 'run', env={'HG_AGENT_BACKEND': 'mock'})
    flow.initialize(fixture_config(tmp_path))
    state = flow.store.read()
    assert not (flow.root / 'observations').exists()
    flow.implementation = 'different-implementation'
    with pytest.raises(ValueError, match='implementation changed'):
        flow.resume()
    assert flow.store.read() == state


def test_measurement_checks_one_workspace_for_all_trials(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config = fixture_config(tmp_path)
    config['execution']['trials'] = 2
    source = Path(config['harness'])
    rows = fixture_questions(3)
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
               'questions': rows, 'models': {}, 'sample': 'formal', 'run_id': 'batch'}
    root = tmp_path / 'run'
    inspected, executed = [], []
    collect = execution.collect

    def counted_collect(tree):
        inspected.append(tree)
        return collect(tree)

    def actor(repo, task, **options):
        assert options['sandbox'] is True
        executed.append(repo)
        return {'answer': 'fixture', 'exit_code': 0, 'verdict': {}}

    monkeypatch.setattr(execution, 'collect', counted_collect)
    result = execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert len(executed) == 6
    assert inspected == [executed[0]]
    assert set(executed) == set(inspected)
    assert result['measurements'].keys() == {row['id'] for row in rows}

    # An interrupted worker can leave a staging directory. Reusing the saved trial
    # scores must still validate a fresh copy rather than trusting leftover files.
    stale = next((root / 'measurements').iterdir()) / 'harness'
    stale.mkdir()
    (stale / 'agent.py').write_text('# leftover partial staging\n')
    replay = execution.measure(payload, run_root=root, progress=lambda _: None, actor=actor)
    assert replay == result
    assert len(executed) == 6
    assert len(inspected) == 2 and inspected[0] != inspected[1]
    assert stale not in inspected


def test_measurement_rejects_bytes_changed_during_source_copy(tmp_path, monkeypatch):
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    payload = {'config': config, 'candidate': {'path': str(source), 'sha256': identity(source)},
               'questions': fixture_questions(1), 'models': {}, 'sample': 'formal', 'run_id': 'stage-race'}
    root = tmp_path / 'run'
    copy_harness = source_tree.copy_harness

    def copy_changed_source(path, target, **options):
        original = path / 'agent.py'
        content = original.read_bytes()
        original.write_bytes(b'# changed just during the copy\n')
        try:
            copy_harness(path, target, **options)
        finally:
            original.write_bytes(content)

    def unexpected_actor(*args, **kwargs):
        pytest.fail('measurement ran an unverified workspace')

    monkeypatch.setattr(source_tree, 'copy_harness', copy_changed_source)
    with pytest.raises(ValueError, match='candidate changed before measurement'):
        execution.measure(payload, run_root=root, progress=lambda _: None, actor=unexpected_actor)
    assert not (root / 'observations').exists()
    assert not (root / 'checkpoints').exists()


def test_measurement_checks_managed_runtime_source_view(tmp_path):
    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    manifest_path = source / 'harness.json'
    manifest = read_json(manifest_path)
    manifest.update(name='pi', runtime={'kind': 'npm', 'source': 'pi'})
    atomic(manifest_path, manifest)
    generated = source / 'node_modules'
    generated.mkdir()
    (generated / 'cache').write_text('generated runtime fixture')
    candidate = {'path': str(source), 'sha256': identity(source)}

    repo = tmp_path / 'workspace'
    execution._stage_candidate(candidate, repo)
    assert not (repo / 'node_modules').exists()
    assert (repo / 'agent.py').read_bytes() == (source / 'agent.py').read_bytes()
