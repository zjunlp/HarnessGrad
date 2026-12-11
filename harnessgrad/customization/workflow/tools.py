"""Role-scoped MCP and model endpoints on one private Unix socket."""
from __future__ import annotations

from collections.abc import Callable, Mapping
from contextvars import ContextVar
from dataclasses import dataclass, field
from http.client import HTTPConnection, HTTPException, HTTPSConnection, _MAXLINE
from http.server import BaseHTTPRequestHandler
import io
import json
import os
from pathlib import Path
import re
import resource
import secrets
import socket
from socketserver import ThreadingUnixStreamServer
import sys
from threading import Event, Lock, Thread
from urllib.parse import urlsplit

from .activity import _secret_pattern


_MCP_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26")
_MODEL_PATHS = {"/v1/chat/completions": "/chat/completions", "/v1/responses": "/responses"}
_request_cancelled: ContextVar[Event | None] = ContextVar("request_cancelled", default=None)

# RFC 9112 chunk extensions can contain quoted semicolons and escaped quotes.
_TOKEN = rb"[!#$%&'*+.^_`|~0-9A-Za-z-]+"
_QUOTED = rb'"(?:[\t !#-\[\]-~\x80-\xff]|\\[\t !-~\x80-\xff])*"'
_CHUNK = re.compile(
    rb"([0-9a-fA-F]+)(?:[ \t]*;[ \t]*" + _TOKEN
    + rb"(?:[ \t]*=[ \t]*(?:" + _TOKEN + rb"|" + _QUOTED + rb"))?)*"
)
_CREDENTIAL = re.compile(
    r"""(?ix)
    \b(?:bearer|basic)\s+[^\s,;'"]+ |
    \b(?:x[-_])?(?:api[-_ ]?key|access[-_ ]?token|token|secret|password|authorization)\b
    ['"]?\s*[:=]\s*['"]?(?:(?:bearer|basic)\s+)?[^\s&;,?'"]+ |
    \bsk-[\w-]+
    """
)


def _request_budget() -> int:
    """Base admission on memory available to this process, not a model token guess.

    Allow for the materialized JSON tree, decoded text and the upstream copy.
    A byte of highly nested JSON can cost far more than a byte of text: reserve
    one empty-dict header per wire byte as a conservative CPython allocation
    estimate. Never allocate the amount announced by a client in advance.
    """
    page = os.sysconf("SC_PAGE_SIZE")
    limits = [os.sysconf("SC_AVPHYS_PAGES") * page]
    address_space, _ = resource.getrlimit(resource.RLIMIT_AS)
    if address_space != resource.RLIM_INFINITY:
        used = int(Path("/proc/self/statm").read_text().split()[0]) * page
        limits.append(address_space - used)
    # A cgroup limit may be inherited from any ancestor of the current scope.
    root = Path("/sys/fs/cgroup")
    try:
        for line in Path("/proc/self/cgroup").read_text().splitlines():
            if line.startswith("0::/"):
                group = (root / line.removeprefix("0::/")).resolve()
                while group.is_relative_to(root):
                    maximum = group / "memory.max"
                    if maximum.exists() and (cap := maximum.read_text().strip()) != "max":
                        limits.append(int(cap) - int((group / "memory.current").read_text()))
                    group = group.parent
    except OSError:
        # Memory accounting is optional on hosts without the v2 controller.
        pass
    return max(0, min(limits)) // sys.getsizeof({})


class _BodyTooLarge(ValueError):
    pass


def _append_body(stream, body, size, budget):
    if size > budget - len(body):
        raise _BodyTooLarge()
    while size:
        block = stream.read(min(size, io.DEFAULT_BUFFER_SIZE))
        if not block:
            raise ValueError("Truncated HTTP request body")
        body.extend(block)
        size -= len(block)


def _http_line(stream):
    # Match the surrounding stdlib HTTP parser's framing-line budget.
    line = stream.readline(_MAXLINE + 1)
    if len(line) > _MAXLINE or not line.endswith(b"\r\n"):
        raise ValueError("Invalid chunk or trailer line")
    return line[:-2]


def _chunked_body(stream, budget):
    body = bytearray()
    while True:
        match = _CHUNK.fullmatch(_http_line(stream))
        if not match:
            raise ValueError("Invalid chunk header")
        size = int(match[1], 16)
        if not size:
            break
        _append_body(stream, body, size, budget)
        if stream.read(2) != b"\r\n":
            raise ValueError("Invalid chunk terminator")
    # Trailers are consumed, never merged into the authenticated request.
    while trailer := _http_line(stream):
        name, separator, value = trailer.partition(b":")
        if (not separator or not re.fullmatch(_TOKEN, name)
                or name.lower() in (b"content-length", b"transfer-encoding", b"authorization", b"host")
                or re.search(rb"[\x00-\x08\x0a-\x1f\x7f]", value)):
            raise ValueError("Invalid request trailer")
    return body


def request_cancelled() -> bool:
    """Return whether the current MCP caller abandoned this tool request."""
    event = _request_cancelled.get()
    return event is not None and event.is_set()


@dataclass(frozen=True)
class Tool:
    description: str
    schema: dict
    handler: Callable[[dict], dict]


@dataclass(frozen=True)
class ModelRoute:
    base_url: str
    model: str
    api_key: str | None = field(default=None, repr=False)
    timeout: float | None = None

    def __post_init__(self):
        url = urlsplit(self.base_url)
        try:
            url.port
        except ValueError as exc:
            raise ValueError("Invalid model endpoint port") from exc
        if (url.scheme not in ("http", "https") or not url.hostname
                or url.username is not None or url.password is not None or url.query or url.fragment):
            raise ValueError("Pi needs a fixed HTTP(S) model base URL without credentials or query parameters")
        if not self.model.strip():
            raise ValueError("Pi needs a configured model name")


def _check_arguments(value, schema, path="tool arguments"):
    """Check the JSON Schema fields used by the workflow's tool declarations."""
    if "enum" in schema and value not in schema["enum"]:
        raise ValueError(f"{path} must be one of {schema['enum']}")
    expected = schema.get("type")
    kinds = {"object": dict, "array": list, "string": str, "integer": int, "boolean": bool}
    if expected in kinds and type(value) is not kinds[expected]:
        raise ValueError(f"{path} must be {expected}")
    if expected == "array":
        for index, item in enumerate(value):
            _check_arguments(item, schema.get("items", {}), f"{path}[{index}]")
    elif expected == "object":
        properties = schema.get("properties", {})
        missing = [key for key in schema.get("required", ()) if key not in value]
        if missing:
            raise ValueError(f"Required arguments: {', '.join(missing)}")
        if schema.get("additionalProperties") is False and (unknown := value.keys() - properties.keys()):
            raise ValueError(f"Unknown arguments: {', '.join(sorted(unknown))}")
        for key, declaration in properties.items():
            if key in value:
                _check_arguments(value[key], declaration, key)


class _GatewayServer(ThreadingUnixStreamServer):
    daemon_threads = True

    def process_request(self, request, client_address):
        self.gateway.track(request)
        super().process_request(request, client_address)

    def close_request(self, request):
        self.gateway.untrack(request)
        super().close_request(request)

    def handle_error(self, request, client_address):
        # Request bodies, header values and paths need not appear in host logs.
        pass


class SessionGateway:
    """Host-owned services for one Pi role. The Unix socket and token are per launch."""

    def __init__(self, socket_path: Path | str, tools: Mapping[str, Tool], model: ModelRoute | None,
                 *, token: str | None = None):
        self.socket_path = Path(socket_path).absolute()
        self.tools = dict(tools)
        self.model = model
        self.token = token or secrets.token_urlsafe(32)
        self._secrets = _secret_pattern({"ROLE_TOKEN": self.token, "UPSTREAM_KEY": model.api_key if model else ""})
        self.cancelled = Event()
        self._lock = Lock()
        self._sockets: set[socket.socket] = set()
        self._requests: dict[str | int, Event] = {}
        self._server = None
        self._thread = None

    def __enter__(self):
        server = _GatewayServer(str(self.socket_path), _Handler)
        server.gateway = self
        try:
            self.socket_path.chmod(0o600)
            self._thread = Thread(target=server.serve_forever, daemon=True)
            self._thread.start()
        except BaseException:
            server.server_close()
            self.socket_path.unlink(missing_ok=True)
            raise
        self._server = server
        return self

    def __exit__(self, *args):
        self.cancel()
        self._server.shutdown()
        self._server.server_close()
        self._thread.join()
        self.socket_path.unlink(missing_ok=True)

    def track(self, sock: socket.socket):
        with self._lock:
            if self.cancelled.is_set():
                self._stop_socket(sock)
            self._sockets.add(sock)

    def untrack(self, sock: socket.socket):
        with self._lock:
            self._sockets.discard(sock)

    @staticmethod
    def _stop_socket(sock: socket.socket):
        try:
            sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def cancel(self):
        """Interrupt open HTTP streams and notify tools that are waiting on results."""
        with self._lock:
            self.cancelled.set()
            for request in self._requests.values():
                request.set()
            for sock in self._sockets:
                self._stop_socket(sock)

    def cancel_request(self, request_id):
        if type(request_id) in (str, int):
            with self._lock:
                if event := self._requests.get(request_id):
                    event.set()

    def redact(self, text: str) -> str:
        return _CREDENTIAL.sub("[redacted]", self._secrets.sub("[redacted]", text))

    def call_tool(self, request_id: str | int, tool: Tool, arguments: dict) -> dict:
        cancelled = Event()
        with self._lock:
            if self.cancelled.is_set() or request_id in self._requests:
                return _mcp_text("This request is cancelled or already in progress", error=True)
            self._requests[request_id] = cancelled
        context = _request_cancelled.set(cancelled)
        try:
            _check_arguments(arguments, tool.schema)
            result = tool.handler(arguments)
            return _mcp_text(json.dumps(result, ensure_ascii=False))
        except ValueError as exc:
            return _mcp_text(self.redact(str(exc)), error=True)
        except Exception:
            return _mcp_text("Tool execution failed", error=True)
        finally:
            _request_cancelled.reset(context)
            with self._lock:
                self._requests.pop(request_id, None)


def _mcp_text(message: str, *, error: bool = False):
    return {"content": [{"type": "text", "text": message}], "isError": error}


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    @property
    def gateway(self) -> SessionGateway:
        return self.server.gateway

    def log_message(self, *args):
        pass

    def _reply(self, status, body=None, *, headers=()):
        data = b"" if body is None else json.dumps(body, ensure_ascii=False).encode()
        self.close_connection = True
        self.send_response(status)
        if data:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        if data:
            self.wfile.write(data)

    def _authorized(self):
        origin = self.headers.get("Origin")
        if origin:
            try:
                address = urlsplit(origin)
                permitted = address.scheme == "http" and address.hostname in ("127.0.0.1", "localhost", "::1")
            except ValueError:
                permitted = False
            if not permitted:
                self._reply(403, {"error": "Origin not allowed"})
                return False
        expected = ("Bearer " + self.gateway.token).encode()
        actual = self.headers.get("Authorization", "").encode()
        if not secrets.compare_digest(actual, expected):
            self._reply(403, {"error": "Role token not accepted"})
            return False
        return True

    def do_GET(self):
        if not self._authorized():
            return
        if self.path == "/mcp":
            self._reply(405, headers=(("Allow", "POST"),))
        elif self.path == "/v1/models" and (route := self.gateway.model):
            self._reply(200, {"object": "list", "data": [{"id": route.model, "object": "model"}]})
        else:
            self._reply(404, {"error": "Route not available"})

    def _read_json(self):
        lengths = [value.strip(" \t") for value in self.headers.get_all("Content-Length", [])]
        encodings = self.headers.get_all("Transfer-Encoding", [])
        if encodings:
            if (lengths or len(encodings) != 1 or encodings[0].strip(" \t").lower() != "chunked"
                    or self.request_version != "HTTP/1.1"):
                raise ValueError("Ambiguous or unsupported transfer encoding")
            return json.loads(_chunked_body(self.rfile, _request_budget()))
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]+", lengths[0]):
            raise ValueError("Expected one byte length for a JSON request")
        body = bytearray()
        _append_body(self.rfile, body, int(lengths[0]), _request_budget())
        return json.loads(body)

    def do_POST(self):
        if not self._authorized():
            return
        if self.path != "/mcp" and (self.path not in _MODEL_PATHS or self.gateway.model is None):
            self._reply(404, {"error": "Route not available"})
            return
        try:
            data = self._read_json()
        except _BodyTooLarge:
            self._reply(413, {"error": {"message": "Request exceeds the gateway's available JSON memory budget"}})
            return
        except (ValueError, OverflowError, RecursionError):
            self._reply(400, {"error": "Invalid JSON request"})
            return
        if self.path == "/mcp":
            self._mcp(data)
        else:
            self._model(data)

    def _mcp(self, data):
        def send_rpc(status, request_id, **message):
            self._reply(status, {"jsonrpc": "2.0", "id": request_id, **message})

        if not isinstance(data, dict) or data.get("jsonrpc") != "2.0" or not isinstance(data.get("method"), str):
            send_rpc(400, None, error={"code": -32600, "message": "Invalid MCP request"})
            return
        method, request_id, params = data["method"], data.get("id"), data.get("params", {})
        if not isinstance(params, dict) or ("id" in data and type(request_id) not in (str, int)):
            send_rpc(400, None, error={"code": -32602, "message": "Invalid MCP parameters"})
            return
        version = self.headers.get("MCP-Protocol-Version")
        if version is not None and version not in _MCP_VERSIONS and method != "initialize":
            send_rpc(400, request_id, error={"code": -32602, "message": "Unsupported MCP protocol version"})
            return
        if "id" not in data:
            if method == "notifications/cancelled":
                self.gateway.cancel_request(params.get("requestId"))
            self._reply(202)
            return
        if method == "initialize":
            requested = params.get("protocolVersion")
            result = {
                "protocolVersion": requested if requested in _MCP_VERSIONS else _MCP_VERSIONS[0],
                "serverInfo": {"name": "harnessgrad-customization", "version": "1.0"},
                "capabilities": {"tools": {}},
            }
        elif method == "ping":
            result = {}
        elif method == "tools/list":
            result = {"tools": [
                {"name": name, "description": tool.description, "inputSchema": tool.schema}
                for name, tool in self.gateway.tools.items()
            ]}
        elif method == "tools/call":
            name, arguments = params.get("name"), params.get("arguments", {})
            tool = self.gateway.tools.get(name) if isinstance(name, str) else None
            if tool is None or not isinstance(arguments, dict):
                send_rpc(200, request_id, error={"code": -32602, "message": "Tool or arguments not available"})
                return
            result = self.gateway.call_tool(request_id, tool, arguments)
        else:
            send_rpc(200, request_id, error={"code": -32601, "message": "MCP method not available"})
            return
        send_rpc(200, request_id, result=result)

    def _provider_error(self, response):
        """Forward typed diagnostics without echoing credentials or request dumps."""
        reason, _ = self.responses.get(response.status, ("Model endpoint error", ""))
        fallback = {"message": f"Model endpoint returned {response.status} ({reason})"}
        # Treat diagnostics as HTTP metadata. Read at most one stdlib HTTP
        # line budget and refuse truncated JSON rather than leaking fragments.
        try:
            raw = response.read(_MAXLINE + 1)
            if not raw or len(raw) > _MAXLINE:
                return fallback
            try:
                payload = json.loads(raw)
            except ValueError:
                if response.headers.get_content_type() != "text/plain":
                    return fallback
                payload = {"message": raw.decode("utf-8")}
        except (OSError, HTTPException, UnicodeError, RecursionError):
            return fallback
        if not isinstance(payload, dict):
            return fallback
        error = payload.get("error", payload)
        if isinstance(error, str):
            error = {"message": error, "code": payload.get("code")}
        if not isinstance(error, dict):
            return fallback
        public = {}
        for key in ("code", "type", "param", "message"):
            value = error.get(key)
            if isinstance(value, str) and value:
                public[key] = self.gateway.redact(value)
            elif key == "code" and type(value) is int:
                public[key] = value
        if "message" not in public:
            public["message"] = str(public.get("code", fallback["message"]))
        # Redaction markers can expand very short keys. Bound the result too.
        if len(json.dumps({"error": public}, ensure_ascii=False).encode()) > _MAXLINE:
            return fallback
        return public

    def _model(self, data):
        route = self.gateway.model
        if not isinstance(data, dict) or data.get("model") != route.model:
            self._reply(403, {"error": {"message": "Request must use the configured model"}})
            return
        tools = data.get("tools") or []
        if (not isinstance(tools, list) or any(not isinstance(tool, dict) or tool.get("type") != "function"
                                               for tool in tools)
                or data.get("previous_response_id") or data.get("conversation")):
            self._reply(400, {"error": {"message": "Use local function tools and a self-contained model request"}})
            return
        if self.path == "/v1/responses":
            data["store"] = False
        upstream = urlsplit(route.base_url)
        connection_type = HTTPSConnection if upstream.scheme == "https" else HTTPConnection
        headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
        if route.api_key:
            headers["Authorization"] = "Bearer " + route.api_key
        connection = connection_type(upstream.hostname, upstream.port, timeout=route.timeout)
        route_path = upstream.path.rstrip("/") + _MODEL_PATHS[self.path]
        started_response = False
        upstream_socket = None
        try:
            connection.connect()
            upstream_socket = connection.sock
            self.gateway.track(upstream_socket)
            connection.request("POST", route_path, body=json.dumps(data).encode(), headers=headers)
            with connection.getresponse() as response:
                if not 200 <= response.status < 300:
                    extra_headers = []
                    for key in ("Retry-After", "Retry-After-Ms", "X-Should-Retry"):
                        value = response.getheader(key)
                        if (value and "\r" not in value and "\n" not in value
                                and self.gateway.redact(value) == value):
                            extra_headers.append((key, value))
                    status = response.status if 400 <= response.status < 600 else 502
                    self._reply(status, {"error": self._provider_error(response)}, headers=extra_headers)
                    return
                self.close_connection = True
                self.send_response(response.status)
                self.send_header("Connection", "close")
                for key in ("Content-Type", "Content-Encoding"):
                    if value := response.getheader(key):
                        self.send_header(key, value)
                self.end_headers()
                started_response = True
                while chunk := response.read1(65536):
                    self.wfile.write(chunk)
                    self.wfile.flush()
        except (OSError, ValueError, HTTPException):
            if not started_response and not self.gateway.cancelled.is_set():
                self._reply(502, {"error": {"message": "Cannot reach the configured model endpoint"}})
        finally:
            if upstream_socket is not None:
                self.gateway.untrack(upstream_socket)
            connection.close()
