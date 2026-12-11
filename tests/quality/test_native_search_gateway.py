"""Exercise hosted search on the real Pi gateway without model API calls."""
from contextlib import contextmanager
from http.client import HTTPResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from threading import Event, Thread

import pytest

from harnessgrad.customization.workflow.research.native import native_match
from harnessgrad.customization.workflow.tools import ModelRoute, SessionGateway


MODEL = "gpt-6.2-astra"
ROLE_TOKEN = "synthetic-role-credential"
UPSTREAM_KEY = "synthetic-upstream-credential"
RESPONSES = "/v1/responses"
CHAT = "/v1/chat/completions"
FUNCTION = {"type": "function", "name": "fetch_source", "parameters": {"type": "object"}}
PAGE = "https://example.com/ocean"


class _Upstream(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append((self.path, self.headers.get("Authorization"), request))
        self.send_response(self.server.reply_status)
        self.send_header("Content-Type", self.server.content_type)
        self.send_header("Content-Length", str(sum(map(len, self.server.chunks))))
        self.end_headers()
        for i, chunk in enumerate(self.server.chunks):
            self.wfile.write(chunk)
            self.wfile.flush()
            if i == 0 and self.server.allow_rest is not None:
                assert self.server.allow_rest.wait(5)


@contextmanager
def _service(*chunks, content_type="text/event-stream", reply_status=200, match=True,
             callback=None, allow_rest=None, model=MODEL):
    with ThreadingHTTPServer(("127.0.0.1", 0), _Upstream) as provider, TemporaryDirectory() as tmp:
        provider.requests = []
        provider.chunks = chunks
        provider.content_type = content_type
        provider.reply_status = reply_status
        provider.allow_rest = allow_rest
        thread = Thread(target=provider.serve_forever, daemon=True)
        thread.start()
        observed = []
        official = native_match("https://api.openai.com/v1", MODEL, "openai-responses") if match is True else match
        route = ModelRoute(f"http://127.0.0.1:{provider.server_port}/v1", model, UPSTREAM_KEY, timeout=5,
                           native_search=official)
        try:
            with SessionGateway(Path(tmp) / "model.sock", {}, route, token=ROLE_TOKEN,
                                on_native_search=callback or observed.append) as gateway:
                yield gateway, provider, observed
        finally:
            if allow_rest is not None:
                allow_rest.set()
            provider.shutdown()
            thread.join()


@contextmanager
def _request(gateway, body, path=RESPONSES):
    encoded = json.dumps(body).encode()
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(5)
        client.connect(str(gateway.socket_path))
        client.sendall((f"POST {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {ROLE_TOKEN}\r\n"
                        f"Content-Length: {len(encoded)}\r\n\r\n").encode() + encoded)
        with HTTPResponse(client) as response:
            response.begin()
            yield response


def _event(payload):
    return b"data: " + json.dumps(payload, ensure_ascii=False).encode() + b"\r\n\r\n"


def _search_item():
    return {"type": "web_search_call", "id": "ws_1", "status": "completed", "action": {
        "type": "search", "queries": ["潮位"], "sources": [{"type": "url", "url": PAGE}],
    }}


def test_gateway_observes_search_and_preserves_streaming_local_functions():
    first = b": heartbeat\r\n\r\n"
    search = _event({"type": "response.output_item.done", "item": _search_item()})
    local = _event({"type": "response.output_item.done", "item": {"type": "function_call", "name": "fetch_source"}})
    done = b"data: [DONE]\r\n\r\n"
    allow_rest = Event()
    split = search.index("潮".encode()) + 1
    with _service(first, search[:split], search[split:] + local + done, allow_rest=allow_rest) as (gateway, provider, events):
        with _request(gateway, {"model": MODEL, "tools": [FUNCTION], "stream": True, "store": True}) as response:
            assert response.status == 200
            # The upstream refuses to finish until the first bytes reach Pi.
            assert response.read(len(first)) == first
            assert not events
            allow_rest.set()
            assert response.read() == search + local + done
        assert len(provider.requests) == 1
        path, key, request = provider.requests[0]
        assert path == RESPONSES and key == "Bearer " + UPSTREAM_KEY
        assert request["tools"] == [FUNCTION, {"type": "web_search"}]
        assert request["store"] is False and request["stream"] is True
        assert request.get("tool_choice", "auto") == "auto"
        assert "web_search_call.action.sources" in request["include"]
        assert len(events) == 1
        assert events[0]["observed"] is True
        assert [source["url"] for source in events[0]["sources"]] == [PAGE]
        assert events[0]["provider"] == "openai" and events[0]["protocol"] == "openai-responses"
        assert events[0]["elapsed_s"] >= 0


@pytest.mark.parametrize("terminal", [b"data: [DONE]\n\n", _event({"type": "response.completed"}),
                                      b"event: response.completed\ndata: {}\n\n"])
def test_gateway_saves_receipt_before_releasing_terminal_model_event(terminal):
    wire = _event({"type": "response.output_item.done", "item": _search_item()}) + terminal
    allow_rest = Event()
    with _service(wire, b": end\n\n", allow_rest=allow_rest) as (gateway, _, events):
        with _request(gateway, {"model": MODEL}) as response:
            assert response.read(len(wire)) == wire
            assert len(events) == 1 and events[0]["sources"][0]["url"] == PAGE
            allow_rest.set()
            assert response.read() == b": end\n\n"
        assert len(events) == 1


@pytest.mark.parametrize(("match", "path"), [
    (None, RESPONSES),
    (native_match("https://sample-relay.example/v1", MODEL, "openai-responses"), RESPONSES),
    (True, CHAT),
])
def test_only_ready_matching_route_injects_or_observes_search(match, path):
    wire = _event({"type": "response.output_item.done", "item": _search_item()})
    with _service(wire, match=match) as (gateway, provider, events):
        submitted = {"model": MODEL, "tools": [FUNCTION], "stream": True}
        with _request(gateway, submitted, path) as response:
            assert response.status == 200
            assert response.read() == wire
        expected = {**submitted, "store": False} if path == RESPONSES else submitted
        assert provider.requests == [(path, "Bearer " + UPSTREAM_KEY, expected)]
        assert events == []


@pytest.mark.parametrize("options", [
    {"tools": [{"type": "web_search"}]},
    {"tools": [{"type": "web_search"}, FUNCTION]},
    {"tools": False},
    {"web_search_options": {}},
    {"enable_search": True},
    {"search_options": {}},
    {"previous_response_id": "previous"},
    {"conversation": "previous"},
])
def test_sandbox_cannot_enable_hosted_search_itself(options):
    with _service(b"{}") as (gateway, provider, events):
        with _request(gateway, {"model": MODEL, **options}) as response:
            assert response.status == 400
            assert "local function" in json.loads(response.read())["error"]["message"]
        assert provider.requests == events == []


def test_native_request_handles_invalid_include_before_forwarding():
    with _service(b"{}") as (gateway, provider, events):
        with _request(gateway, {"model": MODEL, "include": "not a list"}) as response:
            assert response.status == 400
            assert "include" in json.loads(response.read())["error"]["message"]
        assert provider.requests == events == []


def test_gateway_observes_structured_nonstream_output():
    wire = json.dumps({"object": "response", "output": [_search_item()]}).encode()
    with _service(wire, content_type="application/json") as (gateway, provider, events):
        with _request(gateway, {"model": MODEL}) as response:
            assert response.status == 200
            assert response.read() == wire
        assert len(provider.requests) == len(events) == 1
        assert events[0]["observed"] is True
        assert events[0]["sources"][0]["url"] == PAGE


def test_chat_gateway_records_provider_results_without_altering_local_tool():
    model = "glm-5.3-flash"
    match = native_match("https://open.bigmodel.cn/api/paas/v4", model, "openai-completions")
    function = {"type": "function", "function": {"name": "fetch_source", "parameters": {"type": "object"}}}
    wire = _event({"web_search": [{"title": "Ocean data", "link": PAGE}]}) + b"data: [DONE]\n\n"
    with _service(wire, match=match, model=model) as (gateway, provider, events):
        with _request(gateway, {"model": model, "tools": [function], "stream": True}, CHAT) as response:
            assert response.status == 200 and response.read() == wire
        assert len(provider.requests) == len(events) == 1
        path, _, request = provider.requests[0]
        assert path == CHAT
        assert request["tools"][0] == function and request["tools"][1]["type"] == "web_search"
        assert "store" not in request
        assert events[0]["provider"] == "glm" and events[0]["protocol"] == "openai-completions"
        assert events[0]["sources"][0]["url"] == PAGE


@pytest.mark.parametrize("streaming", [False, True])
def test_gateway_records_sanitized_failure_without_retry(streaming):
    code = "unsupported_tool"
    error = {"code": code, "message": f"Unsupported option web_search {ROLE_TOKEN} {UPSTREAM_KEY}"}
    wire = _event({"type": "error", **error}) if streaming else json.dumps({"error": error}).encode()
    with _service(wire, reply_status=200 if streaming else 400,
                  content_type="text/event-stream" if streaming else "application/json") as (gateway, provider, events):
        with _request(gateway, {"model": MODEL, "stream": streaming}) as response:
            if streaming:
                assert response.status == 200 and response.read() == wire
            else:
                assert response.status == 400 and json.loads(response.read())["error"]["code"] == code
        assert len(provider.requests) == len(events) == 1
        assert events[0]["observed"] is False
        assert events[0]["code"] == code
        assert events[0]["error"] == "Unsupported option web_search [redacted] [redacted]"
        assert events[0].get("status_code") == (None if streaming else 400)


def test_stream_observation_failure_does_not_break_pi_response():
    wire = _event({"type": "response.output_item.done", "item": _search_item()})

    def cannot_record(_):
        raise OSError("cannot write record")

    with _service(wire, callback=cannot_record) as (gateway, provider, _):
        with _request(gateway, {"model": MODEL}) as response:
            assert response.status == 200 and response.read() == wire
        assert len(provider.requests) == 1
