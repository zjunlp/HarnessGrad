"""Driver-only throughput controls and compatibility of prior measurements."""
from __future__ import annotations

import json
from pathlib import Path
import sys
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import driver
from eval.run.actor_environment import harness_env
from harnessgrad import config
from harnessgrad.execution.method_runner import _method_env


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    monkeypatch.setenv('HG_REVIEWED_ENVIRONMENT_ONLY', '1')
    monkeypatch.setenv('HG_AGENT_BACKEND', 'mock')
    monkeypatch.delenv('HG_BATCH_RUNTIME_CHECKS', raising=False)
    monkeypatch.delenv('HG_TRIAL_PARALLELISM', raising=False)
    config.reset()
    yield
    config.reset()


def test_host_settings_are_recorded_but_do_not_escape_to_workers(tmp_path, monkeypatch):
    defaults = config.current().runtime
    assert defaults.batch_runtime_checks is False
    assert defaults.trial_parallelism == 1
    defaults.check_scheduling({})
    monkeypatch.setenv('HG_BATCH_RUNTIME_CHECKS', '1')
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '2')
    record = config.dump()['runtime']
    assert record['batch_runtime_checks'] is True
    assert record['trial_parallelism'] == 2
    config.current().runtime.check_scheduling(record)
    for env in (harness_env(credential_names=lambda: ()), _method_env(tmp_path, {'kind': 'cli'})):
        assert 'HG_BATCH_RUNTIME_CHECKS' not in env
        assert 'HG_TRIAL_PARALLELISM' not in env


@pytest.mark.parametrize('key,raw', [
    ('HG_BATCH_RUNTIME_CHECKS', 'true'), ('HG_BATCH_RUNTIME_CHECKS', '2'),
    ('HG_TRIAL_PARALLELISM', '２'), ('HG_TRIAL_PARALLELISM', '0'),
    ('HG_TRIAL_PARALLELISM', '65'), ('HG_TRIAL_PARALLELISM', ''),
])
def test_invalid_scheduler_setting(key, raw):
    with pytest.raises(ValueError, match=key):
        config.load({key: raw})


@pytest.mark.parametrize('key,value,field', [
    ('HG_BATCH_RUNTIME_CHECKS', '1', 'batch_runtime_checks'),
    ('HG_TRIAL_PARALLELISM', '2', 'trial_parallelism'),
])
def test_resume_refuses_changed_setting_before_writes(key, value, field, tmp_path, monkeypatch, capsys):
    run = tmp_path / 'runs' / 'authored'
    run.mkdir(parents=True)
    meta = run / 'run_meta.json'
    # Exercise a historical record without either variable.
    original = json.dumps({'config': {'runtime': {}}})
    meta.write_text(original)
    monkeypatch.setenv(key, value)
    monkeypatch.setattr(sys, 'argv', ['driver.py', '--harness', 'loop_plain', '--dataset', 'demo',
        '--sampling', 'all', '--rounds', '0', '--run-id', 'authored', '--resume', '--improver', 'none',
        '--runs-root', str(tmp_path / 'runs'), '--work-root', str(tmp_path / 'work')])
    assert driver.main() == 2
    assert f'runtime.{field} changed on resume' in capsys.readouterr().err
    assert meta.read_text() == original
    assert not (tmp_path / 'work').exists()
    with pytest.raises(ValueError, match=field):
        config.load({}).runtime.check_scheduling(config.dump()['runtime'])


def test_treatment_projection_preserves_historical_defaults(monkeypatch):
    args = SimpleNamespace(method_entrypoint='', budget_profile=None, _namespace_args={})
    def projected():
        return driver._treatment_runtime(args)['platform_configuration']['runtime']
    historical = projected()
    assert 'batch_runtime_checks' not in historical
    assert 'trial_parallelism' not in historical
    monkeypatch.setenv('HG_BATCH_RUNTIME_CHECKS', '0')
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '1')
    assert projected() == historical
    monkeypatch.setenv('HG_BATCH_RUNTIME_CHECKS', '1')
    monkeypatch.setenv('HG_TRIAL_PARALLELISM', '64')
    assert projected() == dict(historical, batch_runtime_checks=True, trial_parallelism=64)
