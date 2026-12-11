"""Offline HTTP controls for pausing Pi and repairing individual references."""
import json
import os
from pathlib import Path
import time

from test_console_domain_workflow import configuration, console, initialize, request, wait_for_idle

from harnessgrad.customization.workflow.store import Store


def test_pause_interrupts_pi_and_resumes_the_same_session(console, configuration, monkeypatch):
    from test_customization_pi_adapter import _prepare_bwrap

    _prepare_bwrap()
    port, runs = console
    # The first prompt waits for cancellation. A resumed session sees the
    # previous transcript and settles without asking the server for any work.
    program = Path(os.environ["HG_CUSTOMIZATION_PI_BIN"])
    program.write_text(
        """#!/usr/bin/python3
import json
from pathlib import Path
import sys

if "--version" in sys.argv:
    print("1.8.0")
    sys.exit(0)
log = Path(sys.argv[sys.argv.index("--session-dir") + 1]) / "commands"
resumed = log.exists()
for line in sys.stdin:
    request = json.loads(line)
    with log.open("a") as stream:
        print(request["type"], file=stream)
    print(json.dumps({"type": "response", "id": request["id"], "success": True,
                      "data": {"disposition": "started"}}), flush=True)
    if resumed and request["type"] == "prompt":
        print(json.dumps({"type": "agent_settled"}), flush=True)
""", encoding="utf-8")
    monkeypatch.setenv("HG_CUSTOMIZATION_BASE_URL", "http://127.0.0.1:1/v1")
    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "offline-control")
    configuration["mode"] = "run"
    status, started = request(port, "POST", "/api/domain", configuration)
    assert status == 202, started
    rid = started["id"]
    run = runs / rid
    store = Store(run)
    url = f"/api/domain/{rid}"
    log = run / "jobs" / "main" / "pi" / "commands"
    deadline = time.monotonic() + 15
    while not log.exists():
        assert request(port, "GET", url)[1]["active"] and time.monotonic() < deadline
        time.sleep(.05)
    session = store.read()["main_session"]
    status, pausing = request(port, "POST", url + "/pause", {})
    assert status in (200, 202) and pausing["command"]["status"] in ("pausing", "paused")
    paused = wait_for_idle(port, rid)
    assert paused["command"]["status"] == "paused" and store.pause_requested()
    assert log.read_text().splitlines() == ["prompt", "clear_queue", "abort"]
    assert request(port, "POST", url + "/add-reference", {"source": {"text": "Additional facts."}})[0] == 202
    changed = wait_for_idle(port, rid)
    assert changed["command"]["status"] == "paused" and changed["references"][-1]["status"] == "loaded"
    assert log.read_text().splitlines() == ["prompt", "clear_queue", "abort"]
    assert request(port, "POST", url + "/resume", {})[0] == 202
    ended = wait_for_idle(port, rid)
    assert ended["stage"] == "main_blocked" and not store.pause_requested()
    assert store.read()["main_session"] == session
    assert log.read_text().splitlines() == ["prompt", "clear_queue", "abort", "prompt"]
    assert request(port, "POST", url + "/pause", {})[0] == 409


def test_retry_replaces_only_the_selected_failed_reference(console, configuration, tmp_path, monkeypatch):
    port, runs = console
    good = tmp_path / "fixture-guide.txt"
    good.write_text("private-original-guide", encoding="utf-8")
    failed = tmp_path / "fixture-unavailable.txt"
    unrelated = tmp_path / "fixture-other-unavailable.txt"
    initialized = initialize(port, configuration)
    rid = initialized["id"]
    url = f"/api/domain/{rid}"
    store = Store(runs / rid)
    store.request_pause()

    def add_file(path):
        status, sent = request(port, "POST", url + "/add-reference", {"source": {"path": str(path)}})
        assert status == 202, sent
        detail = wait_for_idle(port, rid)
        assert detail["command"]["status"] == "paused"
        assert "private-" not in json.dumps(detail)
        return detail["references"][-1], detail["command"]

    guide, _ = add_file(good)
    replace, command = add_file(failed)
    assert command["error_code"] == "reference"
    assert replace["status"] == "failed" and replace["reason"] == "unavailable_local" and replace["replaceable"]
    other, _ = add_file(unrelated)
    before = store.read()
    assert guide["status"] == "loaded" and other["status"] == "failed"
    good.write_text("private-different-guide", encoding="utf-8")
    unrelated.write_text("private-do-not-reload", encoding="utf-8")
    assert request(port, "POST", url + "/retry-reference", {"source_id": guide["id"]})[0] == 409

    monkeypatch.setenv("HG_CUSTOMIZATION_MODEL", "different-offline-model")
    status, sent = request(port, "POST", url + "/retry-reference", {
        "source_id": replace["id"], "replacement": {"text": "private-new-reference"},
    })
    assert status == 202, sent
    detail = wait_for_idle(port, rid)
    references = {row["id"]: row for row in detail["references"]}
    assert references[replace["id"]] == {"id": replace["id"], "status": "loaded"}
    assert references[other["id"]]["status"] == "failed"
    assert references["manual"]["status"] == "pending"
    assert detail["command"] == {"action": "retry-reference", "status": "paused"}
    assert "private-" not in json.dumps(detail)
    after = store.read()
    assert after["config"] == before["config"] and after["config_sha256"] == before["config_sha256"]
    assert after["models"] == before["models"] and after["dataset"] == before["dataset"]
    assert after["stage"] == before["stage"] and not after["pending"]
    assert after["sources"][:-1] == before["sources"]
    assert after["sources"][-1]["id"] == replace["id"]
    assert after["sources"][-1]["text"] == "private-new-reference"
    assert [row["id"] for row in after["source_failures"]] == [other["id"]]
    assert store.pause_requested() and not (runs / rid / "jobs" / "main").exists()
