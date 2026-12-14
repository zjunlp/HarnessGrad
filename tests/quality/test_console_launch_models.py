"""Launch model choices reach the driver without leaking credentials into previews."""
from __future__ import annotations
import importlib.util
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]


def console():
    spec = importlib.util.spec_from_file_location('launch_models_server', ROOT / 'console/server.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def setup(tmp_path, monkeypatch):
    m = console()
    runs = tmp_path / 'runs'; runs.mkdir()
    budget = tmp_path / 'budget'; budget.mkdir()
    driver = tmp_path / 'driver.py'; driver.write_text('# synthetic')
    monkeypatch.setattr(m, 'RUNS', runs)
    monkeypatch.setattr(m, 'BUDGET_DIR', budget)
    monkeypatch.setattr(m, 'BUDGET_CAPACITY', '2')
    monkeypatch.setattr(m, 'DRIVER', driver)
    monkeypatch.setattr(m, 'SETTINGS', tmp_path / 'settings.json')
    monkeypatch.setattr(m, 'LLM_CONFIG', tmp_path / 'absent.json')
    monkeypatch.setattr(m, 'python_supported', lambda: True)
    monkeypatch.setattr(m, 'sandbox_supported', lambda: SimpleNamespace(ok=True, detail='fixture'))
    monkeypatch.setattr(m, "loop_runtime_preflight", lambda: (200, {}))
    monkeypatch.setattr(m, 'procfs_readable', lambda: True)
    monkeypatch.setattr(m, 'live_drivers_by_run', lambda: {})
    monkeypatch.setattr(m, 'adapters', lambda: [{'name': 'demo'}])
    monkeypatch.setattr(m, 'base_harnesses', lambda: ['loop'])
    monkeypatch.setattr(m, 'improvers', lambda: [{'name': 'dsh', 'kind': 'cli', 'model': 'suggested'},
                                                  {'name': 'local', 'kind': 'openai-compatible', 'model': ''}])
    return m


@pytest.fixture
def editors(setup, tmp_path, monkeypatch):
    from harnessgrad.improvers import resolver

    for key in ("HG_DSH_ROOT", "HG_IMPROVER_DSH_HOME", "HG_DSH_NODE", "HG_IMPROVER",
                "HG_REVIEWED_ENVIRONMENT_ONLY", "DEEPSEEK_API_KEY", "OPENAI_API_KEY",
                "HG_CODEX_HOME_SOURCE", "CODEX_HOME", "FIXTURE_EDITOR_KEY"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("PATH", str(tmp_path / "bin"))
    registry = tmp_path / "registry.json"
    registry.write_bytes(resolver.DEFAULT_CONFIG.read_bytes())
    monkeypatch.setenv("HG_IMPROVER_CONFIG", str(registry))
    monkeypatch.setattr(setup, "improvers", lambda: setup.catalogue.improvers(ROOT, registry_path=registry))
    monkeypatch.setattr(setup.subprocess, "Popen", lambda *a, **kw: pytest.fail("unexpected process"))
    monkeypatch.setattr(resolver.Candidate, "sha256", lambda *a: pytest.fail("unexpected binary hash"))
    return setup


def executable(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\nexit 99\n")
    path.chmod(0o700)


def test_dsh_preflight_checks_driver_environment_without_borrowing_solver_key(editors, tmp_path, monkeypatch):
    f = form(method="sica_ci", task_backend="openai", task_model="solver",
             task_base_url="https://example.invalid/v1", task_api_key="fixture-only")
    assert editors.guard_launch(f)[1]["error"] == "editor-dsh-unavailable"
    root = tmp_path / "dsh"
    home = tmp_path / "prepared"
    home.mkdir()
    monkeypatch.setenv("HG_DSH_ROOT", str(root))
    monkeypatch.setenv("HG_IMPROVER_DSH_HOME", str(home))
    executable(tmp_path / "bin/node")
    assert editors.guard_launch(f)[1]["error"] == "editor-dsh-unavailable"
    executable(root / "apps/cli/lib/bin.js")
    assert editors.guard_launch(f)[1]["error"] == "editor-key-missing"
    assert editors.editor_defaults("dsh") == {"ok": False, "error": "editor-key-missing"}
    (tmp_path / ".env").write_text("DEEPSEEK_API_KEY=synthetic-editor-only\n")
    preview = editors.launch_preview(dict(f, task_key_present=True))
    assert preview["preflight"]["ok"] and "synthetic-editor-only" not in repr(preview)
    assert editors.editor_defaults("dsh") == {"ok": True}
    monkeypatch.setenv("HG_REVIEWED_ENVIRONMENT_ONLY", "1")
    assert editors.api_launch(f)[1]["error"] == "editor-key-missing"
    monkeypatch.setenv("DEEPSEEK_API_KEY", "from-process")
    assert editors.guard_launch(f) == (200, {})
    monkeypatch.setenv("HG_DSH_NODE", str(tmp_path / "missing"))
    assert editors.guard_launch(f)[1]["error"] == "editor-dsh-unavailable"


def test_codex_preflight_rechecks_executable_and_provider_on_post(editors, tmp_path, monkeypatch):
    f = form(method="harnessx", improver="codex")
    cli = tmp_path / "bin/codex"
    assert editors.launch_preview(f)["preflight"]["error"] == "editor-cli-unavailable"
    assert editors.editor_defaults("codex") == {"ok": False, "error": "editor-cli-unavailable"}
    executable(cli)
    assert editors.guard_launch(f)[1]["error"] == "editor-codex-login"
    assert editors.editor_defaults("codex") == {"ok": False, "error": "editor-codex-login"}
    home = tmp_path / ".codex"
    home.mkdir()
    (home / "auth.json").write_text('{"OPENAI_API_KEY":"synthetic-login"}')
    assert editors.launch_preview(f)["preflight"]["ok"]
    (home / "config.toml").write_text(
        'model_provider="fixture"\n[model_providers.fixture]\nbase_url="http://127.0.0.1:1/v1"\n'
        'env_key="FIXTURE_EDITOR_KEY"\n')
    assert editors.api_launch(f)[1]["error"] == "editor-codex-login"
    monkeypatch.setenv("FIXTURE_EDITOR_KEY", "synthetic-key")
    result = editors.launch_preview(f)
    assert result["preflight"]["ok"] and "synthetic-key" not in repr(result)
    assert editors.editor_defaults("codex") == {"ok": True}
    cli.chmod(0o600)
    assert editors.api_launch(f)[1]["error"] == "editor-cli-unavailable"


def test_editor_control_exemptions_and_model_policy(editors, tmp_path):
    for method in ("noop", "raise_step_cap"):
        assert editors.guard_launch(form(method=method)) == (200, {})
        assert editors.guard_launch(form(method=method, improver="none")) == (200, {})
    assert editors.guard_launch(form(rounds=0, method="none")) == (200, {})
    f = form(method="sica_ci", improver_model="--model wrong")
    assert editors.guard_launch(f)[1]["error"] == "bad-meta-model"
    registry = tmp_path / "registry.json"
    registry.write_text(json.dumps({**json.loads(registry.read_text()),
                                    "_forbidden_models": {"blocked": "private-reason"}}))
    result = editors.launch_preview(dict(f, improver_model="blocked"))
    assert result["preflight"]["error"] == "editor-model-forbidden" and "private-reason" not in repr(result)


def form(**kwargs):
    value = {'dataset': 'demo', 'harness': 'loop', 'task_backend': 'mock', 'task_model': 'mock',
             'rounds': 1, 'jobs': 1, 'trials': 1, 'sampling': 'all', 'improver': 'dsh',
             'improver_model': ''}
    value.update(kwargs)
    return value


def test_live_task_model_propagates_explicit_backend_and_key(setup):
    f = form(task_backend='openai', task_model='my-model', task_base_url='http://127.0.0.1:8002/v1', task_api_key='synthetic-secret')
    assert setup.guard_launch(f) == (200, {})
    env = setup.launch_env(f)
    assert env['HG_AGENT_BACKEND'] == 'openai' and env['HG_AGENT_MODEL'] == 'my-model'
    assert env['HG_AGENT_BASE_URL'] == f['task_base_url'] and env['HG_AGENT_API_KEY'] == 'synthetic-secret'
    assert 'synthetic-secret' not in repr(setup.launch_preview(f))


def test_saved_mock_never_defaults_to_live_backend(setup, monkeypatch):
    from harnessgrad import config
    monkeypatch.setattr(config, 'current', lambda: SimpleNamespace(agent=SimpleNamespace(
        model=None, base_url='', api_key=None, backend='mock')))
    setup.save_settings({'task': {'model': 'mock'}})
    assert setup.launch_form()['defaults']['task_backend'] == 'mock'


def test_ambient_driver_key_is_not_advertised_as_saved(setup, monkeypatch):
    from harnessgrad import config
    monkeypatch.setattr(config, 'current', lambda: SimpleNamespace(agent=SimpleNamespace(
        model='model', base_url='https://example.invalid/v1', api_key='ambient-secret', backend='openai')))
    monkeypatch.delenv('HG_CONSOLE_TASK_API_KEY', raising=False)
    defaults = setup.launch_form()['defaults']
    assert defaults['task_api_key_set'] is False
    assert setup.launch_env(form(task_backend='openai', task_model='model'))['HG_AGENT_API_KEY'] == ''
    assert 'ambient-secret' not in repr(defaults)


def test_mock_never_inherits_live_endpoint_and_backend_mismatch_is_rejected(setup):
    setup.save_settings({'task': {'model': 'live', 'base_url': 'https://example.invalid/v1', 'api_key': 'secret'}})
    env = setup.launch_env(form())
    assert env['HG_AGENT_BACKEND'] == 'mock'
    assert env['HG_AGENT_BASE_URL'] == env['HG_AGENT_API_KEY'] == ''
    assert setup.guard_launch(form(task_model='live'))[1]['error'] == 'task-backend-mismatch'


def test_preview_key_hint_never_bypasses_real_post_guard(setup):
    f = form(task_backend='openai', task_model='local', task_base_url='http://127.0.0.1:8002/v1',
             task_key_present='true', _preview_key_pending=True)
    assert setup.launch_preview(f)['preflight']['ok'] is True
    assert setup.guard_launch(f)[1]['error'] == 'no-task-key'


def test_embedded_endpoint_credentials_rejected(setup):
    f = form(task_backend='openai', task_model='local', task_base_url='https://user:pass@example.invalid/v1', task_api_key='x')
    assert setup.guard_launch(f)[1]['error'] == 'bad-endpoint'


def test_cli_improver_refuses_a_raw_method_endpoint(setup):
    f = form(improver='dsh', improver_model='meta-model', meta_base_url='https://example.invalid/v1', meta_api_key='meta-secret')
    assert setup.guard_launch(f)[1]['error'] == 'editor-endpoint-removed'
    env = setup.launch_env(f)
    assert 'HG_METHOD_MODEL' not in env and 'HG_METHOD_API_KEY' not in env
    assert 'HG_IMPROVER_CONFIG' not in env


@pytest.mark.parametrize("editor", ["codex", "dsh"])
def test_explicit_connection_separates_keys_and_requires_real_post_credentials(editors, tmp_path, monkeypatch, editor):
    if editor == "codex":
        executable(tmp_path / "bin/codex")
    else:
        executable(tmp_path / "bin/node")
        executable(tmp_path / "dsh/apps/cli/lib/bin.js")
        (tmp_path / "prepared").mkdir()
        monkeypatch.setenv("HG_DSH_ROOT", str(tmp_path / "dsh"))
        monkeypatch.setenv("HG_IMPROVER_DSH_HOME", str(tmp_path / "prepared"))

    f = form(method="sica_ci", task_backend="openai", task_model="solver",
             task_base_url="https://solver.invalid/v1", task_api_key="solver-only",
             improver=editor, meta_source="api", improver_model="team/model",
             meta_base_url="https://editor.invalid/api", meta_api_key="editor-only")
    assert editors.guard_launch(f) == (200, {})
    env = editors.launch_env(f)
    assert (env["HG_AGENT_API_KEY"], env["HG_METHOD_API_KEY"]) == ("solver-only", "editor-only")
    assert env["HG_METHOD_BASE_URL"] == f["meta_base_url"]
    assert env["HG_METHOD_MODEL"] == "team/model"
    preview = editors.launch_preview(dict(f, meta_key_present=True, task_key_present=True))
    assert preview["preflight"]["ok"]
    assert "solver-only" not in repr(preview) and "editor-only" not in repr(preview)
    assert "--improver-connection" in preview["argv"]
    assert f["meta_base_url"] not in repr(preview["argv"])
    assert editors.api_launch(dict(f, meta_api_key="", meta_key_present=True))[1]["error"] == "editor-key-invalid"
    assert editors.guard_launch(dict(f, meta_base_url="http://key@host"))[1]["error"] == "editor-url-invalid"
    assert editors.guard_launch(dict(f, improver_model=""))[1]["error"] == "editor-model-missing"
    local = dict(f, meta_source="url", meta_api_key="", meta_base_url="http://localhost:8000")
    assert editors.guard_launch(local) == (200, {})
    assert editors.launch_env(local)["HG_METHOD_BASE_URL"] == "http://localhost:8000/v1"
    assert editors.launch_env(local)["HG_METHOD_API_KEY"] == "local-no-auth"
    assert not any(k.startswith("HG_METHOD_") for k in editors.launch_env(dict(f, rounds=0)))
    assert editors.launch_preview(dict(f, meta_source="vllm"))["preflight"]["error"] == "editor-service-not-ready"


def test_cli_suggestions_respect_provider_and_visibility(editors, tmp_path):
    home = tmp_path / ".codex"
    home.mkdir()
    (home / "config.toml").write_text('model="chosen"')
    (home / "models_cache.json").write_text(json.dumps({"models": [
        {"slug": "visible"}, {"slug": "chosen"}, {"slug": "private", "visibility": "hide"}]}))

    def names():
        return {row["name"]: row["models"] for row in editors.launch_form()["improvers"]}

    assert names()["codex"] == ["chosen", "visible"]
    assert names()["dsh"] == ["deepseek-flash"]
    (home / "config.toml").write_text('model="custom"\nmodel_provider="fixture"')
    assert names()["codex"] == ["custom"]
