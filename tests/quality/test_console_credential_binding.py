"""Offline, synthetic credential-binding and loopback HTTP regressions."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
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


@pytest.mark.parametrize("side", ["task", "meta", "assistant", "customization", "domain_actor", "domain_judge",
                                "domain_judge_review"])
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


@pytest.mark.parametrize("side", ["task", "meta"])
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


@pytest.fixture
def model_endpoint():
    calls = []
    reply = {
        "status": 200,
        "content_type": "application/json",
        "body": b'{"choices":[{"message":{"content":"{\\"ok\\":true}"}}]}',
    }

    class ModelEndpoint(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append((self.path, self.headers["Authorization"], self.headers["Accept"], body))
            self.send_response(reply["status"])
            self.send_header("Content-Type", reply["content_type"])
            self.send_header("Content-Length", str(len(reply["body"])))
            self.end_headers()
            self.wfile.write(reply["body"])

    server = ThreadingHTTPServer(("127.0.0.1", 0), ModelEndpoint)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}/v1", calls, reply
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_manual_customization_probe_uses_effective_profile_and_draft_model(
        http_console, console, model_endpoint, tmp_path, monkeypatch):
    server, legacy_probes = http_console
    endpoint, calls, _ = model_endpoint
    env_file = tmp_path / ".env"
    env_file.write_text(
        f"HG_CUSTOMIZATION_BASE_URL={endpoint}\nHG_CUSTOMIZATION_API_KEY=operator-secret\n"
        "HG_CUSTOMIZATION_MODEL=operator-model\nHG_CUSTOMIZATION_RESPONSE_FORMAT=json_object\n"
        "HG_CUSTOMIZATION_THINKING=disabled\n")
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))
    status, denied = post(server, "/api/settings/test", {"side": "customization", "base_url": OTHER})
    assert status == 400 and denied["error"] == "api-key-required-for-different-base-url"
    assert not calls

    status, result = post(server, "/api/settings/test", {"side": "customization", "model": "draft-model"})
    assert status == 200 and result == {
        "ok": True, "protocol": "chat_completions", "native_web_search": "unavailable",
    }
    assert not legacy_probes
    assert len(calls) == 1
    path, auth, _, body = calls[0]
    assert (path, auth, body["model"]) == ("/v1/chat/completions", "Bearer operator-secret", "draft-model")
    assert body["response_format"] == {"type": "json_object"}
    assert body["thinking"] == {"type": "disabled"}
    assert "tools" not in body
    status, result = post(server, "/api/settings/test", {"side": "customization", "model": ""})
    assert status == 200 and result["ok"]
    assert len(calls) == 2 and calls[1][3]["model"] == "operator-model"
    console.save_settings({"customization": {"base_url": endpoint, "model": "saved-model", "api_key": "saved-key"}})
    status, result = post(server, "/api/settings/test", {"side": "customization"})
    assert status == 200 and result["ok"] and len(calls) == 3
    assert (calls[2][1], calls[2][3]["model"]) == ("Bearer saved-key", "saved-model")


@pytest.mark.parametrize(("status", "code"), [
    (401, "authentication"), (404, "model_unavailable"), (405, "unsupported_protocol"),
    (429, "rate_limited"), (503, "unreachable"),
])
def test_manual_model_probe_reports_provider_error_without_retry(
        http_console, model_endpoint, status, code):
    server, legacy_probes = http_console
    endpoint, calls, reply = model_endpoint
    reply.update(status=status, body=b'{"error":{"message":"provider-private"}}')
    returned, result = post(server, "/api/settings/test", {
        "side": "customization", "base_url": endpoint, "model": "fixture", "api_key": "transient-private",
    })
    assert returned == 200 and result == {
        "ok": False, "protocol": "chat_completions", "code": code, "native_web_search": "unavailable",
    }
    assert len(calls) == 1 and not legacy_probes


@pytest.mark.parametrize('dedicated_actor', [False, True])
def test_codex_model_test_runs_prepared_harness_with_effective_profile(
        http_console, console, tmp_path, monkeypatch, dedicated_actor):
    from harnessgrad.customization.workflow import actor_preflight

    server, legacy_probes = http_console
    endpoint = 'https://actor.invalid/v1'
    prepared = tmp_path / 'prepared-codex'
    prepared.mkdir()
    (prepared / 'harness.json').write_text(json.dumps({
        'external_adapter': 'codex', 'version': '0.6.0', '_codex_runtime': {'version': 'codex-cli 0.174.0'},
    }))
    selections, calls = [], []
    probe_reply = {'ok': True, 'protocol': 'responses'}

    def installed(name, env):
        assert name == 'codex'
        selections.append(env['HG_AGENT_MODEL'])
        return prepared

    def probe(harness, env, *, platform, network='none', timeout):
        assert Path(harness) == prepared and platform == console.PLATFORM_ROOT and network == 'none' and timeout == 12
        assert env['HG_AGENT_BACKEND'] == 'openai' and env['HG_CUSTOMIZATION_MODEL'] == 'gpt-4.1'
        assert not any(name.startswith('HG_CUSTOMIZATION_ACTOR_') for name in env)
        calls.append((env['HG_AGENT_BASE_URL'], env['HG_AGENT_MODEL'], env['HG_AGENT_API_KEY']))
        return dict(probe_reply)

    monkeypatch.setattr(console, '_domain_installed_source', installed)
    monkeypatch.setattr(actor_preflight, 'probe_harness', probe)
    env_file = tmp_path / ".env"
    actor = (f"HG_CUSTOMIZATION_ACTOR_BASE_URL={endpoint}\nHG_CUSTOMIZATION_ACTOR_API_KEY=actor-secret\n"
             "HG_CUSTOMIZATION_ACTOR_MODEL=codex-actor\nHG_AGENT_BACKEND=mock\nHG_AGENT_MODEL=shared-actor\n"
             f"HG_AGENT_BASE_URL={endpoint}\nHG_AGENT_API_KEY=shared-secret\n" if dedicated_actor else
             f"HG_AGENT_BASE_URL={endpoint}\nHG_AGENT_API_KEY=actor-secret\n"
             "HG_AGENT_BACKEND=openai\nHG_AGENT_MODEL=codex-actor\n")
    env_file.write_text(actor +
        "HG_CUSTOMIZATION_BASE_URL=https://api.openai.com/v1\n"
        "HG_CUSTOMIZATION_MODEL=gpt-4.1\nHG_CUSTOMIZATION_API_KEY=workflow-secret\n")
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))
    status, settings = request(server, "GET", "/api/settings")
    assert status == 200 and settings["domain_models"] == {
        "native_web_search": "matched", "actor": {"model": "codex-actor", "ready": True, "source": "server"},
        "workflow": {"model": "gpt-4.1", "ready": True, "source": "server"},
        "judge": {"model": "gpt-4.1", "ready": True, "source": "inherited"},
        "judge_review": {"model": "gpt-4.1", "ready": True, "source": "inherited"},
    }
    assert not calls
    status, result = post(server, "/api/settings/test", {"side": "domain_actor", "base_url": OTHER})
    assert status == 400 and result["error"] == "api-key-required-for-different-base-url" and not calls
    status, result = post(server, "/api/settings/test", {"side": "domain_actor"})
    installation = {'version': '0.174.0', 'adapter_version': '0.6.0'}
    assert status == 200 and result == {"ok": True, "protocol": "responses", 'installation': installation}
    assert len(calls) == 1 and not legacy_probes
    assert calls == [(endpoint, 'codex-actor', 'actor-secret')]
    probe_reply.update(ok=False, code='model_unavailable', status=404)
    status, result = post(server, "/api/settings/test", {"side": "domain_actor"})
    assert status == 200 and result == {**probe_reply, 'installation': installation} and 'actor-secret' not in repr(result)
    assert len(calls) == 2
    probe_reply.clear()
    probe_reply.update(ok=True, protocol='responses')
    status, result = post(server, "/api/settings/test", {
        "side": "domain_actor", "mode": "custom", "base_url": endpoint, "model": "draft-actor", "api_key": "draft-key",
    })
    assert status == 200 and result == {"ok": True, "protocol": "responses", 'installation': installation}
    assert calls[-1] == (endpoint, 'draft-actor', 'draft-key')

    if dedicated_actor:
        saved_actor = {"base_url": endpoint, "model": "saved-actor", "api_key": "saved-actor-key"}
        status, settings = post(server, "/api/settings", {"domain_actor": saved_actor})
        assert status == 200 and settings["domain_models"]["actor"] == {
            "model": "saved-actor", "ready": True, "source": "saved",
        }
        status, result = post(server, "/api/settings/test", {"side": "domain_actor"})
        assert status == 200 and result == {"ok": True, "protocol": "responses", 'installation': installation}
        assert calls[-1] == (endpoint, 'saved-actor', 'saved-actor-key')
        status, result = post(server, "/api/settings/test", {"side": "domain_actor", "mode": "server"})
        assert status == 200 and result == {"ok": True, "protocol": "responses", 'installation': installation}
        assert calls[-1] == (endpoint, 'codex-actor', 'actor-secret')
    assert selections == [model for _, model, _ in calls]


def test_incomplete_dedicated_actor_profile_cannot_use_shared_key(
        http_console, model_endpoint, tmp_path, monkeypatch):
    server, _ = http_console
    endpoint, calls, _ = model_endpoint
    env_file = tmp_path / ".env"
    env_file.write_text(
        "HG_AGENT_BACKEND=openai\nHG_AGENT_MODEL=shared\nHG_AGENT_API_KEY=shared-secret\n"
        f"HG_AGENT_BASE_URL={endpoint}\nHG_CUSTOMIZATION_ACTOR_BASE_URL={endpoint}\n"
        "HG_CUSTOMIZATION_ACTOR_MODEL=dedicated\nHG_CUSTOMIZATION_ACTOR_API_KEY=\n"
    )
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))
    status, settings = request(server, "GET", "/api/settings")
    assert status == 200 and settings["domain_models"]["actor"] == {
        "model": "dedicated", "ready": False, "source": "server",
    }
    status, result = post(server, "/api/settings/test", {"side": "domain_actor"})
    assert status == 200 and result == {"ok": False, "protocol": "responses", "code": "invalid_configuration"}
    assert not calls


def test_customization_only_saves_a_complete_profile_and_never_uses_ambient_values(
        http_console, console, monkeypatch):
    server, _ = http_console
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "https://ambient.invalid/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "ambient-model")
    monkeypatch.setenv("HG_CUSTOMIZATION_API_KEY", "ambient-key")
    expected = {"base_url": "", "base_url_set": False, "base_url_redacted": False,
                "model": "", "api_key_set": False, "mode": "server"}
    status, reply = request(server, "GET", "/api/settings")
    assert status == 200 and reply["customization"] == expected
    assert "customization" not in json.loads(console.SETTINGS.read_text())
    before = console.SETTINGS.read_bytes()
    valid = {"base_url": SAVED, "model": "domain-model", "api_key": "domain-secret"}
    for too_few_or_invalid in (
        {"model": "domain-model"}, {"base_url": SAVED, "api_key": "domain-secret"},
        {**valid, "base_url": "https://user:domain-secret@bad.invalid/v1"},
        {**valid, "base_url": "https://bad.invalid/v1?domain-secret"},
        {**valid, "api_key": "domain-secret\ninvalid"}, {**valid, "model": ["domain-model"]},
    ):
        status, reply = request(server, "POST", "/api/settings", {"customization": too_few_or_invalid})
        assert status == 400 and reply["error"] == "bad-customization-settings"
        assert "domain-secret" not in repr(reply)
        assert console.SETTINGS.read_bytes() == before

    status, reply = request(server, "POST", "/api/settings", {"customization": valid})
    assert status == 200
    assert reply["customization"] == {**expected, "base_url": SAVED, "base_url_set": True, "mode": "custom",
                                      "model": "domain-model", "api_key_set": True}
    assert "domain-secret" not in repr(reply)
    saved = json.loads(console.SETTINGS.read_text())
    assert saved["customization"] == valid
    assert "ambient-" not in repr(saved)


def test_customization_grader_roles_follow_saved_server_and_inherited_profiles(
        http_console, console, model_endpoint, tmp_path, monkeypatch):
    server, legacy = http_console
    endpoint, calls, _ = model_endpoint
    env_file = tmp_path / 'domain.env'
    prefixes = ('HG_CUSTOMIZATION_', 'HG_CUSTOMIZATION_JUDGE_', 'HG_CUSTOMIZATION_JUDGE_REVIEW_')
    models = ('workflow', 'primary', 'review')
    contents = ''.join(f'{prefix}MODEL={model}\n{prefix}BASE_URL={endpoint}\n{prefix}API_KEY=private-{model}\n'
                       for prefix, model in zip(prefixes, models, strict=True))
    env_file.write_text(contents + 'HG_CUSTOMIZATION_JUDGE_THINKING=enabled\n')
    monkeypatch.setenv('HG_CONSOLE_DOMAIN_ENV_FILE', str(env_file))

    def probe(side, expected_model, expected_key, **draft):
        status, reply = post(server, '/api/settings/test', {'side': side, **draft})
        assert (status, reply) == (200, {'ok': True, 'protocol': 'chat_completions'})
        path, bearing, _, body = calls[-1]
        assert (path, bearing, body['model']) == ('/v1/chat/completions', 'Bearer ' + expected_key, expected_model)
        return body

    review = 'domain_judge_review'
    judge = 'domain_judge'
    assert probe(judge, 'primary', 'private-primary')['thinking'] == {'type': 'enabled'}
    probe(review, 'review', 'private-review')
    probe(review, 'primary', 'private-primary', mode='inherit')
    assert 'thinking' not in probe(judge, 'workflow', 'private-workflow', mode='inherit')
    status, blocked = post(server, '/api/settings/test', {'side': review, 'base_url': OTHER})
    assert status == 400 and blocked['error'] == 'api-key-required-for-different-base-url'
    probe(review, 'draft-review', 'draft-key', base_url=endpoint, model='draft-review', api_key='draft-key')
    assert 'domain_judge' not in json.loads(console.SETTINGS.read_text())

    status, view = post(server, '/api/settings', {judge: {'mode': 'inherit'}, review: {'mode': 'inherit'}})
    assert status == 200
    assert view[judge]['mode'] == view[review]['mode'] == 'inherit'
    assert view['domain_models']['judge'] == view['domain_models']['judge_review'] == {
        'model': 'workflow', 'source': 'inherited', 'ready': True,
    }
    probe(judge, 'workflow', 'private-workflow')
    probe(review, 'workflow', 'private-workflow')
    probe(review, 'review', 'private-review', mode='server')
    profile = {'base_url': endpoint, 'model': 'saved-grader', 'api_key': 'private-saved'}
    status, view = post(server, '/api/settings', {judge: profile})
    assert status == 200 and view[judge]['mode'] == 'custom'
    assert view['domain_models']['judge']['source'] == 'saved'
    assert view['domain_models']['judge_review'] == {'model': 'saved-grader', 'source': 'inherited', 'ready': True}
    assert 'private-' not in repr(view)
    probe(judge, 'saved-grader', 'private-saved')
    probe(review, 'saved-grader', 'private-saved')
    status, view = post(server, '/api/settings', {judge: {'mode': 'server'}, review: {'mode': 'server'}})
    assert status == 200 and view[judge]['mode'] == view[review]['mode'] == 'server'
    assert view['domain_models']['judge']['model'] == 'primary'
    assert view['domain_models']['judge_review']['model'] == 'review'
    assert judge not in json.loads(console.SETTINGS.read_text())
    assert env_file.read_text() == contents + 'HG_CUSTOMIZATION_JUDGE_THINKING=enabled\n'
    assert len(calls) == 10 and not legacy


@pytest.mark.parametrize(("path", "visible"), [
    ("/api/paas/v4", True), ("/compatible-mode/v1/", True), ("/v1;private", False),
    ("/private-path/v1", False),
])
def test_only_known_customization_endpoint_paths_are_visible(http_console, path, visible):
    server, _ = http_console
    endpoint = "https://domain.invalid" + path
    profile = {"base_url": endpoint, "model": "fixture", "api_key": "fixture-key"}
    status, reply = request(server, "POST", "/api/settings", {"customization": profile, "assistant": profile})
    assert status == 200
    assert reply["customization"]["base_url"] == (endpoint if visible else "")
    assert reply["customization"]["base_url_redacted"] is not visible
    assert reply["assistant"]["base_url"] == ""
    assert reply["assistant"]["base_url_redacted"]
    status, reply = request(server, "POST", "/api/settings", {
        "customization": {"base_url": "", "model": "changed", "api_key": ""},
    })
    assert status == 200
    assert reply["customization"]["base_url"] == (endpoint if visible else "")
    assert reply["customization"]["model"] == "changed" and reply["customization"]["api_key_set"]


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
        if "customization" in payload:
            second_request.set()
        return original_save(payload)

    monkeypatch.setattr(console.console_settings.SettingsStore, "_merge", merge)
    monkeypatch.setattr(console, "save_settings", save)
    with ThreadPoolExecutor(max_workers=2) as workers:
        assistant = workers.submit(request, server, "POST", "/api/settings", {"assistant": {"model": "assistant-fixture"}})
        try:
            assert first_read.wait(3)
            customization = workers.submit(request, server, "POST", "/api/settings", {
                "customization": {"base_url": SAVED, "model": "domain-fixture", "api_key": "domain-secret"},
            })
            assert second_request.wait(3)
            assert not second_merge.wait(0.1)
        finally:
            release_first.set()
        assert assistant.result()[0] == customization.result()[0] == 200
    saved = console.load_settings()
    assert second_merge.is_set()
    assert saved["assistant"]["model"] == "assistant-fixture"
    assert saved["customization"]["model"] == "domain-fixture"


def test_shared_providers_are_bound_and_resolved_atomically(http_console, console):
    server, _ = http_console
    profile = {"base_url": SAVED, "api_key": "fixture-secret", "model": "before"}
    console.save_settings({"assistant": profile})
    draft = {"name": "Fixture", "from_side": "assistant", "models": ["first", "second"]}
    status, view = post(server, "/api/settings", {"provider": draft})
    assert status == 200 and "fixture-secret" not in json.dumps(view)
    provider = view["providers"][0]
    uid = provider["id"]
    assert provider["api_key_set"] and provider["base_url"] == SAVED
    assert post(server, "/api/settings", {"provider": draft})[1]["error"] == "duplicate-provider"
    link = {"provider": uid, "model": "first"}
    roles = ("customization", "domain_actor", "domain_judge", "domain_judge_review", "assistant")
    status, view = post(server, "/api/settings", {role: link for role in roles})
    assert status == 200 and all(view[role]["provider"] == uid for role in roles)
    assert all(view["domain_models"][key]["model"] == "first" for key in ("workflow", "actor", "judge", "judge_review"))
    assert "fixture-secret" not in json.dumps(view)
    assert console.SETTINGS.read_text().count("fixture-secret") == 1
    assert console.SETTINGS.stat().st_mode & 0o777 == 0o600
    pristine = console.SETTINGS.read_bytes()
    for payload in ({"provider": {"id": uid, "delete": True}},
                    {"provider": {"id": uid, "name": "Fixture", "base_url": OTHER}},
                    {"domain_actor": {**link, "base_url": OTHER}},
                    {"domain_actor": {**link, "model": "invalid\nmodel"}},
                    {"customization": {"mode": "server"}, "assistant": {**link, "provider": "unknown"}}):
        assert post(server, "/api/settings", payload)[0] == 400
        assert console.SETTINGS.read_bytes() == pristine
    console.save_settings({"domain_judge": {**link, "model": "second"}, "domain_judge_review": {"mode": "inherit"}})
    console.save_settings({"provider": {"id": uid, "name": "Renamed", "base_url": OTHER, "api_key": "rotated"}})
    console.save_settings({"customization_web_proxy": {"url": ""}})
    resolved = console.load_settings()
    assert "providers" not in resolved
    assert resolved["domain_judge_review"]["mode"] == "inherit"
    for role in ("customization", "domain_actor", "domain_judge", "assistant"):
        assert resolved[role] == {"base_url": OTHER, "api_key": "rotated",
                                  "model": "second" if role == "domain_judge" else "first"}
    console.save_settings({**{side: {"mode": "server"} for side in roles[:-1]}, "assistant": profile})
    status, view = post(server, "/api/settings", {"provider": {"id": uid, "delete": True}})
    assert status == 200 and not view.get("providers") and "rotated" not in console.SETTINGS.read_text()


def test_provider_discovery_is_explicit_bounded_and_redacted(http_console, console, monkeypatch):
    from io import BytesIO

    server, _ = http_console
    seen = []
    secret = "fixture-secret"
    url = "https://saved.invalid/hidden-path"
    body = json.dumps({"data": [{"id": value} for value in (
        "vendor/one:fast", "vendor/one:fast", "two", secret, "echo-" + secret,
        "https://other.invalid", "<unsafe>", "x" * 201, 3)]}).encode()

    def probe(req, timeout):
        seen.append((req.full_url, req.get_header("Authorization"), timeout))
        return BytesIO(body)

    monkeypatch.setattr("urllib.request.build_opener", lambda handler: SimpleNamespace(open=probe))
    status, view = post(server, "/api/settings", {"provider": {"name": "Fixture", "base_url": url, "api_key": secret}})
    assert status == 200 and "hidden-path" not in json.dumps(view) and not seen
    uid = view["providers"][0]["id"]
    endpoint = "/api/settings/providers/models"
    for payload in ({"id": uid, "base_url": OTHER}, {"id": "bad"}, {"from_side": "task"}, {"id": uid, "key": secret}):
        assert post(server, endpoint, payload)[0] == 400
    assert not seen
    assert post(server, endpoint, {"id": uid}) == (200, {"ok": True, "models": ["vendor/one:fast", "two"], "count": 2})
    assert seen == [(url + "/models", "Bearer " + secret, 12)]
    assert post(server, "/api/settings/test", {"side": "assistant", "provider": uid, "model": "two"}) == (
        200, {"ok": True, "models": [], "count": 8})
    assert post(server, "/api/settings/test", {"side": "assistant", "provider": uid, "model": "missing"})[1]["code"] == "model_not_listed"
    body = b" " * 2_000_001
    assert post(server, endpoint, {"id": uid})[1]["code"] == "invalid_response"


def test_provider_draft_probe_and_save_use_the_same_model_validation(
        http_console, console, model_endpoint, tmp_path, monkeypatch):
    server, _ = http_console
    endpoint, calls, _ = model_endpoint
    env_file = tmp_path / "operator.env"
    env_file.touch()
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))
    status, view = post(server, "/api/settings", {"provider": {
        "name": "Fixture", "base_url": endpoint, "api_key": "fixture-secret",
        "models": ["fixture-default", "fixture-draft"],
    }})
    assert status == 200
    uid = view["providers"][0]["id"]
    assert post(server, "/api/settings", {"customization": {
        "provider": uid, "model": "fixture-default",
    }})[0] == 200
    before = console.SETTINGS.read_bytes()

    for body, model in (
        ({"side": "customization"}, "fixture-default"),
        ({"side": "customization", "provider": uid, "model": "fixture-default"}, "fixture-default"),
        ({"side": "customization", "provider": uid, "model": "fixture-draft"}, "fixture-draft"),
    ):
        status, result = post(server, "/api/settings/test", body)
        assert status == 200 and result["ok"]
        assert (calls[-1][0], calls[-1][1], calls[-1][3]["model"]) == (
            "/v1/chat/completions", "Bearer fixture-secret", model)
    assert len(calls) == 3

    def unexpected_request(*args, **kwargs):
        pytest.fail("Invalid Provider model must be rejected before any upstream request")

    monkeypatch.setattr("urllib.request.build_opener", unexpected_request)
    monkeypatch.setattr("methods.endpoint_client.Client._post_json", unexpected_request)
    monkeypatch.setattr("harnessgrad.customization.workflow.actor_preflight.probe_harness", unexpected_request)
    for model in ("model with spaces", " fixture-default ", "https://host.invalid", "echo-fixture-secret",
                  "x" * 201, ""):
        draft = {"provider": uid, "model": model}
        for side in ("customization", "domain_actor", "domain_judge", "domain_judge_review", "assistant"):
            status, result = post(server, "/api/settings/test", {"side": side, **draft})
            assert status == 200 and not result["ok"] and result["code"] == "invalid_provider_model"
            status, result = post(server, "/api/settings", {side: draft})
            assert status == 400 and result["error"] == "invalid-provider-model"
    assert len(calls) == 3
    assert console.SETTINGS.read_bytes() == before


def test_provider_catalogue_and_saved_settings_hide_private_url_components(http_console, console, tmp_path, monkeypatch):
    from io import BytesIO

    server, _ = http_console
    env_file = tmp_path / "operator.env"
    env_file.touch()
    monkeypatch.setenv("HG_CONSOLE_DOMAIN_ENV_FILE", str(env_file))
    endpoint = "https://saved.invalid/hidden-path/encoded%2Dsecret/v1"
    api_key = "fixture-secret"
    status, view = post(server, "/api/settings", {"provider": {"name": "Fixture",
        "base_url": endpoint, "api_key": api_key, "models": ["vendor/v1/model"],
    }})
    assert status == 200
    uid = view["providers"][0]["id"]
    private_ids = ("hidden-path", "vendor/hidden-path", "encoded-secret", "vendor/encoded-secret",
                   "echo-fixture-secret")
    body = json.dumps({"data": [{"id": name} for name in ("vendor/v1/model", *private_ids)]}).encode()
    seen = []

    def probe(req, timeout):
        seen.append(req.full_url)
        return BytesIO(body)

    monkeypatch.setattr("urllib.request.build_opener", lambda handler: SimpleNamespace(open=probe))

    def unexpected_generation(*args, **kwargs):
        pytest.fail("A protected model ID must not trigger a generation request")

    monkeypatch.setattr("methods.endpoint_client.Client._post_json", unexpected_generation)
    assert post(server, "/api/settings/providers/models", {"id": uid}) == (
        200, {"ok": True, "models": ["vendor/v1/model"], "count": 1})
    assert seen == [endpoint + "/models"]
    before = console.SETTINGS.read_bytes()
    for model in private_ids:
        assert post(server, "/api/settings", {"customization": {"provider": uid, "model": model}})[0] == 400
        assert post(server, "/api/settings", {"provider": {"id": uid, "name": "Fixture", "models": [model]}})[0] == 400
        status, result = post(server, "/api/settings/test", {
            "side": "customization", "provider": uid, "model": model,
        })
        assert status == 200 and result.get("code") == "invalid_provider_model"
        assert console.SETTINGS.read_bytes() == before
    assert len(seen) == 1

    # A catalogue saved by a previous version may already contain a reflected private path.
    old = json.loads(before)
    old["providers"][uid]["models"].extend(private_ids)
    old["customization"] = {"provider": uid, "model": "hidden-path"}
    old["assistant"] = {"provider": uid, "model": "encoded-secret"}
    old["domain_judge"] = {"mode": "inherit"}
    console.SETTINGS.write_text(json.dumps(old))
    before = console.SETTINGS.read_bytes()
    status, public = request(server, "GET", "/api/settings")
    assert status == 200
    assert public["providers"][0]["models"] == ["vendor/v1/model"]
    assert public["customization"]["model"] == public["assistant"]["model"] == ""
    assert public["domain_models"]["workflow"]["model"] is None
    assert public["domain_models"]["judge"]["model"] is None
    assert not public["domain_models"]["workflow"]["ready"]
    assert not any(value in json.dumps(public) for value in ("hidden-path", "encoded-secret", api_key))
    assert console.SETTINGS.read_bytes() == before
    status, reply = post(server, "/api/settings/test", {"side": "customization"})
    assert status == 200 and reply["code"] == "invalid_provider_model"
    assert len(seen) == 1
