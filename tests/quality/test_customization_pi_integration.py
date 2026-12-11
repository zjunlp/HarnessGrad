"""Real Pi, offline role gateway and a deterministic local model endpoint."""
import fcntl
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import threading
import time

import pytest

from harnessgrad.customization.workflow.agents.pi import PI_EXECUTABLE_ENV, PiSession, resolve_executable
from harnessgrad.customization.workflow.runs import Workflow
from harnessgrad.customization.workflow.tools import ModelRoute, SessionGateway, Tool
from test_domain_customization import fixture_config


class _Model(BaseHTTPRequestHandler):
    """Ask for one role tool and one cancellable shell command, then finish on resume."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.path, self.headers.get("Authorization"), body))
        step = len(self.server.requests)
        if step == 1:
            _send_response(self, step, "mcp__harnessgrad__accept_evidence", {"source": "weather"})
        elif step == 2:
            _send_response(self, step, "bash", {"command": "python3 hold_lease.py"})
        else:
            _send_response(self, step)


def _send_response(handler, step, name=None, arguments=None, text="work resumed"):
    """Stream one Chat Completions turn from the local model fixture."""
    if name:
        delta = {"role": "assistant", "tool_calls": [{
            "index": 0, "id": f"call_{step}", "type": "function",
            "function": {"name": name, "arguments": json.dumps(arguments)},
        }]}
        finish = "tool_calls"
    else:
        delta = {"role": "assistant", "content": text}
        finish = "stop"
    records = [
        {"index": 0, "delta": delta, "finish_reason": None},
        {"index": 0, "delta": {}, "finish_reason": finish},
    ]
    events = []
    for choice in records:
        chunk = {"id": f"chatcmpl-{step}", "object": "chat.completion.chunk",
                 "created": 1, "model": "offline-pi", "choices": [choice]}
        events.append(f"data: {json.dumps(chunk)}\n\n")
    payload = ("".join(events) + "data: [DONE]\n\n").encode()
    handler.send_response(200)
    handler.send_header("Content-Type", "text/event-stream")
    handler.send_header("Content-Length", str(len(payload)))
    handler.end_headers()
    handler.wfile.write(payload)


def _real_pi():
    if not os.environ.get(PI_EXECUTABLE_ENV) and not shutil.which("pi"):
        pytest.skip(f"Set {PI_EXECUTABLE_ENV} or install pi on PATH for the real Pi integration test")
    bwrap = shutil.which("bwrap")
    if not bwrap or subprocess.run(
        [bwrap, "--unshare-all", "--ro-bind", "/", "/", "--", "/bin/true"],
        capture_output=True, check=False,
    ).returncode:
        pytest.skip("This integration test requires functioning Bubblewrap namespaces")
    return resolve_executable()


def _lease_is_held(path):
    if not path.exists():
        return False
    with path.open() as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


def test_real_pi_gateway_abort_and_resume(tmp_path):
    executable = _real_pi()
    environment = {"PATH": os.environ["PATH"], "HOME": str(tmp_path), PI_EXECUTABLE_ENV: str(executable),
                   "HG_AGENT_BACKEND": "mock", "HG_PLUGIN_CATALOG_OFFLINE": "1"}
    workflow = Workflow(tmp_path / "run", env=environment)
    config = fixture_config(tmp_path)
    config.update(goal="Inspect the initial case 491.", sources=[], plugins={"library": str(tmp_path / "library")})
    workflow.initialize(config)
    state = workflow.store.read()
    entry = {"id": "main", "session": state["main_session"], "inputs": {}}
    workspace = workflow.root / "jobs" / "main" / "workspace"
    workspace.mkdir(parents=True)
    _, initial, visible = workflow.jobs.ops.inputs(entry, "main", workspace, state)
    # A kernel lock proves the child exists and is released when it exits, even
    # though its PID inside the role namespace differs from its PID on the host.
    (workspace / "hold_lease.py").write_text(
        "import fcntl, signal\n"
        "with open('command.lock', 'w') as lease:\n"
        "    fcntl.flock(lease, fcntl.LOCK_EX)\n"
        "    signal.pause()\n"
    )
    lease = workspace / "command.lock"
    evidence = []
    events = []

    def accept(arguments):
        evidence.append(arguments["source"])
        return {"receipt": "evidence-724"}

    tools = {"accept_evidence": Tool(
        "Record one source", {"type": "object", "required": ["source"],
                              "properties": {"source": {"type": "string"}}}, accept,
    )}

    def cancelled():
        if time.monotonic() >= deadline:
            pytest.fail("Real Pi did not finish the offline scenario before the test deadline")
        return _lease_is_held(lease)

    with ThreadingHTTPServer(("127.0.0.1", 0), _Model) as model, TemporaryDirectory() as socket_dir:
        model.requests = []
        thread = threading.Thread(target=model.serve_forever, daemon=True)
        thread.start()
        route = ModelRoute(f"http://127.0.0.1:{model.server_port}/v1", "offline-pi", "host-secret")
        settings = dict(
            workspace=workspace, session_id=entry["session"], system_prompt="Use the assigned tools.",
            executable=executable, model=route.model, tools=("bash",), on_event=events.append,
        )
        try:
            deadline = time.monotonic() + 30
            endpoint = Path(socket_dir) / "gateway.sock"
            with SessionGateway(endpoint, tools, route) as gateway:
                with PiSession(**settings, endpoint=endpoint, token=gateway.token) as pi:
                    workflow.jobs._start_turn(pi, entry, state, initial, visible)
                    assert pi.wait(cancelled=cancelled) is None
                    assert pi._process.poll() is None, "Pi did not acknowledge clear_queue and abort"
            assert evidence == ["weather"]
            assert not _lease_is_held(lease), "the aborted shell still has a live child"
            workflow.store.request_pause()
            workflow.add_reference({"id": "document-652", "text": "A new reference."}, base=tmp_path)
            workflow = Workflow(workflow.root, env=environment)
            workflow.resume()
            state = workflow.store.read()
            job_id, = state["work"]
            assert state["work"][job_id]["status"] == "completed"
            assert state["pi_sessions"]["main"]["received"] == []
            with SessionGateway(endpoint, tools, route) as gateway:
                with PiSession(**settings, endpoint=endpoint, token=gateway.token) as resumed:
                    observed = workflow.jobs._start_turn(resumed, entry, state, initial, visible)
                    assert resumed.wait(cancelled=cancelled)["type"] == "agent_settled"
                    workflow.jobs._acknowledge_turn("main", observed)
            assert workflow.store.read()["pi_sessions"]["main"]["received"] == [job_id]
        finally:
            model.shutdown()
            thread.join()

    assert len(model.requests) == 3
    for path, credential, request in model.requests:
        assert path == "/v1/chat/completions"
        assert credential == "Bearer host-secret"
        assert request["model"] == route.model
        assert {tool["function"]["name"] for tool in request["tools"]} == {
            "bash", "mcp__harnessgrad__accept_evidence",
        }
    assert "evidence-724" in json.dumps(model.requests[1][2]["messages"])
    history = json.dumps(model.requests[-1][2]["messages"])
    assert history.count("Inspect the initial case 491.") == 1
    assert history.count(job_id) == 1
    assert "document-652" in history and "Resume summary" in history
    assert evidence == ["weather"]
    assert "host-secret" not in json.dumps(events)
