"""Shared answer-model readiness without an external model service."""
from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys
import time

import pytest

from harnessgrad.customization.workflow import actor_preflight
from harnessgrad.entrypoints import domain_customization
from test_domain_customization import ROOT, fixture_config


@pytest.mark.parametrize('cancel', [False, True])
def test_probe_stops_a_running_helper_and_removes_its_scratch(tmp_path, monkeypatch, cancel):
    children = []
    scratch = []
    started = tmp_path / 'started'
    popen = subprocess.Popen

    def hang(argv, **options):
        scratch.append(Path(argv[-1]))
        process = popen([sys.executable, '-c',
                         'from pathlib import Path; import sys,time; Path(sys.argv[1]).touch(); time.sleep(30)',
                         str(started)], **options)
        children.append(process)
        return process

    monkeypatch.setattr(actor_preflight.subprocess, 'Popen', hang)
    start = time.monotonic()
    result = actor_preflight.probe_harness(tmp_path, {}, platform=ROOT, timeout=3 if cancel else 0.5,
                                          pause_requested=started.exists if cancel else None)
    assert result == {'ok': False, 'protocol': 'responses', 'code': 'cancelled' if cancel else 'timeout'}
    assert children[0].poll() is not None and not scratch[0].exists()
    assert time.monotonic() - start < (4 if cancel else 2)


@pytest.mark.parametrize('command', ['init', 'run'])
def test_cli_probes_effective_live_actor_before_initialization(tmp_path, monkeypatch, capsys, command):
    from harnessgrad.customization.workflow.engine import Workflow

    config = fixture_config(tmp_path)
    source = Path(config['harness'])
    manifest = source / 'harness.json'
    manifest.write_text(json.dumps({**json.loads(manifest.read_text()), 'external_adapter': 'codex'}))
    config['execution'].update(actor_timeout_s=12, request_timeout_s=9)
    cfg = tmp_path / 'config.json'
    cfg.write_text(json.dumps(config))
    dotenv = tmp_path / 'actor.env'
    dotenv.write_text('HG_CUSTOMIZATION_ACTOR_MODEL=dedicated\n'
                      'HG_CUSTOMIZATION_ACTOR_BASE_URL=https://fixture.invalid/v1\n'
                      'HG_CUSTOMIZATION_ACTOR_API_KEY=dedicated-fixture\n')
    env = {'HG_AGENT_MODEL': 'shared', 'HG_AGENT_BASE_URL': 'https://shared.invalid/v1',
           'HG_AGENT_API_KEY': 'shared-fixture', 'HG_AGENT_BACKEND': 'mock'}
    run = tmp_path / 'run'
    events = []

    def probe(harness, effective_env, *, platform, network, timeout, request_timeout, pause_requested):
        events.append('probe')
        assert Path(harness) == source and platform == ROOT
        assert network == config['protocol']['network'] and (timeout, request_timeout) == (12, 9)
        assert not pause_requested() and not (run / 'state.json').exists()
        assert effective_env['HG_AGENT_MODEL'] == 'dedicated'
        assert effective_env['HG_AGENT_BASE_URL'] == 'https://fixture.invalid/v1'
        assert effective_env['HG_AGENT_API_KEY'] == 'dedicated-fixture'
        return {'ok': False, 'protocol': 'responses', 'code': 'model_unavailable', 'status': 404}

    monkeypatch.setattr(actor_preflight, 'probe_harness', probe)
    monkeypatch.setattr(Workflow, 'initialize', lambda *args: events.append('initialize'))
    monkeypatch.setattr(Workflow, 'status', lambda *args: {'stage': 'sources'})
    code = domain_customization.main([command, '--config', str(cfg), '--run-dir', str(run),
                                     '--env-file', str(dotenv)], env=env)
    if command == 'init':
        assert code == 0 and events == ['initialize']
    else:
        assert code == 1 and events == ['probe']
        error = capsys.readouterr().err
        assert 'model_unavailable (HTTP 404)' in error
        assert all(env_value not in error for env_value in ('dedicated-fixture', 'shared-fixture'))


@pytest.mark.parametrize('command', ['step', 'resume', 'run'])
def test_cli_remembers_answer_preflight_for_the_initial_binding(tmp_path, monkeypatch, capsys, command):
    from harnessgrad.customization.workflow import engine
    from harnessgrad.customization.workflow.store import Store

    config = fixture_config(tmp_path)
    config['protocol'].update(external_knowledge=True, network='internet')
    source = Path(config['harness'])
    manifest = source / 'harness.json'
    original = manifest.read_text()
    manifest.write_text(json.dumps({**json.loads(original), 'external_adapter': 'codex'}))
    cfg = tmp_path / 'config.json'
    cfg.write_text(json.dumps(config))
    run = tmp_path / 'run'
    baseline = run / 'versions' / 'baseline'
    receipt = run / 'jobs' / '.cli-actor-preflight.json'
    env = {'HG_AGENT_MODEL': 'fixture', 'HG_AGENT_BASE_URL': 'https://fixture.invalid/v1',
           'HG_AGENT_API_KEY': 'private-fixture', 'HG_AGENT_BACKEND': 'openai'}
    calls, dispatches = [], []
    allowed = command == 'run'

    def probe(harness, effective_env, *, platform, network, timeout, request_timeout, pause_requested):
        calls.append(Path(harness))
        assert Path(harness) == (source if command == 'run' else baseline)
        assert (platform, network, timeout, request_timeout) == (ROOT, 'internet', 15, 20)
        assert effective_env['HG_AGENT_MODEL'] == 'fixture'
        assert effective_env['HG_AGENT_BASE_URL'] == 'https://fixture.invalid/v1'
        assert pause_requested is None or not pause_requested()
        return ({'ok': True, 'protocol': 'responses'} if allowed else
                {'ok': False, 'protocol': 'responses', 'code': 'model_unavailable', 'status': 404})

    monkeypatch.setattr(actor_preflight, 'probe_harness', probe)
    monkeypatch.setattr(engine, 'basic_check', lambda *args: [])
    monkeypatch.setattr(Store, 'launch', lambda _self, jid, **_options: dispatches.append(jid))
    args = ['--run-dir', str(run)]
    if command == 'run':
        assert domain_customization.main(['run', *args, '--config', str(cfg), '--detach'], env=env) == 0
        assert calls == [source] and dispatches
    else:
        assert domain_customization.main(['init', *args, '--config', str(cfg)], env=env) == 0
        assert not calls and not dispatches and not receipt.exists()
        manifest.write_text(original)  # Live admission must now use the stored snapshot.
        store = Store(run)
        state = store.read()
        state['stage'] = 'plan_data'
        store.save(state)
        if command == 'resume':
            assert domain_customization.main(['pause', *args], env=env) == 0
        advance = [command, *args, *(['--detach'] if command == 'resume' else [])]
        assert domain_customization.main(advance, env=env) == 1
        assert 'model_unavailable (HTTP 404)' in capsys.readouterr().err
        assert calls == [baseline] and not dispatches and not receipt.exists()
        assert store.pause_requested() == (command == 'resume')
        allowed = True
        assert domain_customization.main(advance, env=env) == 0
        assert calls == [baseline, baseline] and dispatches
        assert not store.pause_requested()
    assert set(json.loads(receipt.read_text())) == {'binding'}
    completed_probes = list(calls)
    assert domain_customization.main(['step', *args], env=env) == 0
    assert calls == completed_probes
