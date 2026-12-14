"""Offline preview contract: no datasets, Docker, model, or launcher are invoked."""
import importlib.util
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest

ROOT = Path(__file__).resolve().parents[2]


def console():
    spec = importlib.util.spec_from_file_location('scope_preview_console', ROOT / 'console/server.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_preview_describes_all_tasks_and_unknown_count_without_execution(monkeypatch):
    server = console()
    def forbidden(*args, **kwargs):
        raise AssertionError('preview must not execute or access a model')
    monkeypatch.setattr(server.subprocess, 'run', forbidden)
    monkeypatch.setattr(server.subprocess, 'Popen', forbidden)
    monkeypatch.setattr(server, 'guard_launch', lambda *a, **kw: (200, {}))
    monkeypatch.setattr(server, 'launch_argv', lambda *a: ['synthetic-command'])
    monkeypatch.setattr(server, 'launch_env', lambda *a: {'HG_AGENT_BACKEND': 'mock', 'HG_AGENT_MODEL': 'synthetic-solver'})
    monkeypatch.setattr(server, 'improvers', lambda: [{'name': 'synthetic-editor', 'kind': 'cli', 'model': 'registry-model'}])
    form = {'dataset': 'synthetic', 'harness': 'synthetic', 'sampling': 'all',
            'rounds': 0, 'trials': 1, 'jobs': 3, 'task_backend': 'mock',
            'task_model': 'synthetic-solver', 'method': 'synthetic-method',
            'improver': 'synthetic-editor', 'improver_model': 'synthetic-model'}
    result = server.launch_preview(form)
    scope = result['scope']
    assert scope['dataset'] == 'synthetic' and scope['side'] == 'train'
    assert scope['sampling'] == 'all' and scope['task_count'] is None
    assert (scope['rounds'], scope['trials_per_task'], scope['jobs']) == (0, 1, 3)
    assert scope['solver']['model'] == 'synthetic-solver'
    assert scope['editor']['improver'] == 'none'
    assert scope['editor']['model'] is None
    assert scope['editor']['active'] is False and scope['editor']['kind'] is None
    assert scope['environment'] is None and scope['judge'] is None
    assert result['preflight']['ok']


def test_launch_scope_uses_effective_solver_and_editor_registry_fallback(monkeypatch):
    server = console()
    monkeypatch.setattr(server, 'improvers', lambda: [
        {'name': 'fixture-cli', 'kind': 'cli', 'model': 'registry-default'}])
    form = {'dataset': 'fixture', 'harness': 'fixture', 'sampling': 'all', 'rounds': 0,
            'trials': 1, 'jobs': 1, 'task_model': '', 'task_backend': '',
            'improver': 'fixture-cli', 'improver_model': '', 'method': 'none'}
    effective = {'HG_AGENT_BACKEND': 'mock', 'HG_AGENT_MODEL': 'effective-solver'}
    scope = server.launch_scope_preview(form, effective)
    assert scope['solver'] == {'backend': 'mock', 'model': 'effective-solver'}
    assert scope['editor']['improver'] == 'none' and scope['editor']['model'] is None
    assert scope['editor']['kind'] is None and scope['editor']['active'] is False
    monkeypatch.setattr(server, 'budget_capacity', lambda: 1)
    argv = server.launch_argv(form, 'fixture-run')
    assert argv[argv.index('--side') + 1] == scope['side'] == 'train'
    assert argv[argv.index('--split') + 1] == scope['split'] == 'declared'
    assert argv[argv.index('--sampling') + 1] == scope['sampling'] == 'all'
    assert argv[argv.index('--rounds') + 1] == '0'
    assert argv[argv.index('--improver') + 1] == 'none'
    assert '--improver-model' not in argv


@pytest.mark.parametrize('invalid_mode', [False, True])
def test_launch_preview_http_preserves_installation_fields_and_drops_keys(invalid_mode):
    from console.web.routes import LaunchPreviewPostEndpoints, launch_preview_post

    fields = {'harness': 'pi', 'harness_mode': ['fixed'] if invalid_mode else 'fixed',
              'harness_version': '1.6.0', 'installation_sha256': 'a' * 64,
              'task_key_present': True}
    body = {**fields, 'task_api_key': 'private-fixture', 'meta_api_key': 'private-meta-fixture'}
    captured = []
    handler = SimpleNamespace(_json_body=lambda: body, _send=lambda payload: (200, payload),
                              _error=lambda error, code: (code, error))

    def preview(form):
        captured.append(form)
        return {'preflight': {'ok': True}}

    result = launch_preview_post(handler, 'api/launch/preview', urlsplit('/api/launch/preview'),
                                 LaunchPreviewPostEndpoints(launch_preview=preview))
    if invalid_mode:
        assert result == (400, 'bad-preview-fields')
        assert not captured
    else:
        assert result == (200, {'preflight': {'ok': True}})
        assert captured == [fields]


def test_demo_preview_counts_only_the_declared_training_fixture():
    from data.demo import SPLIT
    module = console()
    assert module.launch_scope_preview({'dataset': 'demo', 'sampling': 'all'}, {})['task_count'] == len(SPLIT['train'])
    assert module.launch_scope_preview({'dataset': 'demo', 'sampling': 'subset'}, {})['task_count'] is None
