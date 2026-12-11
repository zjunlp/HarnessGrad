"""Exercise real role sockets against a local, synthetic model endpoint."""
from http.client import HTTPResponse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import socket
from tempfile import TemporaryDirectory
from threading import Thread

import pytest

from harnessgrad.customization.workflow import tools


MODEL = "fixture-model"
UPSTREAM_KEY = "synthetic-upstream-credential"
ROLE_TOKEN = "synthetic-role-credential"
CHUNKED = b"Transfer-Encoding: chunked\r\n"


class _Provider(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.calls.append((self.path, self.headers["Authorization"], data))
        status, body, content_type = self.server.reply
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Type", content_type)
        self.send_header("Retry-After", "8")
        self.send_header("X-Should-Retry", UPSTREAM_KEY)
        self.end_headers()
        self.wfile.write(body)


@pytest.fixture(scope="module")
def endpoints():
    with ThreadingHTTPServer(("127.0.0.1", 0), _Provider) as provider, TemporaryDirectory() as tmp:
        worker = Thread(target=provider.serve_forever, daemon=True)
        worker.start()
        route = tools.ModelRoute(f"http://127.0.0.1:{provider.server_port}/vendor/v1", MODEL, UPSTREAM_KEY)
        echo = tools.Tool("Echo JSON", {"type": "object"}, lambda arguments: arguments)
        try:
            with tools.SessionGateway(Path(tmp) / "role.sock", {"echo": echo}, route, token=ROLE_TOKEN) as gateway:
                yield gateway, provider
        finally:
            provider.shutdown()
            worker.join()


@pytest.fixture
def service(endpoints):
    gateway, provider = endpoints
    provider.calls = []
    provider.reply = 200, b'{"ok":true}', "application/json"
    return gateway, provider


def _post(gateway, path, headers, body):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(5)
        client.connect(str(gateway.socket_path))
        header = (
            f"POST {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {ROLE_TOKEN}\r\n"
            "Content-Type: application/json\r\n"
        )
        client.sendall(header.encode() + headers + b"\r\n" + body)
        # A malformed frame may deliberately finish early.
        client.shutdown(socket.SHUT_WR)
        with HTTPResponse(client) as response:
            response.begin()
            return response.status, json.loads(response.read()), response.headers


def _chunked(data):
    raw = json.dumps(data, ensure_ascii=False).encode()
    split = raw.index("海".encode()) + 1  # Split inside a UTF-8 code point.
    first, second = raw[:split], raw[split:]
    return (
        f'{len(first):X};name="escaped\\";value"\r\n'.encode() + first + b"\r\n"
        + f"{len(second):x};flag\r\n".encode() + second + b"\r\n00\r\nX-Trace: done\r\n\r\n"
    )


def test_chunked_mcp_call(service):
    gateway, provider = service
    params = {"name": "echo", "arguments": {"value": "海洋"}}
    request = {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params}
    status, body, _ = _post(gateway, "/mcp", b"Transfer-Encoding: Chunked\r\n", _chunked(request))
    assert status == 200
    assert json.loads(body["result"]["content"][0]["text"]) == params["arguments"]
    assert not provider.calls


@pytest.mark.parametrize("path", ["/v1/chat/completions", "/v1/responses"])
def test_chunked_model_request_uses_fixed_role_route(service, path):
    gateway, provider = service
    data = {"model": MODEL, "input": "海洋"}
    status, body, _ = _post(gateway, path, CHUNKED, _chunked(data))
    assert (status, body) == (200, {"ok": True})
    if path == "/v1/responses":
        data["store"] = False
    assert provider.calls == [("/vendor" + path, "Bearer " + UPSTREAM_KEY, data)]


@pytest.mark.parametrize(("headers", "raw"), [
    (CHUNKED + b"Content-Length: 2\r\n", b"2\r\n{}\r\n0\r\n\r\n"),
    (CHUNKED + CHUNKED, b"2\r\n{}\r\n0\r\n\r\n"),
    (b"Transfer-Encoding: gzip, chunked\r\n", b"2\r\n{}\r\n0\r\n\r\n"),
    (b"Content-Length: 2\r\nContent-Length: 2\r\n", b"{}"),
    (b"Content-Length: 3\r\n", b"{}"),
    (CHUNKED, b"2\r\n{}\r\n"),
    (CHUNKED, b"2\r\n{}\r\n0\r\n"),
    (CHUNKED, b"3\r\n{}"),
    (CHUNKED, b"2\r\n{}XX0\r\n\r\n"),
    (CHUNKED, b"2\n{}\r\n0\r\n\r\n"),
    (CHUNKED, b"+2\r\n{}\r\n0\r\n\r\n"),
    (CHUNKED, b"2;bad=\r\n{}\r\n0\r\n\r\n"),
    (CHUNKED, b"2\r\n{}\r\n0\r\nContent-Length: 2\r\n\r\n"),
])
def test_ambiguous_or_truncated_body_fails_before_dispatch(service, headers, raw):
    gateway, provider = service
    assert _post(gateway, "/v1/responses", headers, raw)[0] == 400
    assert not provider.calls


@pytest.mark.parametrize(("headers", "raw"), [
    (b"Content-Length: 10000000000000000\r\n", b""),
    (CHUNKED, b"2\r\n{}\r\n1\r\n \r\n0\r\n\r\n"),
])
def test_budget_is_checked_before_allocation_and_across_chunks(service, monkeypatch, headers, raw):
    gateway, provider = service
    monkeypatch.setattr(tools, "_request_budget", lambda: 2)
    assert _post(gateway, "/mcp", headers, raw)[0] == 413
    assert not provider.calls


def test_context_overflow_survives_gateway_without_secrets(service):
    gateway, provider = service
    reason = "This model's maximum context length is 8192 tokens."
    secret_text = f"{UPSTREAM_KEY} {ROLE_TOKEN} Bearer private-bearer api_key=private-query sk-other-token"
    error = {"code": "context_length_exceeded", "message": f"{reason} {secret_text}",
             "type": "invalid_request_error", "param": "messages", "debug": "private-trace"}
    provider.reply = 400, json.dumps({"error": error}).encode(), "application/json"
    status, reply, headers = _post(gateway, "/v1/chat/completions", CHUNKED, _chunked({"model": MODEL, "input": "海"}))
    assert status == 400
    assert headers["Retry-After"] == "8" and "X-Should-Retry" not in headers
    assert reply["error"]["message"].startswith(reason)
    assert reply["error"]["type"] == "invalid_request_error"
    assert reply["error"]["code"] == "context_length_exceeded"
    assert reply["error"]["param"] == "messages"
    for secret in (UPSTREAM_KEY, ROLE_TOKEN, "private-bearer", "private-query", "sk-other-token", "private-trace"):
        assert secret not in json.dumps(reply)


@pytest.mark.parametrize(("status", "detail", "expected"), [
    (400, {"code": 1261, "message": "Prompt exceeds max length"}, {"code": 1261, "message": "Prompt exceeds max length"}),
    (503, {"error": {"code": "service_unavailable"}}, {"code": "service_unavailable", "message": "service_unavailable"}),
])
def test_structured_provider_errors(service, status, detail, expected):
    gateway, provider = service
    provider.reply = status, json.dumps(detail).encode(), "application/json"
    data = json.dumps({"model": MODEL}).encode()
    result, reply, _ = _post(gateway, "/v1/responses", f"Content-Length: {len(data)}\r\n".encode(), data)
    assert result == status
    assert reply == {"error": expected}


def test_oversized_diagnostic_is_not_echoed(service):
    gateway, provider = service
    payload = json.dumps({"error": {"message": "sensitive-dump" * tools._MAXLINE}}).encode()
    provider.reply = 500, payload, "application/json"
    status, reply, _ = _post(gateway, "/v1/responses", CHUNKED, _chunked({"model": MODEL, "input": "海"}))
    assert status == 500
    assert "500" in reply["error"]["message"]
    assert "sensitive-dump" not in str(reply)
