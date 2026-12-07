"""Offline HTTP controls for pausing and repairing one reference."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import time

from test_console_domain_workflow import configuration, console, initialize, request, wait_for_idle
from test_domain_customization import fixture_plan


def test_pause_consumes_the_current_job_and_defers_its_retry(console, configuration, monkeypatch):
    port, runs = console
    main_started = threading.Event()
    release_main = threading.Event()
    calls = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            system = body["messages"][0]["content"]
            if system.startswith("You are planning the initial development cases"):
                calls.append("plan")
                content = json.dumps(fixture_plan(json.loads(body["messages"][-1]["content"])))
            elif system.startswith("You are the data builder"):
                calls.append("build")
                content = "private-fixture-malformed-draft"
            elif system.startswith("You are the global main agent"):
                calls.append("main")
                context = json.loads(body["messages"][-1]["content"])
                if calls.count("main") == 1 and "retry" in context["allowed_actions"]:
                    main_started.set()
                    if not release_main.wait(10):
                        return self.send_error(503)
                    reply = {"action": "retry", "reason": "Try after obtaining more evidence.",
                             "objective": "Check the earlier request.", "confidence": 1}
                else:
                    reply = {"action": "incomplete", "reason": "The fixture cannot meet its goal.",
                             "confidence": 1, "attempted": [], "unresolved": []}
                content = json.dumps(reply)
            else:
                return self.send_error(400)
            payload = json.dumps({"choices": [{"message": {"content": content}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        try:
            monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", f"http://127.0.0.1:{model.server_port}/v1")
            monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "offline-control")
            configuration["mode"] = "run"
            configuration["config"]["execution"]["request_timeout_s"] = 20
            status, started = request(port, "POST", "/api/domain", configuration)
            assert status == 202, started
            rid = started["id"]
            run = runs / rid
            url = f"/api/domain/{rid}"
            assert main_started.wait(15)
            status, pausing = request(port, "POST", url + "/pause", {})
            assert status == 202 and pausing["command"]["status"] == "pausing", pausing
            assert request(port, "GET", url + "/summary")[1]["command"]["status"] == "pausing"
            release_main.set()
            paused = wait_for_idle(port, rid)
            assert paused["command"]["status"] == "paused", paused
            assert "private-fixture-malformed-draft" not in json.dumps(paused)
            state = json.loads((run / "state.json").read_bytes())
            queued = run / "jobs" / state["pending"]["id"]
            retry = json.loads((queued / "request.json").read_bytes())
            assert retry["payload"]["role"] == "build"
            assert not (queued / "launch.json").exists()
            assert state["decision"]["action"] == "retry"
            assert calls == ["plan", "build", "main"]
            assert request(port, "POST", url + "/resume", {})[0] == 202
            ended = wait_for_idle(port, rid)
            assert ended["stage"] == "incomplete" and ended["command"]["status"] == "incomplete", ended
            assert "error_code" not in ended["command"]
            assert request(port, "POST", url + "/pause", {})[0] == 409
            assert calls == ["plan", "build", "main", "build", "main"]
        finally:
            release_main.set()
            model.shutdown()
            thread.join(timeout=5)


def test_retry_replaces_only_the_selected_failed_reference(console, configuration, tmp_path, monkeypatch):
    port, runs = console
    good = tmp_path / "fixture-guide.txt"
    good.write_text("private-original-guide", encoding="utf-8")
    failed = tmp_path / "fixture-unavailable.txt"
    unrelated = tmp_path / "fixture-other-unavailable.txt"
    configuration["config"]["sources"].extend([
        {"id": "guide", "path": str(good)},
        {"id": "replace-me", "path": str(failed)},
        {"id": "leave-alone", "path": str(unrelated)},
    ])
    initialized = initialize(port, configuration)
    rid = initialized["id"]
    url = f"/api/domain/{rid}"
    state_path = runs / rid / "state.json"
    assert request(port, "POST", url + "/step", {})[0] == 202
    wait_for_idle(port, rid)
    scheduled = json.loads(state_path.read_bytes())
    result_path = runs / rid / "jobs" / scheduled["pending"]["id"] / "result.json"
    deadline = time.monotonic() + 15
    while not result_path.is_file():
        assert time.monotonic() < deadline
        time.sleep(.05)
    assert request(port, "POST", url + "/step", {})[0] == 202
    wait_for_idle(port, rid)
    before = json.loads(state_path.read_bytes())
    saved_guide = runs / rid / "source-snapshots" / "guide.json"
    original_guide = saved_guide.read_bytes()
    good.write_text("private-different-guide", encoding="utf-8")
    unrelated.write_text("private-do-not-reload", encoding="utf-8")
    assert request(port, "POST", url + "/retry-reference", {"source_id": "guide"})[0] == 409

    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "different-offline-model")
    status, sent = request(port, "POST", url + "/retry-reference", {
        "source_id": "replace-me", "replacement": {"text": "private-new-reference"},
    })
    assert status == 202, sent
    detail = wait_for_idle(port, rid)
    references = {row["id"]: row for row in detail["references"]}
    assert references["replace-me"]["status"] == "loaded"
    assert references["leave-alone"]["status"] == "failed"
    assert "private-" not in json.dumps(detail)
    after = json.loads(state_path.read_bytes())
    assert after["config"] == before["config"] and after["config_sha256"] == before["config_sha256"]
    assert after["models"] == before["models"] and after["dataset"] == before["dataset"]
    assert after["stage"] == before["stage"] and not after["pending"]
    assert saved_guide.read_bytes() == original_guide
    assert after["sources"][-1]["id"] == "replace-me"
    assert after["sources"][-1]["text"] == "private-new-reference"
    assert [row["id"] for row in after["source_failures"]] == ["leave-alone"]
