"""Offline, synthetic credential-binding and loopback HTTP regressions."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import http.client
import importlib.util
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[2]
SAVED = "https://saved.invalid/v1"
OTHER = "https://other.invalid/v1"


@pytest.fixture
def console(tmp_path, monkeypatch):
    spec = importlib.util.spec_from_file_location("credential_binding_console", ROOT / "console/server.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    monkeypatch.setattr(module, "SETTINGS", tmp_path / "settings.json")
    monkeypatch.setattr(module, "LLM_CONFIG", tmp_path / "missing.json")
    for key in ("HG_CONSOLE_TASK_BASE_URL", "HG_CONSOLE_TASK_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    module.save_settings({side: {"base_url": SAVED, "api_key": f"saved-{side}"} for side in ("task", "meta")})
    return module


def form(**kwargs):
    return {"dataset": "demo", "harness": "loop", "task_model": "synthetic",
            "improver": "authored-cli", "improver_model": "editor", "rounds": 1,
            "jobs": 1, "trials": 1, **kwargs}


def test_launch_env_binds_saved_solver_key_to_exact_saved_url(console):
    def env(url, key=""):
        return console.launch_env(form(task_base_url=url, task_api_key=key))

    assert env(SAVED)["HG_AGENT_API_KEY"] == "saved-task"
    assert env(OTHER)["HG_AGENT_BASE_URL"] == OTHER
    assert env(OTHER)["HG_AGENT_API_KEY"] == ""
    assert env(OTHER, "explicit-key")["HG_AGENT_API_KEY"] == "explicit-key"
    assert env(SAVED + "/")["HG_AGENT_API_KEY"] == ""


def test_launch_env_defaults_task_but_mock_clears_task_credentials(console):
    assert console.launch_env(form())["HG_AGENT_API_KEY"] == "saved-task"
    env = console.launch_env(form(task_backend="mock", task_model="mock", task_api_key="explicit"))
    assert env["HG_AGENT_BASE_URL"] == env["HG_AGENT_API_KEY"] == ""
    assert "HG_METHOD_API_KEY" not in env


@pytest.fixture
def ready(console, tmp_path, monkeypatch):
    driver = tmp_path / "driver.py"
    driver.write_text("# synthetic\n")
    runs = tmp_path / "runs"
    budget = tmp_path / "budget"
    runs.mkdir()
    budget.mkdir()
    for name, value in {"DRIVER": driver, "RUNS": runs, "BUDGET_DIR": budget,
                        "BUDGET_CAPACITY": "1"}.items():
        monkeypatch.setattr(console, name, value)
    monkeypatch.setattr(console, "python_supported", lambda: True)
    monkeypatch.setattr(console, "sandbox_supported", lambda: SimpleNamespace(ok=True, detail="fixture"))
    monkeypatch.setattr(console, "loop_runtime_preflight", lambda: (200, {}))
    monkeypatch.setattr(console, "adapters", lambda: [{"name": "demo"}])
    monkeypatch.setattr(console, "base_harnesses", lambda: ["loop"])
    monkeypatch.setattr(console, "improvers", lambda: [{"name": "authored-cli", "kind": "cli", "model": ""}])
    return console


def test_guard_pending_solver_key_is_preview_only(ready):
    launch = form(task_base_url=OTHER)
    assert ready.guard_launch(launch)[1]["error"] == "no-task-key"
    assert ready.guard_launch(launch, preview_meta_key_pending=True)[1]["error"] == "no-task-key"
    assert ready.guard_launch(launch, preview_key_pending=True) == (200, {})


def test_preview_flags_never_reveal_keys_and_post_guard_rechecks(ready):
    launch = form(task_base_url=OTHER, task_api_key="supplied-secret", task_key_present="true")
    payload = ready.launch_preview(launch)
    assert payload["preflight"]["ok"] is True
    assert "task_api_key" not in payload["form"]
    assert "supplied-secret" not in repr(payload)
    assert "saved-task" not in repr(payload) and "saved-meta" not in repr(payload)
    del launch["task_api_key"]
    assert ready.guard_launch(launch)[1]["error"] == "no-task-key"
    launch["task_key_present"] = "false"
    assert ready.launch_preview(launch)["preflight"]["error"] == "no-task-key"


@pytest.mark.parametrize("side", ["task", "meta", "assistant"])
def test_settings_reject_changed_url_without_replacement_atomically(console, side):
    console.save_settings({side: {"base_url": SAVED, "model": "old-model", "api_key": "old-secret"}})
    before = console.SETTINGS.read_bytes()
    with pytest.raises(ValueError, match="explicit API key"):
        console.save_settings({side: {"base_url": OTHER, "api_key": ""}})
    assert console.SETTINGS.read_bytes() == before
    console.save_settings({side: {"base_url": SAVED, "api_key": "", "model": "new-model"}})
    assert console.load_settings()[side]["api_key"] == "old-secret"
    console.save_settings({side: {"base_url": OTHER, "api_key": "replacement"}})
    assert console.load_settings()[side]["api_key"] == "replacement"
    assert console.load_settings()[side]["base_url"] == OTHER


def test_unrelated_settings_never_persist_environment_task_credentials(console, tmp_path, monkeypatch):
    monkeypatch.setattr(console, "SETTINGS", tmp_path / "environment-task.json")
    monkeypatch.setenv("HG_CONSOLE_TASK_BASE_URL", SAVED)
    monkeypatch.setenv("HG_CONSOLE_TASK_API_KEY", "environment-task-fixture")
    assert console.load_settings()["task"]["api_key"] == "environment-task-fixture"

    console.save_settings({"assistant": {"model": "assistant-fixture"}})
    console.save_settings({"task": {"model": "task-fixture"}})
    persisted = console.SETTINGS.read_text()
    assert "environment-task-fixture" not in persisted and SAVED not in persisted
    assert json.loads(persisted)["task"]["model"] == "task-fixture"

    monkeypatch.setenv("HG_CONSOLE_TASK_API_KEY", "rotated-task-fixture")
    assert console.load_settings()["task"]["api_key"] == "rotated-task-fixture"
    with pytest.raises(ValueError, match="explicit API key"):
        console.save_settings({"task": {"base_url": OTHER}})
    assert console.SETTINGS.read_text() == persisted

    console.save_settings({"task": {"base_url": OTHER, "api_key": "explicit-task-fixture"}})
    assert json.loads(console.SETTINGS.read_text())["task"]["api_key"] == "explicit-task-fixture"
    assert console.load_settings()["task"]["api_key"] == "explicit-task-fixture"


@pytest.fixture
def http_console(console, monkeypatch):
    calls = []
    monkeypatch.setattr(console, "probe_endpoint", lambda url, key: calls.append((url, key)) or {"ok": True})
    server = console.ConsoleServer(("127.0.0.1", 0), console.Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server, calls
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def request(server, method, path, payload=None):
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
    try:
        body = json.dumps(payload).encode() if payload is not None else None
        headers = {"Content-Type": "application/json"} if body is not None else {}
        conn.request(method, path, body, headers)
        response = conn.getresponse()
        return response.status, json.loads(response.read())
    finally:
        conn.close()


def post(server, path, payload):
    return request(server, "POST", path, payload)


@pytest.mark.parametrize("side", ["task", "meta", "assistant"])
def test_http_settings_errors_and_explicit_probe(http_console, console, side):
    server, calls = http_console
    console.save_settings({side: {"base_url": SAVED, "model": "old-model", "api_key": "old-secret"}})
    status, result = post(server, "/api/settings", {side: {"base_url": OTHER}})
    assert status == 400 and result["error"] == "settings-key-required"
    assert console.load_settings()[side]["base_url"] == SAVED
    status, result = post(server, "/api/settings/test", {"side": side, "base_url": OTHER})
    assert status == 400 and result["error"] == "api-key-required-for-different-base-url"
    assert not calls
    status, result = post(server, "/api/settings/test", {"side": side, "base_url": OTHER, "api_key": "new-secret"})
    assert status == 200 and result["ok"] and calls == [(OTHER, "new-secret")]
    assert "new-secret" not in repr(result)
    status, result = post(server, "/api/settings/test", {"side": side})
    assert status == 200 and result["ok"] and calls[-1] == (SAVED, "old-secret")
    assert "old-secret" not in repr(result)


def test_retired_settings_are_ignored_on_read_and_rejected_on_write_and_probe(http_console, console):
    server, calls = http_console
    obsolete = ("customization", "domain_actor", "domain_judge", "domain_judge_review",
                "customization_web_search", "customization_web_proxy")
    profile = {"base_url": OTHER, "model": "obsolete-model", "api_key": "obsolete-secret"}
    saved = json.loads(console.SETTINGS.read_text())
    console.SETTINGS.write_text(json.dumps({**saved, **dict.fromkeys(obsolete, profile)}))
    before = console.SETTINGS.read_bytes()
    status, view = request(server, "GET", "/api/settings")
    assert status == 200 and set(view) == {"task", "meta", "assistant"}
    assert "obsolete-" not in repr(view)
    for side in obsolete:
        status, failure = post(server, "/api/settings", {"task": {"model": "unexpected"}, side: profile})
        assert status == 400 and failure["error"] == "unknown-side"
        assert "obsolete-secret" not in repr(failure)
        assert post(server, "/api/settings/test", {"side": side}) == (400, {"error": "unknown-side"})
    assert not calls
    assert console.SETTINGS.read_bytes() == before
    status, _ = post(server, "/api/settings", {"assistant": {"model": "current"}})
    assert status == 200
    saved["assistant"]["model"] = "current"
    assert json.loads(console.SETTINGS.read_text()) == saved


@pytest.mark.parametrize("path", ["/api/paas/v4", "/compatible-mode/v1/", "/v1;private", "/private-path/v1"])
def test_assistant_endpoint_paths_stay_redacted_after_partial_updates(http_console, console, path):
    server, _ = http_console
    profile = {"base_url": "https://assistant.invalid" + path, "model": "fixture", "api_key": "fixture-key"}
    for update in (profile, {"base_url": "", "model": "changed", "api_key": ""}):
        status, reply = post(server, "/api/settings", {"assistant": update})
        assert status == 200
        assert reply["assistant"]["base_url"] == "" and reply["assistant"]["base_url_redacted"]
        assert reply["assistant"]["model"] == update["model"] and reply["assistant"]["api_key_set"]
    assert console.load_settings()["assistant"] == {**profile, "model": "changed"}


def test_concurrent_settings_requests_keep_both_model_cards(http_console, console, monkeypatch):
    server, _ = http_console
    first_read = threading.Event()
    second_request = threading.Event()
    second_merge = threading.Event()
    release_first = threading.Event()
    original_merge = console.console_settings.SettingsStore._merge
    original_save = console.save_settings

    def merge(store, payload, current):
        if "assistant" in payload:
            first_read.set()
            assert release_first.wait(3)
        else:
            second_merge.set()
        return original_merge(store, payload, current)

    def save(payload):
        if "task" in payload:
            second_request.set()
        return original_save(payload)

    monkeypatch.setattr(console.console_settings.SettingsStore, "_merge", merge)
    monkeypatch.setattr(console, "save_settings", save)
    with ThreadPoolExecutor(max_workers=2) as workers:
        assistant = workers.submit(request, server, "POST", "/api/settings", {"assistant": {"model": "assistant-fixture"}})
        try:
            assert first_read.wait(3)
            task = workers.submit(request, server, "POST", "/api/settings", {
                "task": {"base_url": SAVED, "model": "task-fixture", "api_key": "task-secret"},
            })
            assert second_request.wait(3)
            assert not second_merge.wait(0.1)
        finally:
            release_first.set()
        assert assistant.result()[0] == task.result()[0] == 200
    saved = console.load_settings()
    assert second_merge.is_set()
    assert saved["assistant"]["model"] == "assistant-fixture"
    assert saved["task"]["model"] == "task-fixture"
