"""Loopback integration for Console domain workflows, using only offline fixtures."""
from __future__ import annotations

from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import threading
import time
from zipfile import ZipFile

import pytest

from console import server
from harnessgrad.customization.workflow.acceptance import compare
from harnessgrad.customization.workflow.contracts import digest
from harnessgrad.customization.workflow.store import atomic


@pytest.fixture
def console(tmp_path, monkeypatch):
    runs = tmp_path / "domain-runs"
    monkeypatch.setattr(server, "DOMAIN_RUNS", runs)
    monkeypatch.setattr(server, "SETTINGS", tmp_path / "console" / "settings.json")
    monkeypatch.setattr(server, "LLM_CONFIG", tmp_path / "console" / "llm.json")
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_RUNS", str(runs))
    isolated_env = tmp_path / "domain-test.env"
    isolated_env.touch()
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(isolated_env))
    monkeypatch.setenv("HG_CONSOLE_HARNESS_INSTALL_ROOT", str(tmp_path / "prepared-harnesses"))
    monkeypatch.setenv("HG_PLUGIN_LIBRARY", str(tmp_path / "plugins"))
    monkeypatch.setenv("HG_PLUGIN_CATALOG_OFFLINE", "1")
    monkeypatch.delenv("HG_CONSOLE_TASK_BASE_URL", raising=False)
    monkeypatch.delenv("HG_CONSOLE_TASK_API_KEY", raising=False)
    monkeypatch.setenv("PYTHONDONTWRITEBYTECODE", "1")
    for name in tuple(server.os.environ):
        if name.startswith(("HG_AGENT_", "HG_CUSTOMIZATION_", "HG_METHOD_", "HG_JUDGE_")):
            monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("HG_AGENT_BACKEND", "mock")
    monkeypatch.setenv("HG_CUSTOMIZATION_API_KEY", "private-model-key-fixture")
    binary = tmp_path / "pi"
    binary.write_text('#!/bin/sh\nif [ "$1" = "--version" ]; then printf "1.8.0\\n"; else exit 1; fi\n')
    binary.chmod(0o700)
    monkeypatch.setenv("HG_CUSTOMIZATION_PI_BIN", str(binary))
    httpd = server.ConsoleServer(("127.0.0.1", 0), server.Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield httpd.server_port, runs
    finally:
        httpd.shutdown()
        httpd.server_close()
        thread.join(timeout=5)


def request(port, method, path, value=None, *, raw=None, headers=None):
    headers = dict(headers or {})
    if value is not None or raw is not None:
        headers.setdefault("Content-Type", "application/json")
    body = json.dumps(value).encode() if value is not None else raw
    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read())
    finally:
        connection.close()


@pytest.fixture
def configuration(tmp_path):
    source = tmp_path / "my-harness"
    source.mkdir()
    (source / "harness.json").write_text(
        json.dumps({"name": "console-demo", "version": "1", "entrypoint": "agent.py",
                    "env_kinds": ["files"]}), encoding="utf-8",
    )
    (source / "agent.py").write_text(
        'raise RuntimeError("init must never run the harness")\n', encoding="utf-8",
    )
    return {
        "config": {
            "schema": "harnessgrad.domain.v1",
            "goal": "Adapt the demo to the supplied task.",
            "harness": source.name,
            "sources": [{"id": "manual", "text": "private-source-text-fixture"}],
            "protocol": {
                "description": "Answer from the stated rules.",
                "external_knowledge": False,
                "network": "none",
                "aggregation": "mean_task_score",
                "turn_aggregation": "mean",
            },
            "data": {"questions": 12, "validation_fraction": 0.5},
            "execution": {"request_timeout_s": 5, "actor_timeout_s": 5,
                          "verify_timeout_s": 5, "trials": 1},
            "acceptance": {"alpha": 0.05, "min_gain": 0},
        },
        "mode": "init",
        "base_dir": str(tmp_path),
    }


def wait_for_idle(port, run_id):
    path = f"/api/domain/{run_id}"
    deadline = time.monotonic() + 20
    while True:
        status, detail = request(port, "GET", path)
        assert status == 200, detail
        if not detail["active"]:
            return detail
        assert time.monotonic() < deadline, detail
        time.sleep(0.05)


def initialize(port, configuration):
    status, detail = request(port, "POST", "/api/domain", configuration)
    assert status == 202, detail
    assert "private-" not in json.dumps(detail)
    return wait_for_idle(port, detail["id"])


def assert_preview(port, configuration, web_search=False):
    status, body = request(port, "POST", "/api/domain/preview", configuration)
    assert status == 200 and body["ok"] is True and body["web_search"] is web_search, body
    assert isinstance(body["plugin_availability"]["available"], int)


def test_domain_preview_rejects_one_generated_task_in_either_planning_mode(console, configuration):
    port, runs = console
    for data in ({"questions": 1}, {"questions": 1, "validation_fraction": 0.5}):
        configuration["config"]["data"] = data
        status, problem = request(port, "POST", "/api/domain/preview", configuration)
        assert (status, problem["error"], problem["field"]) == (
            400, "domain-initial-questions-too-low", "config.data.questions",
        )
    assert not runs.exists()


@pytest.mark.parametrize("imports", [[], [{"path": "train.json", "purpose": "train"}]])
def test_domain_preview_rejects_removed_import_field(console, configuration, imports):
    port, runs = console
    configuration["config"]["data"] = {"questions": 12, "imports": imports}
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (
        400, "bad-domain-config", "config",
    )
    assert not runs.exists()


def test_domain_virtual_brief_keeps_single_copy_and_does_not_count_as_reference(console, configuration):
    port, runs = console
    config = configuration["config"]
    config["goal"] = "x" * (350 * 1024)
    config["task_brief_source"] = True
    config["protocol"].pop("description")
    status, result = request(port, "POST", "/api/domain/preview", configuration)
    assert status == 200 and result["ok"] is True

    initialized = initialize(port, configuration)
    assert initialized["summary"]["source_count"] == 1
    assert initialized["references"] == [{"id": "manual", "status": "pending"}]
    state_path = runs / initialized["id"] / "state.json"
    state = json.loads(state_path.read_bytes())
    assert state["config"]["goal"] == config["goal"]
    assert state["sources"][0]["id"] == "task-brief"
    assert state["sources"][0]["text_from"] == "goal"
    assert state_path.read_text().count(config["goal"]) == 1


def test_domain_preview_accepts_binary_material_larger_than_text_excerpt(console, configuration, tmp_path):
    port, _ = console
    source = tmp_path / "fixture.nc"
    source.write_bytes(b"\x00" * (2 * 1024 * 1024 + 1))
    configuration["config"]["sources"].append({"id": "input-file", "path": source.name})
    assert_preview(port, configuration)


@pytest.fixture
def worktree_env(tmp_path, monkeypatch):
    platform = tmp_path / "worktree"
    platform.mkdir()
    monkeypatch.setenv("PYTHONPATH", str(server.PLATFORM_ROOT), prepend=os.pathsep)
    monkeypatch.setattr(server, "PLATFORM_ROOT", platform)
    monkeypatch.delenv("HG_CONSOLE_DOMAIN_ENV_FILE")
    return platform / ".env"


@pytest.mark.parametrize("explicit", [False, True], ids=["worktree-env", "explicit-env"])
def test_console_domain_loads_selected_env_for_detached_initialization(
        console, configuration, worktree_env, tmp_path, monkeypatch, explicit):
    port, runs = console
    worktree_downloads = tmp_path / "worktree-downloads"
    worktree_env.write_text(
        f"HG_CUSTOMIZATION_DOWNLOAD_DIR={worktree_downloads}\n"
        "HG_CUSTOMIZATION_MODEL=worktree-fixture\n"
        "HG_CUSTOMIZATION_THINKING=disabled\n"
        "HG_CUSTOMIZATION_WEB_PROXY=http://worktree-proxy.example:8080\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "ambient-fixture")
    downloads = worktree_downloads
    if explicit:
        downloads = tmp_path / "explicit-downloads"
        env_file = tmp_path / "explicit.env"
        env_file.write_text(
            f"HG_CUSTOMIZATION_DOWNLOAD_DIR={downloads}\n"
            "HG_CUSTOMIZATION_MODEL=explicit-fixture\n"
            "HG_CUSTOMIZATION_WEB_PROXY=http://explicit-proxy.example:8080\n",
            encoding="utf-8",
        )
        monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))

    status, settings = request(port, "GET", "/api/settings")
    assert status == 200
    proxy = "http://explicit-proxy.example:8080" if explicit else "http://worktree-proxy.example:8080"
    assert settings["customization_web_proxy"] == {"url": proxy}
    assert server._domain_workflow().model_environment()["HG_CUSTOMIZATION_WEB_PROXY"] == proxy
    assert_preview(port, configuration)
    detail = initialize(port, configuration)
    assert detail["command"]["status"] == "completed", detail
    run = runs / detail["id"]
    state = json.loads((run / "state.json").read_bytes())
    model = state["models"]["CUSTOMIZATION"]
    assert model["MODEL"] == ("explicit-fixture" if explicit else "worktree-fixture")
    assert model["parameters"].get("THINKING") == (None if explicit else "disabled")
    assert "DOWNLOAD_DIR" not in model["parameters"]
    assert proxy not in json.dumps(state)
    assert (run / "research-sources").resolve(strict=True) == downloads / state["run_id"]
    if explicit:
        assert not worktree_downloads.exists()


def test_invalid_explicit_domain_env_errors_even_when_worktree_env_exists(
        console, configuration, worktree_env, tmp_path, monkeypatch):
    port, runs = console
    worktree_env.write_text("HG_CUSTOMIZATION_MODEL=worktree-fixture\n", encoding="utf-8")
    assert_preview(port, configuration)

    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(tmp_path / "missing.env"))
    for endpoint in ("/api/domain/preview", "/api/domain"):
        status, problem = request(port, "POST", endpoint, configuration)
        assert (status, problem["error"]) == (503, "domain-environment-unavailable")
    assert not runs.exists()


def test_console_customization_proxy_inherits_until_a_value_is_saved(console, configuration, monkeypatch):
    port, runs = console
    env_var = "HG_CUSTOMIZATION_WEB_PROXY"
    setting = "customization_web_proxy"
    process_proxy = "http://process-proxy.example:8080"
    server_proxy = "http://server-proxy.example:8080"
    updated_proxy = "http://updated-proxy.example:8080"
    custom_proxy = "http://console-proxy.example:3128"
    monkeypatch.setenv(env_var, process_proxy)
    monkeypatch.setenv("HG_WEB_PROXY", "http://legacy-proxy.example:8080")
    dotenv = Path(os.environ["HG_CONSOLE_DOMAIN_ENV_FILE"])

    def view(url):
        status, data = request(port, "GET", "/api/settings")
        assert status == 200
        assert data[setting] == {"url": url}
        assert server._domain_workflow().model_environment().get(env_var, "") == url

    def save(url, expected):
        status, data = request(port, "POST", "/api/settings", {setting: {"url": url}})
        assert status == 200, data
        assert data[setting] == {"url": expected}

    def save_unrelated(returned_proxy):
        status, data = request(port, "POST", "/api/settings", {"task": {"model": "offline-fixture"}})
        assert status == 200, data
        assert data[setting] == {"url": returned_proxy}

    view(process_proxy)
    dotenv.write_text(f"{env_var}={server_proxy}\n", encoding="utf-8")
    view(server_proxy)
    save_unrelated(server_proxy)
    assert setting not in json.loads(server.SETTINGS.read_text())
    dotenv.write_text(f"{env_var}={updated_proxy}\n", encoding="utf-8")
    view(updated_proxy)

    save(f"  {custom_proxy}  ", custom_proxy)
    view(custom_proxy)
    save_unrelated(custom_proxy)
    assert json.loads(server.SETTINGS.read_text())[setting] == {"url": custom_proxy}
    detail = initialize(port, configuration)
    state = (runs / detail["id"] / "state.json").read_text()
    assert "WEB_PROXY" not in json.loads(state)["models"]["CUSTOMIZATION"]["parameters"]
    assert custom_proxy not in state

    for invalid in ("https://proxy.example:8080", "http://user:password@proxy.example:8080",
                    "http://proxy.example:8080/fetch", "http://proxy.example:65536", 3128):
        status, _ = request(port, "POST", "/api/settings", {setting: {"url": invalid}})
        assert status == 400
    view(custom_proxy)

    stored = json.loads(server.SETTINGS.read_text())
    stored[setting] = {"mode": "custom", "url": custom_proxy}
    server.SETTINGS.write_text(json.dumps(stored))
    view(custom_proxy)

    save("", "")
    dotenv.write_text(f"{env_var}={server_proxy}\n", encoding="utf-8")
    view("")
    save_unrelated("")
    assert json.loads(server.SETTINGS.read_text())[setting] == {"url": ""}


def test_console_customization_proxy_ignores_invalid_server_url(console, monkeypatch):
    port, _ = console
    env_var = "HG_CUSTOMIZATION_WEB_PROXY"
    monkeypatch.setenv(env_var, "http://process-proxy.example:8080")
    dotenv = Path(os.environ["HG_CONSOLE_DOMAIN_ENV_FILE"])
    dotenv.write_text(f"{env_var}=http://user:private-proxy-test-password@proxy.example:8080\n", encoding="utf-8")

    status, settings = request(port, "GET", "/api/settings")
    assert status == 200
    assert settings["customization_web_proxy"] == {"url": ""}
    assert "private-proxy-test-password" not in json.dumps(settings)
    assert not server._domain_workflow().model_environment().get(env_var)


def test_console_search_settings_configure_the_same_workflow_environment(console, configuration):
    port, runs = console
    setting = 'customization_web_search'
    search_env = 'HG_CUSTOMIZATION_SEARCH_'
    env_file = Path(os.environ['HG_CONSOLE_DOMAIN_ENV_FILE'])
    env_file.write_text(
        f'{search_env}URL=https://search.invalid/search?tenant=private-search-tenant\n'
        f'{search_env}API_KEY=private-server-search-key\n',
        encoding='utf-8',
    )

    def view(profile=None):
        status, result = (request(port, 'GET', '/api/settings') if profile is None
                          else request(port, 'POST', '/api/settings', {setting: profile}))
        assert status == 200, result
        assert 'private-' not in json.dumps(result)
        return result[setting]

    inherited = view()
    assert (inherited['provider'], inherited['source'], inherited['url'], inherited['api_key_set']) == (
        'searxng', 'server', 'https://search.invalid/search', True,
    )
    assert inherited['configured']
    assert_preview(port, configuration, True)
    providers = {item['id']: item for item in inherited['providers']}
    assert {'searxng', 'tavily', 'brave', 'brave-context', 'zhipu', 'deepseek', 'aliyun', 'tencent', 'kimi',
            'minimax', 'stepfun', 'doubao-custom', 'doubao-global', 'baidu'} <= providers.keys()
    assert [item['label'] for item in providers['zhipu']['engines']] == [
        'Search-Std', 'Search-Pro', 'Search-Pro-Sogou', 'Search-Pro-Quark',
    ]

    pending = view({'provider': 'brave'})
    assert pending['provider'] == 'brave' and not pending['api_key_set'] and not pending['configured']
    assert_preview(port, configuration, False)
    assert search_env + 'API_KEY' not in server._domain_workflow().model_environment()

    provider_key = 'private-console-search-key'
    configured = view({'provider': 'zhipu', 'engine': 'search_pro_sogou', 'api_key': provider_key})
    assert (configured['provider'], configured['source'], configured['engine'], configured['api_key_set']) == (
        'zhipu', 'console', 'search_pro_sogou', True,
    )
    assert configured['configured']
    assert_preview(port, configuration, True)
    assert view({'provider': 'zhipu', 'engine': 'search_pro_quark'})['engine'] == 'search_pro_quark'
    env = server._domain_workflow().model_environment()
    assert env[search_env + 'PROVIDER'] == 'zhipu'
    assert env[search_env + 'ENGINE'] == 'search_pro_quark'
    assert env[search_env + 'API_KEY'] == provider_key
    assert search_env + 'URL' not in env
    assert server.SETTINGS.stat().st_mode & 0o777 == 0o600
    assert json.loads(server.SETTINGS.read_text())[setting]['api_key'] == provider_key

    status, error = request(port, 'POST', '/api/settings', {setting: {'provider': 'zhipu', 'engine': 'unspecified'}})
    assert (status, error['error']) == (400, 'bad-customization-settings')
    assert view()['engine'] == 'search_pro_quark'

    detail = initialize(port, configuration)
    assert detail['web_search'] is True
    state = (runs / detail['id'] / 'state.json').read_text()
    assert provider_key not in state

    assert view({'provider': 'brave', 'api_key': 'private-brave-web-key'})['configured']
    pending = view({'provider': 'brave-context'})
    assert pending['provider'] == 'brave-context' and not pending['configured']
    assert search_env + 'API_KEY' not in server._domain_workflow().model_environment()
    assert view({'provider': 'brave-context', 'api_key': 'private-context-key'})['configured']
    env = server._domain_workflow().model_environment()
    assert env[search_env + 'PROVIDER'] == 'brave-context'
    assert env[search_env + 'API_KEY'] == 'private-context-key'

    assert view({'provider': 'disabled'})['provider'] == 'disabled'
    assert_preview(port, configuration, False)
    assert view({'provider': 'server'}) == inherited
    assert setting not in json.loads(server.SETTINGS.read_text())


def test_console_native_search_settings_drive_the_workflow_without_exposing_the_model_key(console):
    port, _ = console
    key = 'private-native-model-key-fixture'
    profile = {'mode': 'custom', 'base_url': 'https://api.openai.com/v1', 'model': 'gpt-6-luna',
               'api_key': key, 'wire_api': 'openai-responses'}
    status, reply = request(port, 'POST', '/api/settings', {
        'customization': profile, 'customization_web_search': {'provider': 'native'},
    })
    assert status == 200 and key not in json.dumps(reply)
    status, settings = request(port, 'GET', '/api/settings')
    assert status == 200 and key not in json.dumps(settings)
    assert settings['customization']['wire_api'] == 'openai-responses'
    assert settings['customization_web_search']['configured'] is True
    assert settings['native_search']['state'] == 'ready'
    assert settings['native_search']['provider'] == 'openai'
    env = server._domain_workflow().model_environment(saved_models=server.load_settings())
    assert env['HG_CUSTOMIZATION_PI_WIRE_API'] == 'openai-responses'
    assert env['HG_CUSTOMIZATION_SEARCH_PROVIDER'] == 'native'

    status, reply = request(port, 'POST', '/api/settings', {
        'customization': {**profile, 'base_url': 'https://relay.example/v1'},
    })
    assert status == 200 and key not in json.dumps(reply)
    assert reply['native_search']['state'] == 'unadapted'
    assert reply['customization_web_search']['configured'] is False


def test_console_search_regions_and_editions_keep_credentials_scoped(console):
    port, _ = console
    setting = 'customization_web_search'
    env_key = 'HG_CUSTOMIZATION_SEARCH_API_KEY'

    def save(provider, **fields):
        status, result = request(port, 'POST', '/api/settings', {setting: {'provider': provider, **fields}})
        assert status == 200, result
        assert 'private-' not in json.dumps(result)
        return result[setting]

    assert save('minimax', api_key='private-minimax-cn-key')['engine'] == 'cn'
    assert save('minimax', engine='cn')['api_key_set']
    assert not save('minimax', engine='global')['api_key_set']
    assert env_key not in server._domain_workflow().model_environment()
    assert save('minimax', api_key='private-minimax-global-key')['engine'] == 'global'
    assert save('doubao-custom', api_key='private-custom-key')['configured']
    assert not save('doubao-global')['configured']
    assert env_key not in server._domain_workflow().model_environment()
    assert save('doubao-global', api_key='private-global-key')['configured']
    assert save('baidu', api_key='private-baidu-key')['engine'] == 'standard'
    assert save('baidu', engine='pro')['api_key_set']
    env = server._domain_workflow().model_environment()
    assert env[env_key] == 'private-baidu-key'
    assert env['HG_CUSTOMIZATION_SEARCH_ENGINE'] == 'pro'
    assert save('stepfun', api_key='private-stepfun-key')['configured']


def test_domain_worker_uses_one_checked_environment_snapshot(console, configuration, monkeypatch):
    from console.customization import workflow

    port, runs = console
    dotenv = Path(os.environ["HG_CONSOLE_DOMAIN_ENV_FILE"])
    dotenv.write_text(
        "HG_CUSTOMIZATION_MODEL=gpt-offline-fixture\n"
        "HG_CUSTOMIZATION_BASE_URL=https://api.openai.com/v1\n"
        "HG_CUSTOMIZATION_API_KEY=private-snapshot-key\n"
        "HG_CUSTOMIZATION_SEARCH_URL=https://search.invalid/search\n"
        "PYTHONHOME=/must-not-be-used-to-start-worker\n",
        encoding="utf-8",
    )
    real_popen = workflow.subprocess.Popen

    def change_dotenv_before_start(argv, **kwargs):
        if argv[1:3] == ["-m", "console.customization.workflow"]:
            dotenv.write_text("HG_CUSTOMIZATION_MODEL=later-fixture\n", encoding="utf-8")
        return real_popen(argv, **kwargs)

    monkeypatch.setattr(workflow.subprocess, "Popen", change_dotenv_before_start)
    assert_preview(port, configuration, True)
    detail = initialize(port, configuration)
    assert detail["command"]["status"] == "completed"
    assert detail["web_search"] is True
    run = runs / detail["id"]
    state = json.loads((run / "state.json").read_bytes())
    assert state["models"]["CUSTOMIZATION"]["MODEL"] == "gpt-offline-fixture"
    assert "SEARCH_URL" not in state["models"]["CUSTOMIZATION"]["parameters"]
    assert "PI_BIN" not in state["models"]["CUSTOMIZATION"]["parameters"]
    for receipt in (run / "state.json", run / "jobs" / ".console" / "command.json",
                    run / "jobs" / ".console" / "request.json"):
        assert "private-snapshot-key" not in receipt.read_text()


def test_domain_base_harness_catalogue_lists_shipped_names(console):
    port, runs = console
    root = server.PLATFORM_ROOT / "base_harness"
    declared = json.loads((root / "launchable.json").read_bytes())["harnesses"]
    assert {"codex", "loop"} <= set(declared)
    assert "oracle" not in declared
    status, catalogue = request(port, "GET", "/api/domain/base-harnesses")
    assert status == 200 and catalogue["harnesses"] == declared
    assert not runs.exists()


def test_domain_base_harness_catalogue_excludes_other_sources(console, configuration, tmp_path, monkeypatch):
    port, runs = console
    platform = tmp_path / "platform"
    monkeypatch.setattr(server, "PLATFORM_ROOT", platform)
    root = platform / "base_harness"

    def write_manifest(path, role):
        path.mkdir(parents=True)
        manifest = path / "harness.json"
        manifest.write_text(json.dumps({"role": role}), encoding="utf-8")
        return manifest

    outside = tmp_path / "outside"
    outside_manifest = write_manifest(outside, "harness")
    write_manifest(root / "codex", "harness")
    write_manifest(root / "unlisted", "harness")
    write_manifest(root / "oracle", "control")
    write_manifest(root / "control", "control")
    (root / "outside").symlink_to(outside, target_is_directory=True)
    (root / "manifest-link").mkdir()
    (root / "manifest-link" / "harness.json").symlink_to(outside_manifest)
    (root / "launchable.json").write_text(json.dumps({
        "harnesses": ["codex", "codex", "oracle", "control", "missing", "outside",
                      "manifest-link", "../../outside", None],
    }), encoding="utf-8")

    status, catalogue = request(port, "GET", "/api/domain/base-harnesses")
    assert status == 200 and catalogue["harnesses"] == ["codex"]
    for name in ("unlisted", "oracle", "control", "missing", "outside", "manifest-link", "../../outside", None):
        configuration["base_harness"] = name
        for endpoint in ("/api/domain/preview", "/api/domain"):
            status, problem = request(port, "POST", endpoint, configuration)
            assert (status, problem["error"], problem["field"]) == (
                400, "domain-input-unavailable", "config.harness")
    assert not runs.exists()


def test_domain_base_harness_uses_platform_source_independently_of_base_directory(console, configuration, tmp_path):
    port, runs = console
    source = (server.PLATFORM_ROOT / "base_harness" / "loop").resolve()
    guide = tmp_path / "reference.txt"
    guide.write_text("Synthetic development material.", encoding="utf-8")
    different_source = tmp_path / "base_harness" / "loop"
    different_source.mkdir(parents=True)
    (different_source / "agent.py").write_text("# Different source\n", encoding="utf-8")
    config = configuration["config"]
    config["sources"].append({"id": "guide", "path": guide.name})
    config["harness"] = "base_harness/loop"
    configuration["base_harness"] = "loop"

    assert_preview(port, configuration)
    status, preview = request(port, "POST", "/api/domain/preview", configuration)
    assert status == 200, preview
    status, availability = request(port, "GET", "/api/domain/plugin-availability?base=loop&external=0&network=0")
    assert status == 200
    assert availability == {**preview["plugin_availability"], "refreshing": False}
    assert availability["available"] == availability["official_available"] == 0
    assert availability["reasons"]["harness"] > 0
    assert request(port, "GET", "/api/domain/plugin-availability?base=loop&external=0&network=1")[0] == 400
    assert not runs.exists()
    initialized = initialize(port, configuration)
    assert initialized["command"]["status"] == "completed", initialized
    assert str(source) not in json.dumps(initialized)
    state = json.loads((runs / initialized["id"] / "state.json").read_bytes())
    assert state["config"]["harness"] == str(source)
    assert state["config"]["sources"][1]["path"] == str(guide)
    baseline = Path(state["current"]["path"])
    assert (baseline / "agent.py").read_bytes() == (source / "agent.py").read_bytes()


def test_external_domain_base_harness_uses_prepared_source_for_preview_and_init(console, configuration, tmp_path, monkeypatch):
    from tools.harness_setup import installation_store

    port, runs = console
    installed = tmp_path / "private-installed-source"
    installed.mkdir()
    (installed / "harness.json").write_text(json.dumps({
        "name": "codex", "version": "1.0.0", "entrypoint": "agent.py", "env_kinds": ["files"],
        "external_adapter": "codex", "_codex_runtime": {"version": "codex-cli 1.0.0"},
    }), encoding="utf-8")
    (installed / "agent.py").write_text('raise RuntimeError("initialization must not run an actor")\n', encoding="utf-8")
    local_env = tmp_path / "domain.env"
    local_env.write_text("HG_AGENT_MODEL=fixture-from-domain-dotenv\n", encoding="utf-8")
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(local_env))
    monkeypatch.setenv("HG_AGENT_MODEL", "different-ambient-fixture")
    store = tmp_path / "private-installations-store"
    monkeypatch.setenv("HG_CONSOLE_HARNESS_INSTALL_ROOT", str(store))
    selections = []

    def select(root, name, mode, version, *, env, **options):
        assert (root, name, mode, version) == (store, "codex", "fixed", "")
        assert env["HG_AGENT_MODEL"] == "fixture-from-domain-dotenv"
        selections.append(name)
        return {"argv": ["--harness-path", str(installed)]}

    monkeypatch.setattr(installation_store, "select", select)
    configuration["base_harness"] = "codex"
    assert_preview(port, configuration)
    assert not runs.exists()
    detail = initialize(port, configuration)
    assert detail["command"]["status"] == "completed", detail
    state = json.loads((runs / detail["id"] / "state.json").read_bytes())
    assert state["config"]["harness"] == str(installed)
    assert (Path(state["current"]["path"]) / "agent.py").read_bytes() == (installed / "agent.py").read_bytes()
    assert selections == ["codex", "codex"]


@pytest.fixture
def prepared_codex_versions(console, tmp_path, monkeypatch):
    from tools.harness_setup import installation_store

    root = tmp_path / "prepared-harnesses"
    monkeypatch.setattr(installation_store.external_runtime, "identities", lambda *args, **kwargs: {})
    versions = {}
    for version, adapter_version, verified in (
        ("0.172.0", "0.6.0", True),
        ("0.175.0", "0.7.0", True),
        ("0.199.0", "0.7.1", False),
    ):
        harness = root / "codex" / version / "install-fixture" / "harness"
        harness.mkdir(parents=True)
        (harness / "harness.json").write_text(json.dumps({
            "name": "codex", "version": adapter_version, "entrypoint": "agent.py", "env_kinds": ["files"],
            "external_adapter": "codex", "_codex_runtime": {"version": f"codex-cli {version}", "verified": verified},
        }), encoding="utf-8")
        (harness / "agent.py").write_text(
            f'raise RuntimeError("the synthetic Codex {version} must not run")\n', encoding="utf-8",
        )
        if version == "0.172.0":
            lock = harness.parent / "package" / "package-lock.json"
            lock.parent.mkdir()
            lock.write_text("{}", encoding="utf-8")
            atomic(harness.parents[1] / "installation.json", {
                "instance": harness.parent.name, "version": version,
                "manifest_sha256": installation_store.digest(harness / "harness.json"),
                "lock_sha256": installation_store.digest(lock),
            })
        else:
            installation_store.publish(root, "codex", version, "fixed", harness)
        versions[version] = harness
    return versions


def test_domain_codex_catalogue_displays_only_public_installation_fields(console, prepared_codex_versions):
    port, runs = console
    status, catalogue = request(port, "GET", "/api/domain/base-harnesses")
    assert status == 200 and "codex" in catalogue["harnesses"]
    assert catalogue["installations"]["codex"] == {
        "default_mode": "fixed",
        "modes": {"fixed": [
            {"version": "0.199.0", "adapter_version": "0.7.1", "verified": False},
            {"version": "0.175.0", "adapter_version": "0.7.0", "verified": True},
            {"version": "0.172.0", "adapter_version": "0.6.0", "verified": True},
        ]},
    }
    assert all(str(harness.parent) not in json.dumps(catalogue) for harness in prepared_codex_versions.values())
    assert not runs.exists()


def test_compact_poll_keeps_codex_identity_during_preflight(console, monkeypatch):
    from console.customization import workflow

    port, runs = console
    run = runs / ("1" * 32)
    control = workflow._control_path(run)
    started = {
        "runner": "pi", "title": "Codex preflight", "action": "run", "status": "running",
        "actor_preflight": {"status": "pending"},
        "installation": {"version": "0.175.0", "adapter_version": "0.7.0", "private": "fixture"},
        "summary": {"source_count": 0, "questions": 12, "trials": 1},
    }
    atomic(control / "command.json", started)
    monkeypatch.setattr(workflow, "_controller_active", lambda _: True)
    path = f"/api/domain/{run.name}"

    expected = {
        "stage": "preflight", "base_harness_name": "codex",
        "base_harness_cli_version": "0.175.0", "base_harness_adapter_version": "0.7.0",
        "summary": started["summary"],
    }
    for suffix in ("", "/summary", "/summary"):
        status, result = request(port, "GET", path + suffix)
        assert status == 200
        assert {key: result[key] for key in expected} == expected
        assert "private" not in json.dumps(result)
    assert not (run / "state.json").exists()


def test_compact_poll_uses_cached_state_summary_without_console_receipt_summary(console, monkeypatch):
    from console.customization import workflow
    from harnessgrad.customization.workflow import public_summary
    from harnessgrad.customization.workflow.store import Store

    port, runs = console
    run = runs / ("2" * 32)
    receipt = {"runner": "pi", "title": "Codex run", "action": "run", "status": "running",
               "installation": {"version": "0.172.0", "adapter_version": "0.6.0"}}
    atomic(workflow._control_path(run) / "command.json", receipt)
    state = {
        "runner": "pi", "stage": "plan", "base_harness": {"name": "codex", "version": "0.7.0"},
        "base_harness_cli_version": "0.175.0",
        "config": {
            "sources": [{"id": "declared", "text": "fixture source"}],
            "data": {"questions": 12}, "execution": {"trials": 2},
        },
        "added_references": [{"id": "added", "text": "another fixture source"}],
    }
    Store(run).save(state)
    monkeypatch.setattr(workflow, "_controller_active", lambda _: True)
    path = f"/api/domain/{run.name}"

    # Existing caches lack the configuration projection and are rebuilt once.
    cache = run / public_summary.SUMMARY_FILE
    saved = json.loads(cache.read_bytes())
    saved["summary"].pop("configuration_summary")
    atomic(cache, saved)
    assert request(port, "GET", path + "/summary")[0] == 200
    assert "configuration_summary" in json.loads(cache.read_bytes())["summary"]

    status, detail = request(port, "GET", path)
    assert status == 200

    def unexpected_state_read(_):
        pytest.fail("a current cached projection should not read state.json")

    monkeypatch.setattr(workflow, "_record_state", unexpected_state_read)
    status, summary = request(port, "GET", path + "/summary")
    assert status == 200
    expected = {
        "base_harness_name": "codex", "base_harness_cli_version": "0.175.0", "base_harness_adapter_version": "0.7.0",
        "summary": {"source_count": 2, "questions": 12, "trials": 2},
    }
    for result in (detail, summary):
        assert {key: result[key] for key in expected} == expected
        assert "fixture source" not in json.dumps(result)


def test_explicit_codex_version_binds_preview_availability_actor_and_initialized_run(
        configuration, prepared_codex_versions, live_codex_preflight, monkeypatch):
    from harnessgrad.customization.workflow import plugin_delivery

    port, runs, _, probe, actor_calls = live_codex_preflight
    selected_version = "0.172.0"
    harness = prepared_codex_versions[selected_version]
    configuration.update(base_harness="codex", harness_version=selected_version, mode="run")
    checked = []
    plugin_availability = plugin_delivery.plugin_availability

    def availability(source, *args, **kwargs):
        checked.append(Path(source))
        return plugin_availability(source, *args, **kwargs)

    monkeypatch.setattr(plugin_delivery, "plugin_availability", availability)
    status, preview = request(port, "POST", "/api/domain/preview", configuration)
    assert status == 200 and preview["ok"], preview
    installation = preview["installation"]
    token = installation["sha256"]
    assert len(token) == 64 and all(char in "0123456789abcdef" for char in token)
    assert installation["version"] == selected_version and installation["adapter_version"] == "0.6.0"
    assert installation["verified"] is True and str(harness) not in json.dumps(preview)

    query = "/api/domain/plugin-availability?base=codex&external=0&network=0&version=" + selected_version
    status, result = request(port, "GET", query)
    assert status == 200 and result == {**preview["plugin_availability"], "refreshing": False}
    assert checked == [harness, harness] and not actor_calls and not runs.exists()

    status, problem = request(port, "POST", "/api/domain", configuration)
    assert (status, problem["error"]) == (409, "domain-harness-installation-changed"), problem
    assert not actor_calls and not runs.exists()
    configuration["installation_sha256"] = token
    status, detail = request(port, "POST", "/api/domain", configuration)
    assert status == 202, detail
    rejected = wait_for_idle(port, detail["id"])
    assert rejected["stage"] == "preflight_failed" and rejected["actor_probe"] == probe
    assert actor_calls == [harness] and not (runs / detail["id"] / "state.json").exists()

    configuration["mode"] = "init"
    detail = initialize(port, configuration)
    assert detail["command"]["status"] == "completed", detail
    assert detail["base_harness_name"] == "codex"
    assert detail["base_harness_cli_version"] == selected_version
    assert detail["base_harness_adapter_version"] == "0.6.0"
    assert str(harness) not in json.dumps(detail)
    state = json.loads((runs / detail["id"] / "state.json").read_bytes())
    assert state["config"]["harness"] == str(harness)
    assert (Path(state["current"]["path"]) / "agent.py").read_bytes() == (harness / "agent.py").read_bytes()


def test_explicit_codex_version_does_not_fall_back_or_reuse_changed_preview(
        console, configuration, prepared_codex_versions):
    port, runs = console
    selected_version = "0.172.0"
    harness = prepared_codex_versions[selected_version]
    configuration.update(base_harness="codex", harness_version=selected_version)
    status, preview = request(port, "POST", "/api/domain/preview", configuration)
    assert status == 200, preview
    token = preview["installation"]["sha256"]
    configuration["installation_sha256"] = token

    status, problem = request(port, "POST", "/api/domain", {**configuration, "harness_version": "0.175.0"})
    assert (status, problem["error"]) == (409, "domain-harness-installation-changed"), problem
    (harness / "agent.py").write_text("# replacement for the same installed version\n", encoding="utf-8")
    status, problem = request(port, "POST", "/api/domain", configuration)
    assert (status, problem["error"]) == (409, "domain-harness-installation-changed"), problem
    assert str(harness) not in json.dumps(problem)

    (harness / "agent.py").unlink()
    for path in ("/api/domain/preview", "/api/domain"):
        status, problem = request(port, "POST", path, configuration)
        assert (status, problem["error"]) == (400, "domain-harness-unprepared"), problem
        assert str(harness) not in json.dumps(problem)
    assert not runs.exists()


@pytest.mark.parametrize("boundary", ["after-selection", "before-snapshot"])
def test_explicit_codex_version_refuses_a_changed_worker_snapshot(
        console, configuration, prepared_codex_versions, monkeypatch, boundary):
    from console.customization.workflow import DomainWorkflow

    port, runs = console
    version = "0.172.0"
    harness = prepared_codex_versions[version]
    configuration.update(base_harness="codex", harness_version=version)
    status, preview = request(port, "POST", "/api/domain/preview", configuration)
    assert status == 200, preview
    configuration["installation_sha256"] = preview["installation"]["sha256"]

    def change_source():
        (harness / "agent.py").write_text("# changed between checks and snapshot\n", encoding="utf-8")

    if boundary == "after-selection":
        select = server._domain_installed_selection

        def change_after_selection(name, version, environment, *, validate=True):
            installation = select(name, version, environment, validate=validate)
            change_source()
            return installation

        monkeypatch.setattr(server, "_domain_installed_selection", change_after_selection)
    else:
        submit = DomainWorkflow._submit

        def change_before_snapshot(service, run, action, worker_request, **options):
            assert action == "init" and worker_request["config"]["harness"] == str(harness)
            change_source()
            return submit(service, run, action, worker_request, **options)

        monkeypatch.setattr(DomainWorkflow, "_submit", change_before_snapshot)

    detail = initialize(port, configuration)
    assert detail["command"]["status"] == "failed", detail
    run = runs / detail["id"]
    assert not (run / "state.json").exists()
    assert not (run / "versions" / "baseline").exists()


def test_unprepared_domain_base_harness_error_preserves_legacy_config(console, configuration, monkeypatch):
    from tools.harness_setup import installation_store

    port, runs = console

    def missing_installation(*args, **kwargs):
        raise ValueError("No verified installation in /private-installations-store")

    monkeypatch.setattr(installation_store, "select", missing_installation)
    configuration["base_harness"] = "codex"
    for endpoint in ("/api/domain/preview", "/api/domain"):
        status, error = request(port, "POST", endpoint, configuration)
        assert (status, error["error"], error["field"]) == (400, "domain-harness-unprepared", "config.harness")
        assert "private-" not in json.dumps(error)
    assert not runs.exists()

    del configuration["base_harness"]
    configuration["config"]["harness"] = str(server.PLATFORM_ROOT / "base_harness" / "codex")
    assert_preview(port, configuration)


def test_domain_preview_checks_base_harness_compatibility_without_running_code(console, configuration, tmp_path):
    port, runs = console
    agent = tmp_path / configuration["config"]["harness"] / "agent.py"
    agent.write_text("def invalid(:\n", encoding="utf-8")

    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (400, "domain-harness-incompatible", "config.harness")
    assert str(agent) not in json.dumps(problem) and "invalid" not in problem["detail"]
    assert not runs.exists()

    agent.write_text('raise RuntimeError("preview must never run the harness")\n', encoding="utf-8")
    assert_preview(port, configuration)
    assert not runs.exists()


def test_domain_preview_checks_host_inputs_without_creating_a_run(console, configuration, monkeypatch):
    from console.customization import workflow

    port, runs = console
    configuration["title"] = "Offline test"
    config = configuration["config"]
    config["sources"].append({"id": "guide", "path": "private-source.txt"})
    config["plugins"] = {"library": "private-plugin-library"}

    def unexpected_process(*args, **kwargs):
        pytest.fail("Preview must not spawn a process")

    monkeypatch.setattr(workflow.subprocess, "Popen", unexpected_process)
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (400, "domain-input-unavailable", "config.plugins.library")
    assert "private-" not in json.dumps(problem)
    (runs.parent / "private-plugin-library").mkdir()

    assert_preview(port, configuration)
    assert not (runs.parent / "private-source.txt").exists()
    assert request(port, "GET", "/api/domain") == (200, {"runs": []})
    assert not runs.exists()

    config["harness"] = "."
    for path in ("/api/domain/preview", "/api/domain"):
        status, problem = request(port, "POST", path, configuration)
        assert status == 400
        assert problem["error"] == "domain-harness-overlap"
        assert problem["field"] == "config.harness"
        assert not runs.exists()


def test_domain_preview_hides_operator_settings_and_rejects_multiline_titles(console, configuration, monkeypatch):
    port, runs = console
    configuration["title"] = "name\nsecond line"
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (400, "bad-domain-title", "title")

    configuration["title"] = "Fixture"
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "https://user:private-secret@example.invalid/v1")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-models-unavailable", "operator")
    assert "private-secret" not in json.dumps(problem)
    assert not runs.exists()


def test_run_preview_checks_model_roles_without_connecting(console, configuration, monkeypatch):
    from console.customization import workflow
    from harnessgrad.orchestration import readiness
    from methods.endpoint_client import Client

    port, runs = console
    configuration["mode"] = "run"
    monkeypatch.setattr(workflow.shutil, "which", lambda name, **kwargs: f"/synthetic/{name}")

    def unexpected_model_request(*args, **kwargs):
        pytest.fail("Preview must not connect to a model endpoint")

    monkeypatch.setattr(Client, "_post_json", unexpected_model_request)
    monkeypatch.setenv("HG_METHOD_BASE_URL", "https://method.invalid/v1")
    monkeypatch.setenv("HG_METHOD_MODEL", "offline-method-fixture")
    monkeypatch.setenv("HG_METHOD_API_KEY", "private-legacy-key-fixture")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-models-unavailable", "operator")
    monkeypatch.setenv("HG_METHOD_BASE_URL", "https://user:private-legacy-secret@method.invalid/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "https://customization.invalid/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "offline-fixture")
    monkeypatch.setenv("HG_CUSTOMIZATION_THINKING", "enabled")
    monkeypatch.setenv("HG_CUSTOMIZATION_RESPONSE_FORMAT", "json_object")
    monkeypatch.delenv("HG_CUSTOMIZATION_API_KEY")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-models-unavailable", "operator")
    monkeypatch.setenv("HG_CUSTOMIZATION_API_KEY", "private-model-key-fixture")
    monkeypatch.setattr(readiness, "sandbox_check", lambda **kwargs: readiness.Check("bwrap", True, False, "fixture"))
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-platform-unavailable", "operator")
    monkeypatch.setattr(readiness, "sandbox_check", lambda **kwargs: readiness.Check("bwrap", True, True, "fixture"))
    configured_pi = os.environ["HG_CUSTOMIZATION_PI_BIN"]
    monkeypatch.setenv("HG_CUSTOMIZATION_PI_BIN", "/synthetic/unavailable-pi")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"], problem["field"]) == (503, "domain-pi-unavailable", "operator")
    monkeypatch.setenv("HG_CUSTOMIZATION_PI_BIN", configured_pi)
    assert_preview(port, configuration)

    configuration["config"]["protocol"]["turn_scoring"] = [{"kind": "rubric"}]
    assert_preview(port, configuration)
    monkeypatch.setenv("HG_JUDGE_BASE_URL", "https://experiment-judge.invalid/v1")
    monkeypatch.setenv("HG_JUDGE_MODEL", "experiment-judge-fixture")
    monkeypatch.setenv("HG_JUDGE_API_KEY", "private-experiment-judge-key")
    assert_preview(port, configuration)
    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_MODEL", "offline-judge-fixture")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"]) == (503, "domain-judge-models-unavailable")
    assert problem["missing"] == ["HG_CUSTOMIZATION_JUDGE_BASE_URL", "HG_CUSTOMIZATION_JUDGE_API_KEY"]
    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_BASE_URL", "https://judge.invalid/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_API_KEY", "private-judge-key-fixture")
    monkeypatch.setenv("HG_JUDGE_REVIEW_MODEL", "experiment-review-fixture")
    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_REVIEW_MODEL", "")
    assert_preview(port, configuration)

    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_REVIEW_MODEL", "offline-review-fixture")
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"]) == (503, "domain-judge-models-unavailable")
    assert problem["missing"] == ["HG_CUSTOMIZATION_JUDGE_REVIEW_BASE_URL", "HG_CUSTOMIZATION_JUDGE_REVIEW_API_KEY"]
    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_REVIEW_BASE_URL", "https://review.invalid/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_JUDGE_REVIEW_API_KEY", "private-review-key-fixture")
    assert_preview(port, configuration)
    assert not runs.exists()


@pytest.mark.parametrize("name", ["codex", "console-demo"])
def test_run_preview_checks_task_model_for_live_harness(console, configuration, tmp_path, monkeypatch, name):
    from harnessgrad.orchestration import readiness
    from methods.endpoint_client import Client

    port, runs = console
    configuration["mode"] = "run"
    source = tmp_path / configuration["config"]["harness"] / "harness.json"
    manifest = json.loads(source.read_bytes())
    manifest.update(name=name, smoke_mock_model="responses")
    if name == "codex":
        manifest["external_adapter"] = "codex"
    source.write_text(json.dumps(manifest))
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "gpt-offline-fixture")
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "https://api.openai.com/v1")
    if name != "codex":
        monkeypatch.setenv("HG_AGENT_BACKEND", "openai")

    def unexpected_model_request(*args, **kwargs):
        pytest.fail("Preview must not connect to a model endpoint")

    monkeypatch.setattr(Client, "_post_json", unexpected_model_request)
    missing = [
        ("base-url", "HG_AGENT_BASE_URL", "https://actor.invalid/v1"),
        ("model", "HG_AGENT_MODEL", "actor-fixture"),
        ("api-key", "HG_AGENT_API_KEY", "private-actor-key"),
    ]
    for code, variable, value in missing:
        status, detail = request(port, "POST", "/api/domain/preview", configuration)
        assert (status, detail["error"]) == (503, "domain-actor-" + code + "-required")
        assert detail['actor_profile_editable'] is (name == 'codex')
        assert variable in detail["detail"]
        monkeypatch.setenv(variable, value)
    if name == "codex":
        status, detail = request(port, "POST", "/api/domain/preview", configuration)
        assert (status, detail["error"]) == (503, "domain-actor-backend-invalid")
        monkeypatch.setenv("HG_AGENT_BACKEND", "openai")

    monkeypatch.setenv("HG_AGENT_BASE_URL", "https://user:private-auth@actor.invalid/v1")
    status, detail = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, detail["error"]) == (503, "domain-actor-model-invalid")
    assert "private-" not in json.dumps(detail)
    monkeypatch.setenv("HG_AGENT_BASE_URL", "https://actor.invalid/v1")

    dotenv = Path(os.environ["HG_CONSOLE_DOMAIN_ENV_FILE"])
    dotenv.write_text(f"HG_BWRAP={tmp_path / 'missing-bwrap'}\n", encoding="utf-8")
    status, detail = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, detail["error"]) == (503, "domain-platform-unavailable")
    monkeypatch.setattr(readiness, "sandbox_check", lambda **kwargs: readiness.Check("bwrap", True, True, "fixture"))
    assert_preview(port, configuration)
    assert not runs.exists()


def test_resume_reports_changed_workflow_and_actor_models_before_launch(console, configuration, monkeypatch):
    from console.customization.workflow import DomainWorkflow

    port, _ = console
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "workflow-model")
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "https://workflow.invalid/v1")
    monkeypatch.setenv("HG_AGENT_MODEL", "actor-model")
    detail = initialize(port, configuration)
    run = f"/api/domain/{detail['id']}"
    with monkeypatch.context() as override:
        override.setenv("HG_CUSTOMIZATION_MODEL", "changed-model")
        status, problem = request(port, "POST", run + "/resume", {})
        assert (status, problem["error"]) == (409, "domain-workflow-model-changed")
        choice = problem["workflow_model_change"]
        assert (choice["current"], choice["next"]) == ("workflow-model", "changed-model")
        assert request(port, "GET", run)[1]["workflow_model_change"] == choice
        assert "private-model-key-fixture" not in json.dumps(problem)
        assert "workflow.invalid" not in json.dumps(problem)
        submitted = []

        def capture(_service, _run, _control, _lease, action, body, *, display, env):
            submitted.append((action, body, env['HG_CUSTOMIZATION_MODEL']))

        override.setattr(DomainWorkflow, "_launch_command", capture)
        confirmed = {"workflow_model_change": choice["token"]}
        status, rejected = request(port, "POST", run + "/resume", {"workflow_model_change": "f" * 64})
        assert (status, rejected["error"], submitted) == (409, "domain-workflow-model-change-unavailable", [])
        assert request(port, "POST", run + "/resume", confirmed)[0] == 202
        assert submitted == [("resume", confirmed, "changed-model")]
        override.setenv("HG_AGENT_MODEL", "changed-actor")
        status, problem = request(port, "POST", run + "/resume", confirmed)
        assert (status, problem["error"], len(submitted)) == (409, "domain-actor-model-changed", 1)
        assert "changed-actor" not in json.dumps(problem)
    assert request(port, "GET", run)[1]["command"]["action"] == "init"


def test_confirmed_workflow_model_can_resume_with_pinned_scorer(console, configuration, monkeypatch):
    from console.customization.workflow import DomainWorkflow
    from harnessgrad.customization.workflow.contracts import scoring_model_identity
    from harnessgrad.customization.workflow.runs import Workflow
    from harnessgrad.customization.workflow.store import Store

    port, runs = console
    monkeypatch.setenv('HG_CUSTOMIZATION_MODEL', 'older-workflow')
    monkeypatch.setenv('HG_CUSTOMIZATION_BASE_URL', 'https://workflow.invalid/v1')
    monkeypatch.setenv('HG_CUSTOMIZATION_JUDGE_MODEL', 'fixed-scorer')
    monkeypatch.setenv('HG_CUSTOMIZATION_JUDGE_BASE_URL', 'https://judge.invalid/v1')
    monkeypatch.setenv('HG_CUSTOMIZATION_JUDGE_API_KEY', 'private-judge-key')
    initialized = initialize(port, configuration)
    run = runs / initialized['id']
    store = Store(run)
    state = store.read()
    state.update(stage='build', awaiting='build', scoring_models_locked=True)
    state['models'].update(scoring_model_identity(os.environ))
    build = Workflow(run).jobs.queue(state, 'build', {'task': 'Continue evidence-based questions.'}, parent='main')
    build['status'] = 'paused'
    state['pending'] = {'id': build['id'], 'kind': 'build'}
    store.save(state)
    store.request_pause()
    path = f'/api/domain/{run.name}'

    monkeypatch.setenv('HG_CUSTOMIZATION_MODEL', 'newer-workflow')
    status, detail = request(port, 'GET', path)
    assert status == 200 and detail['can_add_reference'] is True
    token = detail['workflow_model_change']['token']

    def resume_at_boundary(_service, root, _control, _lease, action, body, *, display, env):
        assert action == 'resume'
        Workflow(root, env=env).resume(workflow_model_change=bool(body['workflow_model_change']))

    monkeypatch.setattr(DomainWorkflow, '_launch_command', resume_at_boundary)
    assert request(port, 'POST', path + '/resume', {'workflow_model_change': token})[0] == 202
    updated = store.read()
    assert updated['models']['CUSTOMIZATION']['MODEL'] == 'newer-workflow'
    assert updated['models']['AGENT'] == state['models']['AGENT']
    assert updated['models']['JUDGE'] == state['models']['JUDGE']
    assert updated['pending'] is None and updated['stage'] == 'plan'
    assert updated['work'][build['id']]['status'] == 'queued'
    assert updated['work'][build['id']]['session'] != build['session']
    assert not store.pause_requested()


@pytest.fixture
def live_codex_preflight(console, configuration, tmp_path, monkeypatch):
    from console.customization import workflow
    from harnessgrad.customization.workflow import actor_preflight
    from harnessgrad.orchestration import readiness

    port, runs = console
    harness = tmp_path / configuration['config']['harness']
    configuration['config']['execution']['actor_timeout_s'] = 19
    manifest_path = harness / 'harness.json'
    manifest = json.loads(manifest_path.read_text())
    manifest.update(external_adapter='codex', _codex_runtime={'version': 'codex-cli fixture'})
    manifest_path.write_text(json.dumps(manifest))
    monkeypatch.setenv('HG_CUSTOMIZATION_MODEL', 'workflow-fixture')
    monkeypatch.setenv('HG_CUSTOMIZATION_BASE_URL', 'https://workflow.invalid/v1')
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_MODEL', 'server-actor')
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_BASE_URL', 'https://server-actor.invalid/v1')
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_API_KEY', 'private-server-actor-key')
    monkeypatch.setattr(readiness, 'sandbox_check', lambda **kwargs: readiness.Check('bwrap', True, True, 'fixture'))
    profile = {'model': 'saved-actor', 'base_url': 'https://actor.invalid/v1', 'api_key': 'private-saved-actor-key'}
    assert request(port, 'POST', '/api/settings', {'domain_actor': profile})[0] == 200
    result = {'ok': False, 'protocol': 'responses', 'code': 'model_unavailable', 'status': 404}
    calls = []

    def probe(selected, env, *, platform, network, timeout, request_timeout, pause_requested):
        assert platform == server.PLATFORM_ROOT and network == 'none'
        assert (timeout, request_timeout) == (19, 5)
        assert env['HG_AGENT_BACKEND'] == 'openai'
        assert {name: env['HG_AGENT_' + name.upper()] for name in profile} == profile
        assert not any(key.startswith('HG_CUSTOMIZATION_ACTOR_') for key in env)
        calls.append(Path(selected))
        return dict(result)

    # Exercise the detached controller and inherited lease while injecting an offline probe.
    real_popen = workflow.subprocess.Popen

    def launch(argv, **kwargs):
        if argv[1:3] != ['-m', 'console.customization.workflow']:
            return real_popen(argv, **kwargs)
        lease, environment = (os.dup(fd) for fd in kwargs['pass_fds'])
        return ThreadController(workflow._worker, Path(argv[3]), lease, environment)

    class ThreadController:
        returncode = 1

        def __init__(self, handler, *args):
            def run():
                self.returncode = handler(*args)

            self.thread = threading.Thread(target=run, daemon=True)
            self.thread.start()

        def wait(self):
            self.thread.join()
            return self.returncode

    monkeypatch.setattr(workflow.subprocess, 'Popen', launch)
    monkeypatch.setattr(actor_preflight, 'probe_harness', probe)
    return port, runs, harness, result, calls


def test_live_actor_preflight_blocks_create_after_static_preview(configuration, live_codex_preflight):
    port, runs, harness, probe, calls = live_codex_preflight
    configuration['mode'] = 'run'
    assert_preview(port, configuration)
    assert not calls and not runs.exists()

    status, detail = request(port, 'POST', '/api/domain', configuration)
    assert status == 202
    rejected = wait_for_idle(port, detail['id'])
    assert rejected['stage'] == 'preflight_failed' and rejected['command']['error_code'] == 'preflight'
    assert rejected['runner'] == 'pi'
    assert rejected['insights']['drafts'] == {} and rejected['insights']['active_jobs'] == []
    assert rejected['actor_probe'] == probe and rejected['actor_profile_editable'] is True
    assert calls == [harness] and not (runs / detail['id'] / 'state.json').exists()
    assert 'private-' not in json.dumps(rejected)


def test_live_actor_preflight_success_initializes_and_starts_work(configuration, live_codex_preflight, monkeypatch):
    from harnessgrad.entrypoints import domain_customization

    port, runs, harness, probe, calls = live_codex_preflight
    configuration['mode'] = 'run'
    probe.clear()
    probe.update(ok=True, protocol='responses')
    started = []

    def advance(flow, *, command, **kwargs):
        assert calls == [harness]
        state = flow.store.read()
        assert state['stage'] == 'plan' and state['config']['harness'] == str(harness)
        started.append(flow.store.root.name)
        return 'completed', flow.status()

    monkeypatch.setattr(domain_customization, 'advance', advance)
    status, detail = request(port, 'POST', '/api/domain', configuration)
    assert status == 202
    finished = wait_for_idle(port, detail['id'])
    assert finished['stage'] == 'plan' and finished['command']['status'] == 'completed'
    assert started == [detail['id']] and (runs / detail['id'] / 'state.json').exists()


def test_live_actor_preflight_can_be_cancelled_before_initialization(configuration, live_codex_preflight, monkeypatch):
    from harnessgrad.customization.workflow import actor_preflight

    port, runs, _, _, _ = live_codex_preflight
    configuration['mode'] = 'run'
    entered = threading.Event()
    release = threading.Event()

    def wait_for_cancellation(*args, pause_requested, **kwargs):
        entered.set()
        deadline = time.monotonic() + 6
        while not release.wait(0.02) and not pause_requested() and time.monotonic() < deadline:
            pass
        # Return success to exercise the controller's final cancellation check.
        return {'ok': True, 'protocol': 'responses'}

    monkeypatch.setattr(actor_preflight, 'probe_harness', wait_for_cancellation)
    try:
        status, detail = request(port, 'POST', '/api/domain', configuration)
        assert status == 202 and detail['stage'] == 'preflight' and detail['active']
        assert detail['job']['operation'] == 'preflight' and detail['command']['can_pause']
        assert detail['runner'] == 'pi'
        assert detail['insights']['drafts'] == {} and detail['insights']['active_jobs'] == []
        assert entered.wait(3)
        path = f"/api/domain/{detail['id']}"
        assert request(port, 'GET', path + '/summary')[1]['stage'] == 'preflight'
        assert request(port, 'GET', path + '/records?section=activity&page=1')[1]['rows'] == []
        assert request(port, 'POST', path + '/pause', {})[0] in (200, 202)
        stopped = wait_for_idle(port, detail['id'])
        assert stopped['stage'] == 'preflight_cancelled' and stopped['command']['status'] == 'paused'
        assert request(port, 'GET', path + '/prompt')[1]['prompt'] == configuration['config']['goal']
        assert request(port, 'POST', path + '/resume', {})[0] == 409
        assert not (runs / detail['id'] / 'state.json').exists()
        _, activity = request(port, 'GET', path + '/activity')
        assert any(event['event'] == 'preflight' and event['status'] == 'cancelled' for event in activity['events'])
    finally:
        release.set()


def test_live_actor_preflight_for_initial_and_repeated_resume(configuration, live_codex_preflight):
    port, runs, _, probe, calls = live_codex_preflight
    initialized = initialize(port, configuration)
    run_id = initialized['id']
    assert initialized['stage'] == 'plan' and not calls
    before = (runs / run_id / 'state.json').read_bytes()

    status, detail = request(port, 'POST', f'/api/domain/{run_id}/resume', {})
    assert status == 202
    detail = wait_for_idle(port, run_id)
    assert detail['stage'] == 'plan' and detail['command']['error_code'] == 'preflight'
    assert detail['actor_probe'] == probe and 'private-' not in json.dumps(detail)
    staged = runs / run_id / 'versions' / 'baseline'
    assert calls == [staged]
    assert (runs / run_id / 'state.json').read_bytes() == before

    status, detail = request(port, 'POST', f'/api/domain/{run_id}/resume', {})
    assert status == 202
    detail = wait_for_idle(port, run_id)
    assert detail['stage'] == 'plan' and detail['command']['error_code'] == 'preflight'
    assert detail['actor_probe'] == probe and (runs / run_id / 'state.json').read_bytes() == before
    assert calls == [staged, staged]


@pytest.mark.parametrize(('mode', 'code'), [('init', 'model-invalid'), ('run', 'api-key-required')])
def test_dedicated_task_model_requires_its_own_key(console, configuration, monkeypatch, mode, code):
    from harnessgrad.orchestration import readiness

    port, runs = console
    configuration['mode'] = mode
    environment = {
        'HG_CUSTOMIZATION_MODEL': 'workflow', 'HG_CUSTOMIZATION_BASE_URL': 'https://workflow.invalid/v1',
        'HG_AGENT_MODEL': 'shared', 'HG_AGENT_BASE_URL': 'https://shared.invalid/v1',
        'HG_AGENT_API_KEY': 'shared-secret', 'HG_AGENT_BACKEND': 'openai',
        'HG_CUSTOMIZATION_ACTOR_MODEL': 'dedicated', 'HG_CUSTOMIZATION_ACTOR_BASE_URL': 'https://dedicated.invalid/v1',
    }
    for key, value in environment.items():
        monkeypatch.setenv(key, value)
    monkeypatch.setattr(readiness, 'sandbox_check', lambda **kwargs: readiness.Check('bwrap', True, True, 'fixture'))
    status, problem = request(port, 'POST', '/api/domain/preview', configuration)
    assert (status, problem['error']) == (503, 'domain-actor-' + code)
    assert 'HG_CUSTOMIZATION_ACTOR_API_KEY' in problem['detail']
    assert 'shared-secret' not in json.dumps(problem)
    assert not runs.exists()

    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_API_KEY', 'dedicated-secret')
    assert_preview(port, configuration)


def test_saved_codex_actor_is_pinned_only_for_codex_runs(console, configuration, tmp_path, monkeypatch):
    port, runs = console
    monkeypatch.setenv('HG_AGENT_MODEL', 'server-actor')
    monkeypatch.setenv('HG_AGENT_BASE_URL', 'https://server-actor.invalid/v1')
    monkeypatch.setenv('HG_AGENT_API_KEY', 'private-server-key')
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_MODEL', 'server-domain-actor')
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_BASE_URL', 'https://domain-actor.invalid/v1')
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_API_KEY', 'private-domain-actor-key')
    profile = {'model': 'saved-codex', 'base_url': 'https://codex.invalid/v1', 'api_key': 'private-codex-key'}
    status, saved = request(port, 'POST', '/api/settings', {'domain_actor': profile})
    assert status == 200 and saved['domain_models']['actor'] == {
        'model': 'saved-codex', 'ready': True, 'source': 'saved',
    }
    other = initialize(port, configuration)
    other_state = (runs / other['id'] / 'state.json').read_text()
    other_model = json.loads(other_state)['models']['AGENT']
    assert (other_model['MODEL'], other_model['BASE_URL'], other_model['BACKEND']) == (
        'server-domain-actor', 'https://domain-actor.invalid/v1', 'openai',
    )
    assert 'private-domain-actor-key' not in other_state

    source = tmp_path / configuration['config']['harness'] / 'harness.json'
    manifest = json.loads(source.read_text())
    manifest.update(external_adapter='codex', _codex_runtime={'version': 'codex-cli 1.0.0'})
    source.write_text(json.dumps(manifest))
    codex = initialize(port, configuration)
    state = (runs / codex['id'] / 'state.json').read_text()
    actor = json.loads(state)['models']['AGENT']
    assert (actor['MODEL'], actor['BASE_URL'], actor['BACKEND']) == ('saved-codex', profile['base_url'], 'openai')
    assert 'private-codex-key' not in state

    assert request(port, 'POST', '/api/settings', {'domain_actor': {'model': 'changed-codex'}})[0] == 200
    status, problem = request(port, 'POST', f'/api/domain/{codex["id"]}/resume', {})
    assert status == 409 and problem['error'] == 'domain-actor-model-changed' and problem['actor_profile_editable']
    monkeypatch.setenv('HG_AGENT_MODEL', 'changed-shared')
    monkeypatch.setenv('HG_CUSTOMIZATION_MODEL', 'workflow-for-actor-fixture')
    monkeypatch.setenv('HG_CUSTOMIZATION_BASE_URL', 'http://127.0.0.1:1/v1')
    path = f'/api/domain/{other["id"]}/resume'
    status, problem = request(port, 'POST', path, {})
    assert status == 409 and problem['error'] == 'domain-workflow-model-changed'
    status, continued = request(port, 'POST', path, {'workflow_model_change': problem['workflow_model_change']['token']})
    assert status == 202 and continued['id'] == other['id']
    wait_for_idle(port, other['id'])
    monkeypatch.setenv('HG_CUSTOMIZATION_ACTOR_MODEL', 'changed-dedicated')
    status, problem = request(port, 'POST', f'/api/domain/{other["id"]}/resume', {})
    assert status == 409 and problem['error'] == 'domain-actor-model-changed' and not problem['actor_profile_editable']


def test_saved_customization_model_used_by_pi_from_console(
        console, configuration, tmp_path, monkeypatch):
    from harnessgrad.orchestration import readiness

    port, runs = console
    prior = {side: {"base_url": f"https://{side}.invalid/v1", "model": f"saved-{side}",
                    "api_key": f"private-{side}-key"} for side in ("task", "meta", "assistant")}
    status, public_prior = request(port, "POST", "/api/settings", prior)
    assert status == 200
    assert request(port, "POST", "/api/settings", {"customization": {"model": "partial"}})[0] == 400

    dotenv = tmp_path / "domain.env"
    dotenv.write_text(
        "HG_CUSTOMIZATION_MODEL=dotenv-model\n"
        "HG_CUSTOMIZATION_BASE_URL=http://user:private-url-key@127.0.0.1:1/v1\n"
        "HG_CUSTOMIZATION_API_KEY=private-dotenv-key\n"
        "HG_CUSTOMIZATION_THINKING=disabled\n"
        "HG_CUSTOMIZATION_RESPONSE_FORMAT=json_object\n"
        "HG_AGENT_MODEL=dotenv-actor\n"
        "HG_CUSTOMIZATION_JUDGE_MODEL=dotenv-judge\n"
        "HG_CUSTOMIZATION_JUDGE_BASE_URL=https://judge.invalid/v1\n"
        "HG_CUSTOMIZATION_JUDGE_API_KEY=private-judge-key\n"
        "HG_JUDGE_MODEL=experiment-judge\n"
        "HG_JUDGE_BASE_URL=https://experiment-judge.invalid/v1\n"
        "HG_JUDGE_API_KEY=private-experiment-judge-key\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(dotenv))
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "ambient-model")
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_API_KEY", "private-ambient-key")
    monkeypatch.setattr(readiness, "sandbox_check", lambda **kwargs: readiness.Check("bwrap", True, True, "fixture"))
    configuration["mode"] = "run"
    configuration["config"]["protocol"]["turn_scoring"] = [{"kind": "rubric"}]
    status, problem = request(port, "POST", "/api/domain/preview", configuration)
    assert (status, problem["error"]) == (503, "domain-models-unavailable")

    fake_pi = Path(os.environ['HG_CUSTOMIZATION_PI_BIN'])
    fake_pi.write_text("""#!/usr/bin/python3
import json
import os
from pathlib import Path
import sys
from urllib.request import Request, urlopen

if sys.argv[1:] == ['--version']:
    print('1.8.0')
    sys.exit()

assert 'HG_CUSTOMIZATION_API_KEY' not in os.environ
config = Path('/hg/config')
provider = json.loads((config / 'models.json').read_text())['providers']['harnessgrad']
tool_server = json.loads((config / 'mcp.json').read_text())['mcpServers']['harnessgrad']

def post(url, body, headers):
    request = Request(url, data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', **headers})
    with urlopen(request, timeout=5) as response:
        return json.load(response)

for line in sys.stdin:
    command = json.loads(line)
    print(json.dumps({'type': 'response', 'id': command['id'], 'success': True,
                      'data': {'disposition': 'started'}}), flush=True)
    if command['type'] == 'prompt':
        result = post(provider['baseUrl'] + '/chat/completions', {
            'model': provider['models'][0]['id'], 'messages': [{'role': 'user', 'content': 'Synthetic Pi turn'}],
        }, {'Authorization': 'Bearer ' + provider['apiKey']})
        reason = result['choices'][0]['message']['content']
        result = post(tool_server['url'], {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                     'params': {'name': 'record_blocker', 'arguments': {'reason': reason}}}, tool_server['headers'])
        assert result['result'].get('isError') is not True, result
        print(json.dumps({'type': 'agent_settled'}), flush=True)
""", encoding="utf-8")

    calls = []
    saved_key = "private-customization-key"
    reason = "End the fixture before actor execution."

    class ModelHandler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers.get("Authorization"), body))
            payload = json.dumps({"choices": [{"message": {"content": reason}}],
                                  "model": "saved-customization-model"}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), ModelHandler) as model_server:
        thread = threading.Thread(target=model_server.serve_forever, daemon=True)
        thread.start()
        try:
            base_url = f"http://127.0.0.1:{model_server.server_port}/v1"
            status, saved = request(port, "POST", "/api/settings", {"customization": {
                "base_url": base_url, "model": "saved-customization-model", "api_key": saved_key}})
            assert status == 200
            assert saved["customization"]["model"] == "saved-customization-model"
            assert saved["customization"]["base_url"] == base_url
            assert saved["customization"]["api_key_set"] is True
            assert {side: saved[side] for side in prior} == {side: public_prior[side] for side in prior}
            assert request(port, "GET", "/api/settings") == (200, saved)
            assert_preview(port, configuration)
            assert not calls

            status, accepted = request(port, "POST", "/api/domain", configuration)
            assert status == 202, accepted
            detail = wait_for_idle(port, accepted["id"])
            assert detail["stage"] == "incomplete", detail
        finally:
            model_server.shutdown()
            thread.join(timeout=5)

    (path, auth, body), = calls
    assert (path, auth, body["model"]) == ("/v1/chat/completions", f"Bearer {saved_key}", "saved-customization-model")

    run = runs / detail["id"]
    state = json.loads((run / "state.json").read_bytes())
    assert state["error"] == reason and not (run / "delivery.json").exists()
    models = state["models"]
    assert models["CUSTOMIZATION"]["MODEL"] == "saved-customization-model"
    assert models["CUSTOMIZATION"]["BASE_URL"] == base_url
    assert models["AGENT"]["MODEL"] == "dotenv-actor"
    assert "JUDGE" not in models
    persisted_settings = json.loads(server.SETTINGS.read_bytes())
    assert {side: persisted_settings[side] for side in prior} == prior
    keys = [saved_key, "private-dotenv-key", "private-url-key", "private-judge-key", "private-experiment-judge-key",
            "private-ambient-key",
            *(side["api_key"] for side in prior.values())]
    for key in keys:
        assert key not in json.dumps([problem, saved, accepted, detail])
    for record in run.rglob("*"):
        if record.is_file() and record.suffix in (".json", ".log"):
            raw = record.read_bytes()
            assert all(key.encode() not in raw for key in keys), record.relative_to(run)


def test_initialize_domain_run_through_console_and_keep_public_views_aggregate(
        console, configuration, tmp_path, monkeypatch):
    port, runs = console
    dotenv = tmp_path / "operator.env"
    dotenv.write_text(
        "HG_CUSTOMIZATION_MODEL=private-customization-model-fixture\n"
        "HG_CUSTOMIZATION_BASE_URL=https://customization.invalid/v1\n"
        "HG_CUSTOMIZATION_API_KEY=private-dotenv-key-fixture\n"
        "HG_CUSTOMIZATION_THINKING=disabled\n"
        "HG_CUSTOMIZATION_RESPONSE_FORMAT=json_object\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(dotenv))
    assert request(port, "GET", "/api/domain") == (200, {"runs": []})
    prompt = "## Adapt the demo\n\nUse the **supplied task**.\n"
    configuration["config"]["goal"] = prompt
    initialized = initialize(port, configuration)
    run_id = initialized["id"]
    assert initialized["stage"] == "plan" and initialized["runner"] == "pi", initialized
    assert initialized["title"] == "Adapt the demo"
    assert initialized["base_harness_name"] == "console-demo"
    assert initialized["summary"] == {"source_count": 1, "questions": 12, "trials": 1}
    assert initialized["phase"] == 1 and initialized["attempt"] == 0
    assert initialized["data_counts"] == {"train": 0, "validation": 0}
    assert initialized["insights"]["plan_revision"] is None
    assert initialized["validation"] is None

    source = Path(configuration["base_dir"]) / configuration["config"]["harness"]
    state_path = runs / run_id / "state.json"
    state = json.loads(state_path.read_bytes())
    assert state["pi"] == {"version": "1.8.0", "api": "openai-completions"}
    assert state["config"]["harness"] == str(source)
    model = state["models"]["CUSTOMIZATION"]
    assert model["MODEL"] == "private-customization-model-fixture"
    assert model["BASE_URL"] == "https://customization.invalid/v1"
    assert model["parameters"]["THINKING"] == "disabled"
    assert model["parameters"]["RESPONSE_FORMAT"] == "json_object"
    assert "private-dotenv-key-fixture" not in json.dumps(state["models"])
    baseline = Path(state["current"]["path"])
    assert (baseline / "agent.py").read_bytes() == (source / "agent.py").read_bytes()
    assert state["pending"] is None
    assert not list((state_path.parent / "jobs").glob("*/result.json"))

    row = {
        "category": "private-category-fixture",
        "sources": ["manual"],
        "evidence": "private-evidence-fixture",
        "turns": [{"prompt": "private-task-prompt-fixture",
                   "scoring": {"kind": "exact", "answers": ["private-gold-answer-fixture"],
                               "case_sensitive": True}}],
    }
    validation = [
        {**row, "id": f"private-task-id-{index}", "family": f"private-family-{index}"}
        for index in range(5)
    ]
    state["dataset"]["validation"] = validation
    state["validation_version"] = {"sha256": digest(validation), "count": len(validation)}
    incumbent = {question["id"]: [{"status": "scored", "score": 0}] for question in validation}
    measured = {
        question["id"]: [{"status": "scored", "score": 1, "answer": "private-actor-answer-fixture"}]
        for question in validation
    }
    state["validation_measurements"] = measured
    decision = compare(validation, incumbent, measured, trials=1, policy=state["config"]["acceptance"])
    state["history"].append({"kind": "acceptance", "attempt": 1, **decision})
    state["events"].append({"kind": "acceptance", "decision": decision})
    state["error"] = "private-error-context-fixture"
    state["base_harness"]["name"] = str(source)
    atomic(state_path, state)
    atomic(state_path.parent / "jobs" / "private.json", row)

    status, detail = request(port, "GET", f"/api/domain/{run_id}")
    assert status == 200
    assert detail["base_harness_name"] is None
    assert detail["data_counts"] == {"train": 0, "validation": 5}
    assert detail["validation"] == {"score": 1, "count": 5}
    assert detail["progress"] == {"completed_comparisons": 1, "adopted_candidates": 1}
    assert detail["comparison"] == {
        "attempt": 1, "adopted": True, "incumbent_score": 0, "candidate_score": 1,
        "gain": 1, "p_value": 0.03125, "reason": "accepted",
    }
    assert "comparisons" not in detail
    assert detail["issue"]
    status, listing = request(port, "GET", "/api/domain")
    assert status == 200
    assert len(listing["runs"]) == 1
    assert listing["runs"][0]["id"] == run_id
    assert listing["runs"][0]["validation"] == detail["validation"]
    status, summary = request(port, "GET", f"/api/domain/{run_id}/summary")
    assert status == 200
    assert request(port, "GET", f"/api/domain/{run_id}/prompt") == (200, {"prompt": prompt})
    assert request(port, "GET", f"/api/domain/{run_id}/jobs/private.json")[0] == 404
    for payload in (initialized, detail, listing, summary):
        public = json.dumps(payload)
        assert "private-" not in public
        assert str(source) not in public and str(baseline) not in public
        assert "Use the **supplied task**." not in public


def test_domain_prompt_for_uninitialized_or_unreadable_run(console, tmp_path):
    port, runs = console
    run_id = "a" * 32
    path = f"/api/domain/{run_id}/prompt"
    status, payload = request(port, "GET", path)
    assert (status, payload["error"]) == (404, "domain-run-not-found")

    run = runs / run_id
    atomic(run / "jobs" / ".console" / "command.json", {"runner": "pi"})
    status, payload = request(port, "GET", path)
    assert (status, payload["error"]) == (404, "domain-prompt-unavailable")

    state_path = run / "state.json"
    atomic(state_path, {"runner": "pi", "config": {}})
    status, payload = request(port, "GET", path)
    assert (status, payload["error"]) == (404, "domain-prompt-unavailable")

    state_path.write_text("{not JSON", encoding="utf-8")
    status, payload = request(port, "GET", path)
    assert (status, payload["error"]) == (503, "domain-state-unavailable")

    outside = tmp_path / "other-state.json"
    atomic(outside, {"config": {"goal": "other run's task description"}})
    state_path.unlink()
    state_path.symlink_to(outside)
    status, payload = request(port, "GET", path)
    assert (status, payload["error"]) == (503, "domain-state-unavailable")


def test_missing_domain_title_is_cached_after_first_summary(console, configuration, monkeypatch):
    from console.customization import workflow

    port, runs = console
    configuration["config"]["goal"] = "\n---\n## 调查海水盐度及密度\n\n更多详细信息。"
    initialized = initialize(port, configuration)
    run = runs / initialized["id"]
    receipt_path = run / "jobs" / ".console" / "command.json"
    receipt = json.loads(receipt_path.read_bytes())
    receipt["title"] = None
    atomic(receipt_path, receipt)

    read = workflow._read
    state_reads = []

    def track_state(path, **options):
        if path == run / "state.json":
            state_reads.append(path)
        return read(path, **options)

    monkeypatch.setattr(workflow, "_read", track_state)
    assert initialized["title"] == "调查海水盐度及密度"
    for _ in range(2):
        status, history = request(port, "GET", "/api/domain")
        assert status == 200
        assert history["runs"][0]["title"] == initialized["title"]
        assert "更多详细信息" not in json.dumps(history, ensure_ascii=False)
    assert state_reads == [run / "state.json"]


def test_domain_detail_reports_reference_status_without_exposing_material(console, configuration, tmp_path):
    port, runs = console
    configuration["config"]["sources"].extend([
        {"id": "source-1", "path": "private-dir/reference.txt", "title": "private-file-title"},
        {"id": "source-2", "url": "https://EXAMPLE.invalid/private-reference?access=private-token#private-section"},
        {"id": "reference-text", "text": "private-extra-text"},
    ])
    initialized = initialize(port, configuration)
    run_id = initialized["id"]
    assert initialized["references"] == [
        {"id": "manual", "status": "pending"},
        {"id": "source-1", "status": "pending", "label": "reference.txt"},
        {"id": "source-2", "status": "pending", "label": "example.invalid"},
        {"id": "reference-text", "status": "pending"},
    ]
    state_path = runs / run_id / "state.json"
    state = json.loads(state_path.read_bytes())
    assert state["config"]["sources"][1]["path"] == str(tmp_path / "private-dir/reference.txt")
    state["sources"] = [state["config"]["sources"][0], {"id": "undeclared", "text": "private-acquired-source"}]
    state["source_failures"] = [
        {"id": "source-1", "reason": "unavailable_local", "diagnostics": "private-file-error"},
        {"id": "reference-text", "reason": "private-raw-error"},
    ]
    statuses = {"manual": "completed", "source-1": "failed", "reference-text": "failed"}
    for job in state["work"].values():
        source_id = job["inputs"]["source"]["id"]
        if source_id in statuses:
            job["status"] = statuses[source_id]
    atomic(state_path, state)

    status, detail = request(port, "GET", f"/api/domain/{run_id}")
    assert status == 200
    assert detail["references"] == [
        {"id": "manual", "status": "loaded"},
        {"id": "source-1", "status": "failed", "label": "reference.txt", "reason": "unavailable_local",
         "retryable": True, "replaceable": True},
        {"id": "source-2", "status": "pending", "label": "example.invalid"},
        {"id": "reference-text", "status": "failed", "retryable": True, "replaceable": True},
    ]
    assert "private-" not in json.dumps(detail)
    public_runs = request(port, "GET", "/api/domain")[1]["runs"]
    assert len(public_runs) == 1
    assert "references" not in public_runs[0]


def test_domain_add_reference_updates_the_idle_run_without_replacing_inputs(console, configuration):
    port, runs = console
    initialized = initialize(port, configuration)
    run_id = initialized["id"]
    path = f"/api/domain/{run_id}"
    state_path = runs / run_id / "state.json"
    before = json.loads(state_path.read_bytes())
    assert initialized["can_add_reference"] is True
    assert request(port, "POST", path + "/add-reference", {"source": {"path": "fixture", "text": "invalid"}})[0] == 400
    reference = "private new reference fixture"
    status, submitted = request(port, "POST", path + "/add-reference", {"source": {"text": reference}})
    assert status == 202, submitted
    after = wait_for_idle(port, run_id)
    state = json.loads(state_path.read_bytes())
    added, = state["added_references"]
    assert added["text"] == reference
    assert after["command"]["status"] == "completed"
    assert after["references"] == [{"id": "manual", "status": "pending"}, {"id": added["id"], "status": "loaded"}]
    job = next(job for job in state["work"].values() if job["inputs"].get("source") == added)
    assert job["status"] == "completed"
    assert state["stage"] == before["stage"] and state["main_session"] == before["main_session"]
    assert not (runs / run_id / "jobs" / "main").exists()
    assert after["summary"]["source_count"] == 2
    assert request(port, "GET", path + "/summary")[1]["summary"]["source_count"] == 2
    assert request(port, "GET", path + "/prompt")[1]["prompt"] == before["config"]["goal"]
    assert state["config"] == before["config"]
    assert state["dataset"] == before["dataset"]
    assert reference not in json.dumps(after)


def test_domain_replace_failed_reference_at_paused_build_boundary(console, configuration):
    from harnessgrad.customization.workflow.runs import Workflow
    from harnessgrad.customization.workflow.store import Store

    port, runs = console
    run_id = initialize(port, configuration)['id']
    run = runs / run_id
    store = Store(run)
    state = store.read()
    original, = state['work'].values()
    original['status'] = 'failed'
    state.update(stage='build', awaiting='build', source_failures=[{'id': 'manual', 'reason': 'unavailable_local'}])
    build = Workflow(run).jobs.queue(state, 'build', {'task': 'Continue when the reference is available.'}, parent='main')
    build['status'] = 'paused'
    state['pending'] = {'id': build['id'], 'kind': 'build'}
    store.save(state)
    path = f'/api/domain/{run_id}'
    replacement = {'source_id': 'manual', 'replacement': {'text': 'Synthetic replacement reference.'}}
    assert request(port, 'POST', path + '/retry-reference', replacement)[0] == 409

    store.request_pause()
    status, detail = request(port, 'GET', path)
    assert status == 200 and detail['references'] == [
        {'id': 'manual', 'status': 'failed', 'reason': 'unavailable_local', 'retryable': True, 'replaceable': True}]
    status, submitted = request(port, 'POST', path + '/retry-reference', replacement)
    assert status == 202, submitted
    after = wait_for_idle(port, run_id)
    updated = store.read()
    assert after['references'] == [{'id': 'manual', 'status': 'loaded'}]
    assert after['command']['status'] == 'paused'
    assert after['stage'] == 'build' and updated['pending']['id'] == build['id']
    completed, = [job for job in updated['work'].values() if job['status'] == 'completed']
    assert completed['inputs']['source'] == {'id': 'manual', 'text': replacement['replacement']['text']}
    assert updated['work'][build['id']] == build
    assert store.pause_requested()
    assert updated['config'] == state['config'] and updated['dataset'] == state['dataset']


def test_cli_uses_console_lease_but_can_request_a_pause_and_add_at_checkpoint(console, configuration, capsys):
    import fcntl

    from harnessgrad.customization.workflow.store import Store
    from harnessgrad.entrypoints.domain_customization import main

    port, runs = console
    run = runs / initialize(port, configuration)['id']
    options = ['--run-dir', str(run)]
    add = ['add-reference', *options, '--id', 'added-from-cli', '--text', 'Synthetic tide reference.']
    with (run / 'jobs' / '.console' / 'controller.lock').open('rb') as controller:
        fcntl.flock(controller, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert main(add) == 1
        assert 'another controller is active' in capsys.readouterr().err
        assert main(['pause', *options]) == 0
    store = Store(run)
    assert store.pause_requested()
    assert main(add) == 0
    assert store.pause_requested()
    assert store.read()['added_references'] == [{'id': 'added-from-cli', 'text': 'Synthetic tide reference.'}]
    assert any(row['id'] == 'added-from-cli' for row in store.read()['sources'])
    capsys.readouterr()
    assert main(['add-reference', *options, '--id', 'missing', '--path', str(run / 'missing.txt')]) == 1
    failure, = json.loads(capsys.readouterr().out)['source_failures']
    assert failure['id'] == 'missing' and failure['error']
    assert main(['retry-reference', *options, '--id', 'missing', '--text', 'Corrected source.']) == 0
    assert not json.loads(capsys.readouterr().out).get('source_failures')
    assert store.pause_requested() and not (run / 'jobs' / 'main').exists()


def test_console_hides_pre_pi_runs_without_changing_their_files(console, configuration):
    port, runs = console
    run_id = initialize(port, configuration)['id']
    run = runs / run_id
    path = f'/api/domain/{run_id}'
    state_path = run / 'state.json'
    state = json.loads(state_path.read_bytes())
    for key in ('runner', 'pi', 'work', 'operations', 'main_session'):
        state.pop(key)
    state['stage'] = 'build'
    state['data_plan'] = {'counts': {'train': 6, 'validation': 5}}
    atomic(state_path, state)
    saved = state_path.read_bytes()
    receipt_path = run / 'jobs' / '.console' / 'command.json'
    receipt = json.loads(receipt_path.read_bytes())
    receipt.pop('runner')
    receipt.pop('web_search', None)
    receipt['native_web_search'] = 'matched'
    atomic(receipt_path, receipt)
    old_receipt = receipt_path.read_bytes()
    old_uninitialized = runs / ('8' * 32) / 'jobs' / '.console'
    atomic(old_uninitialized / 'command.json', {'action': 'run', 'status': 'failed', 'web_search': True})
    (old_uninitialized / 'controller.lock').touch()
    assert request(port, 'GET', '/api/domain/' + ('8' * 32))[0] == 404
    assert request(port, 'GET', '/api/domain') == (200, {'runs': []})
    for suffix in ('', '/summary', '/prompt', '/activity', '/records?section=tasks&page=1',
                   '/records?section=overview&id=config', '/plugin-bundle'):
        status, outcome = request(port, 'GET', path + suffix)
        assert (status, outcome['error']) == (404, 'domain-run-not-found'), suffix
    for suffix, body in (('/pause', {}), ('/resume', {}), ('/rename', {'title': 'Extra'}),
                         ('/add-reference', {'source': {'text': 'Extra'}})):
        status, outcome = request(port, 'POST', path + suffix, body)
        assert (status, outcome['error']) == (404, 'domain-run-not-found'), suffix
    assert state_path.read_bytes() == saved
    assert receipt_path.read_bytes() == old_receipt


def test_frozen_domain_bundle_download_tracks_missing_files_and_can_retry(
        console, configuration, tmp_path, unit_check_library, monkeypatch):
    from harnessgrad.customization.workflow.plugin_delivery import publish

    port, runs = console
    ref = "unit-check@1.0.0"
    manifest = tmp_path / "my-harness" / "harness.json"
    atomic(manifest, json.loads(manifest.read_bytes()) | {
        "plugin_capabilities": {"skill": {"format": "agent-skills", "directory": "skills"}},
    })
    configuration["config"]["plugins"] = {"library": str(unit_check_library), "available": [ref], "install": [ref]}
    initialized = initialize(port, configuration)
    assert initialized["command"]["status"] == "completed", initialized
    run_id = initialized["id"]
    run = runs / run_id
    url = f"/api/domain/{run_id}"
    download = url + "/plugin-bundle"
    assert request(port, "GET", download)[0] == 409
    assert "plugin_bundle" not in request(port, "GET", url)[1]

    state_file = run / "state.json"
    state = json.loads(state_file.read_bytes())
    state["stage"] = "frozen"
    state["plugin_bundle"] = publish(run, state)
    atomic(state_file, state)
    atomic(run / "delivery.json", {
        "status": "frozen", "current": state["current"], "plugin_bundle": state["plugin_bundle"],
        "stop_basis": "no_supported_plan", "reason": "private-model-prose",
        "completion": {"candidate_sha256": state["current"]["sha256"], "target": 0.9, "target_met": False},
    })
    delivery = run / "delivery"
    lock = delivery / "plugin-bundle.json"
    (delivery / "operator-notes.txt").write_text("private notes", encoding="utf-8")
    relative_zip = json.loads(lock.read_bytes())["plugins"][0]["archive"]
    plugin_zip = delivery / relative_zip
    expected_zip = plugin_zip.read_bytes()
    detail = request(port, "GET", url)[1]
    assert detail["plugin_bundle"] == {"status": "ready"}
    assert detail["frozen_outcome"] == {
        "stop_basis": "no_supported_plan", "target": 0.9, "target_met": False,
        "base_harness": state["base_harness"],
        "plugin_changes": {"added": [ref], "modified": [], "removed": []},
    }
    assert "private-model-prose" not in json.dumps(detail)
    assert "plugin_bundle" not in request(port, "GET", "/api/domain")[1]["runs"][0]
    assert "frozen_outcome" not in request(port, "GET", "/api/domain")[1]["runs"][0]

    connection = HTTPConnection("127.0.0.1", port, timeout=5)
    try:
        connection.request("GET", download)
        response = connection.getresponse()
        assert response.status == 200
        assert response.getheader("Content-Type") == "application/zip"
        assert response.getheader("Content-Disposition") == f'attachment; filename="harnessgrad-plugins-{run_id}.zip"'
        assert response.getheader("Cache-Control") == "no-store"
        with ZipFile(BytesIO(response.read())) as bundle:
            assert bundle.namelist() == ["plugin-bundle.json", relative_zip]
            assert bundle.read("plugin-bundle.json") == lock.read_bytes()
            assert bundle.read(relative_zip) == expected_zip
    finally:
        connection.close()

    wrong_package = BytesIO()
    with ZipFile(wrong_package, "w") as wrong:
        wrong.writestr("SKILL.md", "---\nname: unit-check\ndescription: A different skill\n---\nReplacement body.\n")
    for bad_bytes in (b"nonempty damaged ZIP", wrong_package.getvalue()):
        plugin_zip.write_bytes(bad_bytes)
        assert request(port, "GET", url)[1]["plugin_bundle"] == {"status": "ready"}
        status, error = request(port, "GET", download)
        assert status == 409 and error["error"] == "domain-plugin-bundle-unavailable"
        assert request(port, "GET", url)[1]["plugin_bundle"] == {
            "status": "package_unavailable", "ref": ref, "reason": "archive_invalid",
        }
        status, repaired = request(port, "POST", url + "/resume", {})
        assert status == 200 and repaired["plugin_bundle"] == {"status": "ready"}
        assert plugin_zip.read_bytes() == expected_zip

    plugin_zip.unlink()
    assert request(port, "GET", url)[1]["plugin_bundle"] == {"status": "package_unavailable", "ref": ref}
    status, error = request(port, "GET", download)
    assert status == 409 and error["error"] == "domain-plugin-bundle-unavailable"
    assert str(plugin_zip) not in json.dumps(error)

    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(tmp_path / "missing.env"))
    status, repaired = request(port, "POST", url + "/resume", {})
    assert status == 200, repaired
    assert repaired["active"] is False
    assert repaired["plugin_bundle"] == {"status": "ready"}
    assert plugin_zip.read_bytes() == expected_zip

    plugin_zip.unlink()
    plugin_zip.symlink_to(state_file)
    assert request(port, "GET", download)[0] == 409
    assert request(port, "GET", download + "?path=state.json")[0] == 400


def test_domain_reports_plan_revisions_without_implying_a_fixed_question_count(console, configuration):
    port, runs = console
    configuration["config"]["data"] = {}
    assert_preview(port, configuration)
    detail = initialize(port, configuration)
    assert detail["summary"] == {"source_count": 1, "questions": None, "trials": 1}
    assert detail["insights"]["plan_revision"] is None
    assert detail["data_counts"] == {"train": 0, "validation": 0}

    run_id = detail["id"]
    path = f"/api/domain/{run_id}"
    state_path = runs / run_id / "state.json"
    state = json.loads(state_path.read_bytes())
    state.update(stage="plan", awaiting="plan", pending={"id": "a" * 32, "kind": "agent"})
    atomic(state_path, state)
    status, planning = request(port, "GET", path)
    assert status == 200
    assert planning["stage"] == "plan"
    assert planning["job"] == {"operation": "plan", "completed": None, "total": None}
    job_dir = state_path.parent / "jobs" / state["pending"]["id"]
    started_at = 1_700_000_000.25
    atomic(job_dir / "started.json", {"at": started_at, "process": "private-process-fixture"})
    atomic(job_dir / "progress.json", {"completed": 1, "total": 2})
    job = {"operation": "plan", "completed": 1, "total": 2, "started_at": started_at}
    assert request(port, "GET", path)[1]["job"] == job
    assert request(port, "GET", path + "/summary")[1]["job"] == job

    plan = {"revision": 1, "coverage": ["private-capability"], "difficulty": "private-difficulty"}
    state.update(stage="build", awaiting=None, pending=None, case_plans=[plan])
    atomic(state_path, state)
    status, planned = request(port, "GET", path)
    assert status == 200
    assert planned["summary"]["questions"] is None
    assert planned["insights"]["plan_revision"] == 1
    assert planned["data_counts"] == {"train": 0, "validation": 0}
    status, listing = request(port, "GET", "/api/domain")
    assert status == 200
    assert request(port, "GET", path + "/summary")[1]["insights"]["plan_revision"] == 1
    assert "private-" not in json.dumps([planned, listing])


def test_domain_actions_validate_and_preserve_the_controller_lease(console, configuration):
    import fcntl

    port, runs = console
    configuration["title"] = "  Domain fixture  "
    initialized = initialize(port, configuration)
    assert initialized["title"] == "Domain fixture"
    run_id = initialized["id"]
    path = f"/api/domain/{run_id}"
    run_root = runs / run_id
    state_path = run_root / "state.json"
    before = state_path.read_bytes()

    assert request(port, "POST", path + "/test",
                   {"dataset": str(runs.parent / "does-not-exist.json")}) == (404, {"error": "unknown endpoint"})
    assert request(port, "POST", path + "/resume", {"dataset": "not-an-option"})[0] == 400
    assert request(port, "POST", path + "/step", {"recovery_note": "not-an-option"})[0] == 404
    for invalid in (None, "   ", "Two\nlines", "a" * 81):
        status, error = request(port, "POST", path + "/rename", {"title": invalid})
        assert (status, error["error"], error["field"]) == (400, "bad-domain-title", "title")
    with (run_root / "jobs" / ".console" / "controller.lock").open("rb") as controller:
        fcntl.flock(controller, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert request(port, "GET", path)[1]["active"]
        status, busy = request(port, "POST", path + "/resume", {})
        assert status == 409 and busy["error"] == "domain-run-active"
        status, renamed = request(port, "POST", path + "/rename", {"title": "  修订运行标题  "})
        assert status == 200 and renamed["active"]
        assert renamed["title"] == "修订运行标题"
        assert request(port, "GET", "/api/domain")[1]["runs"][0]["title"] == renamed["title"]

    assert state_path.read_bytes() == before

    status, denied = request(port, "POST", path + "/step", {})
    assert (status, denied["error"]) == (404, "unknown endpoint")
    assert state_path.read_bytes() == before


@pytest.mark.parametrize(
    "method,path,raw,headers,expected",
    [
        ("GET", "/api/domain?other=1", None, {}, 400),
        ("POST", "/api/domain", b'{}', {"Origin": "https://foreign.invalid"}, 403),
        ("POST", "/api/domain/preview", b'{}', {"Origin": "https://foreign.invalid"}, 403),
        ("POST", "/api/domain", b'{}', {"Host": "foreign.invalid"}, 400),
        ("POST", "/api/domain", b'{}', {"Content-Type": "text/plain"}, 415),
        ("GET", "/api/domain/f123456789abcdef0123456789abcdef", None, {}, 404),
        ("GET", "/api/domain/%2E%2E", None, {}, 404),
    ],
)
def test_invalid_domain_http_requests_do_not_create_state(console, method, path, raw, headers, expected):
    port, runs = console
    status, payload = request(port, method, path, raw=raw, headers=headers)
    assert status == expected, payload
    assert not runs.exists() or not any(runs.iterdir())


def test_duplicate_keys_are_rejected_in_an_otherwise_valid_domain_configuration(console, configuration):
    port, runs = console
    raw = json.dumps(configuration).replace('"min_gain": 0', '"min_gain": 1, "min_gain": 0')
    assert request(port, "POST", "/api/domain", raw=raw.encode()) == (400, {"error": "bad-json"})
    assert not runs.exists() or not any(runs.iterdir())
