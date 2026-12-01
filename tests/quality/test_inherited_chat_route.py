"""Offline transport controls for the observed route on an inherited network."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import shutil
import socket
import ssl
import subprocess
import threading
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import pytest

from eval.service.inherited_chat_route import InheritedChatRoute


def request(route, credential, operation="/chat/completions"):
    return build_opener(ProxyHandler({})).open(Request(
        route.base_url + operation, data=b"{}",
        headers={"Authorization": f"Bearer {credential}", "Content-Type": "application/json"}),
        timeout=5)


@pytest.mark.parametrize("scheme", ["http", "https"])
def test_inherited_route_observes_stream_without_rewriting_credentials_or_path(tmp_path, monkeypatch, scheme):
    calls = []
    wire = b'data: {"example":true}\n\ndata: [DONE]\n\n'

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            calls.append((self.path, self.headers.get("Authorization"),
                          self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(f"{len(wire):x}\r\n".encode() + wire + b"\r\n0\r\n\r\n")

    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        if scheme == "https":
            openssl = shutil.which("openssl")
            if openssl is None:
                pytest.skip("local TLS fixture requires openssl")
            cert, key = tmp_path / "fixture.pem", tmp_path / "key.pem"
            subprocess.run([openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                            "-keyout", str(key), "-out", str(cert), "-subj", "/CN=localhost",
                            "-addext", "subjectAltName=DNS:localhost", "-days", "1"],
                           check=True, capture_output=True)
            monkeypatch.setenv("SSL_CERT_FILE", str(cert))
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(cert, key)
            server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .05}, daemon=True)
        thread.start()
        route = InheritedChatRoute(f"{scheme}://localhost:{server.server_port}/provider/v1", "fixture").start()
        try:
            with pytest.raises(HTTPError, match="401"):
                request(route, "wrong")
            assert not calls and route.report()["calls"] == []
            with request(route, route.credential) as response:
                assert response.headers.get_content_type() == "text/event-stream"
                assert response.read() == wire
            with request(route, route.credential, "/responses") as response:
                assert response.read() == wire
            assert calls == [("/provider/v1/chat/completions", "Bearer fixture", b"{}"),
                             ("/provider/v1/responses", "Bearer fixture", b"{}")]
            assert route.report()["calls"] == [
                {"operation": "chat.completions", "status": 200, "complete": True},
                {"operation": "responses", "status": 200, "complete": True}]
        finally:
            route.stop()
            server.shutdown()
            thread.join()


def test_inherited_route_records_refused_connection_without_a_response():
    with socket.socket() as held:
        held.bind(("127.0.0.1", 0))
        route = InheritedChatRoute(f"http://127.0.0.1:{held.getsockname()[1]}/v1", "fixture").start()
        try:
            with pytest.raises(OSError):
                request(route, route.credential)
            assert route.report() == {"version": 1, "complete": False, "errors": [], "calls": [
                {"operation": "chat.completions", "status": None, "complete": False,
                 "transport_error": "connect"}]}
        finally:
            route.stop()
