"""Observe task model calls without changing an inherited network namespace."""
from __future__ import annotations

import hmac
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import secrets
import socket
import threading
from urllib.parse import urlsplit

from eval.service.modelgate import GatewayUnavailable


_BLOCK_SIZE = 65536
_HOP_HEADERS = frozenset(("connection", "keep-alive", "proxy-authenticate",
                          "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"))
_MODEL_POSTS = {"/chat/completions": "chat.completions", "/completions": "completions",
                "/responses": "responses"}


def _forwarded(headers):
    connection = {name.strip().lower() for value in headers.get_all("Connection", [])
                  for name in value.split(",")}
    return [(name, value) for name, value in headers.items()
            if name.lower() not in _HOP_HEADERS | connection]


class _ClientBodyError(OSError):
    pass


def _request_body(source, length):
    while length:
        try:
            chunk = source.read(min(length, _BLOCK_SIZE))
        except OSError as exc:
            raise _ClientBodyError from exc
        if not chunk:
            raise _ClientBodyError
        length -= len(chunk)
        yield chunk


class _Handler(BaseHTTPRequestHandler):
    timeout = 5

    def log_message(self, *args):
        pass

    def do_POST(self):
        suffix = self.path.removeprefix(self.server.owner.path)
        operation = _MODEL_POSTS.get(suffix)
        if operation is None:
            self.send_error(404)
            return
        self._forward(operation, suffix)

    def do_GET(self):
        self._forward("other", "/models")

    def _forward(self, operation, suffix):
        owner = self.server.owner
        authorization = self.headers.get("Authorization", "")
        if not hmac.compare_digest(authorization.encode(), owner.authorization):
            self.send_error(401)
            return
        if self.path != owner.path + suffix:
            self.send_error(404)
            return
        lengths = self.headers.get_all("Content-Length", [])
        if (self.headers.get("Transfer-Encoding") or len(lengths) > 1
                or (lengths and (len(lengths[0]) > 19 or not lengths[0].isascii()
                                 or not lengths[0].isdigit()))
                or (self.command == "POST" and not lengths)):
            self.send_error(400)
            return
        length = int(lengths[0]) if lengths else 0
        self.connection.settimeout(None)
        headers = {name: value for name, value in _forwarded(self.headers)
                   if name.lower() not in ("host", "authorization", "content-length", "expect")}
        headers.update({"Connection": "close", "Authorization": owner.upstream_authorization})
        if lengths:
            headers["Content-Length"] = lengths[0]

        call = {"operation": operation, "status": None, "complete": False}
        with owner.lock:
            if owner.stopped:
                return
            owner.calls.append(call)
            owner.sockets.add(self.connection)
        upstream = owner.connect(*owner.target, timeout=15)
        upstream_socket = None
        phase = "connect"
        try:
            upstream.connect()
            upstream_socket = upstream.sock
            with owner.lock:
                if owner.stopped:
                    return
                owner.sockets.add(upstream_socket)
            upstream_socket.settimeout(None)
            phase = "disconnect"
            upstream.request(self.command, self.path, body=_request_body(self.rfile, length), headers=headers)
            with upstream.getresponse() as reply:
                with owner.lock:
                    call["status"] = reply.status
                self._reply(reply, call)
        except _ClientBodyError:
            pass
        except (OSError, http.client.HTTPException):
            with owner.lock:
                if not owner.stopped:
                    call["transport_error"] = phase
        finally:
            self.close_connection = True
            upstream.close()
            with owner.lock:
                owner.sockets.discard(upstream_socket)
                owner.sockets.discard(self.connection)

    def _reply(self, reply, call):
        try:
            self.send_response_only(reply.status)
            for name, value in _forwarded(reply.headers):
                # http.client has already decoded the upstream chunk framing.
                if name.lower() != "content-length" or not reply.chunked:
                    self.send_header(name, value)
            self.send_header("Connection", "close")
            self.end_headers()
        except OSError:
            return  # Downstream cancellation, not upstream failure.
        while chunk := reply.read1(_BLOCK_SIZE):
            try:
                self.wfile.write(chunk)
            except OSError:
                return
        if reply.length not in (0, None):
            raise http.client.IncompleteRead(b"", reply.length)
        with self.server.owner.lock:
            call["complete"] = True


class InheritedChatRoute:
    """A loopback listener with one fixed upstream and a short-lived task credential."""

    def __init__(self, base, key):
        url = urlsplit(base)
        if (url.scheme not in ("http", "https") or not url.hostname or url.username is not None
                or url.password is not None or url.query or url.fragment or not key):
            raise GatewayUnavailable("observed model route requires an HTTP(S) base URL and a model credential")
        self.target = (url.hostname, url.port or (443 if url.scheme == "https" else 80))
        self.connect = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
        self.credential = secrets.token_urlsafe(32)
        self.authorization = f"Bearer {self.credential}".encode()
        self.upstream_authorization = f"Bearer {key}"
        self.path = url.path.rstrip("/")
        self.lock = threading.Lock()
        self.calls = []
        self.sockets = set()
        self.stopped = False

    @classmethod
    def bind_actor(cls, env):
        """Keep the upstream credential on the host for an isolated task."""
        route = cls(env.get("HG_AGENT_BASE_URL", ""), env.get("HG_AGENT_API_KEY")).start()
        env.update(HG_AGENT_BASE_URL=route.base_url, HG_AGENT_API_KEY=route.credential)
        return route

    def start(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.owner = self
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": .05}, daemon=True)
        try:
            self.thread.start()
        except BaseException:
            self.server.server_close()
            raise
        self.base_url = f"http://127.0.0.1:{self.server.server_port}{self.path}"
        return self

    def account(self):
        return {"transport": "inherited-loopback"}

    def report(self):
        with self.lock:
            return {"version": 1, "calls": [dict(call) for call in self.calls],
                    "complete": all(call["complete"] for call in self.calls), "errors": []}

    def stop(self):
        with self.lock:
            self.stopped = True
            for sock in self.sockets:
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
