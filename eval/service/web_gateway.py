#!/usr/bin/env python3
"""Host-side web search/fetch gateway for network-isolated task containers.

The ``web`` environment declaration is used instead of ``services`` because this is a
platform capability with host-side provider credentials, not a task-owned sidecar image.
The gateway is intentionally small and uses urllib so its host process needs no extra
package.  ``WebGateway`` is embedded by the runner and the CLI is useful for direct use.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager, suppress
from dataclasses import dataclass
import asyncio
import http.client
import ipaddress
import json
import os
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import BinaryIO

DEFAULT_SEARXNG_URL = "http://127.0.0.1:8888"
# The platform's existing host egress chain. This is deliberately the same hop used by
# checks (`docs/egress.md`), rather than a second proxy invented for web tasks.
DEFAULT_WEB_PROXY = "http://172.17.0.1:17890"
MAX_FETCH_BYTES = 2_000_000
TIMEOUT_S = 30
MAX_REDIRECTS = 5
_GATEWAY_PROXY = object()
_RESOLVE_STREAM_IPS = '''
import json, socket, sys
host, port = json.load(sys.stdin)
try:
    records = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
except socket.gaierror:
    raise SystemExit(1)
print(json.dumps([record[4][0] for record in records]))
'''


class ProviderError(RuntimeError):
    """A provider failed; ``status`` and ``bytes`` still belong in the record."""

    def __init__(self, message: str, *, status: int = 0, bytes_: int = 0):
        super().__init__(message)
        self.status = status
        self.bytes = bytes_


@contextmanager
def _fetch_phase(progress, event, *, deadline=None, **fields):
    outcome = {}
    started = time.monotonic()
    if progress is not None:
        progress(event, 'started', **fields)
    try:
        yield outcome
        if deadline is not None:
            _remaining(deadline)
    except Exception as exc:
        expired = deadline is not None and time.monotonic() >= deadline
        timeout = isinstance(exc, TimeoutError) or expired
        code = ('timeout' if timeout else 'dns_error' if isinstance(exc, socket.gaierror) else
                'tls_error' if isinstance(exc, ssl.SSLError) else
                'connection_error' if isinstance(exc, ConnectionError) else 'fetch_error')
        if progress is not None:
            progress(event, 'timeout' if timeout else 'failed', **fields, **outcome,
                     code=code, elapsed_s=time.monotonic() - started)
        if expired and not isinstance(exc, TimeoutError):
            raise TimeoutError('source request deadline exceeded') from exc
        raise
    else:
        if progress is not None:
            progress(event, 'completed', **fields, **outcome, elapsed_s=time.monotonic() - started)


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError('source request deadline exceeded')
    return remaining


def _resolve_stream_ips(host, port, deadline):
    if deadline is None:
        return [row[4][0] for row in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)]
    _remaining(deadline)
    try:
        return [str(ipaddress.ip_address(host))]
    except ValueError:
        pass

    # NSS/getaddrinfo has no cancellable deadline in Python. Run the same resolver
    # in a short-lived child so timed-out fetches leave no blocked worker threads.
    with subprocess.Popen([sys.executable, '-I', '-S', '-c', _RESOLVE_STREAM_IPS],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as resolver:
        try:
            output, _ = resolver.communicate(json.dumps([host, port]).encode(), timeout=_remaining(deadline))
        except BaseException as exc:
            resolver.kill()
            resolver.wait()
            if isinstance(exc, subprocess.TimeoutExpired):
                raise TimeoutError('source request deadline exceeded') from exc
            raise
        if resolver.returncode:
            raise socket.gaierror('fetch hostname resolution failed')
    return json.loads(output)


def _connect_pinned(addresses, port, deadline):
    last_error = None
    for address in addresses:
        remaining = _remaining(deadline)
        family = socket.AF_INET6 if ':' in address else socket.AF_INET
        peer = socket.socket(family, socket.SOCK_STREAM)
        try:
            peer.settimeout(remaining)
            peer.connect((address, port))
        except BaseException as exc:
            peer.close()
            if not isinstance(exc, OSError):
                raise
            last_error = exc
        else:
            return peer
    if last_error is not None:
        raise last_error
    raise socket.gaierror('fetch connection has no addresses')


class _SocketDeadline:
    """Interrupt stalled or trickling I/O even inside a buffered HTTP read."""

    def __init__(self, deadline):
        self.deadline = deadline
        self._peer = self._timer = None

    def watch(self, peer):
        # Keep a handle to the same TCP connection after SSL takes ownership of
        # the original descriptor, or HTTP hands it off to the response body.
        self._peer = peer.dup()
        timer = threading.Timer(_remaining(self.deadline), self._shutdown)
        timer.daemon = True
        timer.start()
        self._timer = timer

    def _shutdown(self):
        with suppress(OSError):
            self._peer.shutdown(socket.SHUT_RDWR)

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        if self._timer is not None:
            self._timer.cancel()
            self._timer.join()
        if self._peer is not None:
            self._peer.close()


def _json_request(url: str, payload: dict | None = None, headers: dict | None = None,
                  timeout: float = TIMEOUT_S, *, local_backend: bool = False) -> tuple[int, bytes]:
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data, headers=headers or {},
                                 method="POST" if data is not None else "GET")
    try:
        with _urlopen(req, timeout=timeout, local_backend=local_backend) as resp:
            return int(resp.status), resp.read()
    except urllib.error.HTTPError as exc:
        return int(exc.code), exc.read()


def _urlopen(req: urllib.request.Request, *, timeout: float = TIMEOUT_S,
             local_backend: bool = False):
    """Trusted provider transport. Only the configured SearXNG may bypass egress."""
    host = urllib.parse.urlsplit(req.full_url).hostname
    if local_backend and host in {"127.0.0.1", "localhost", "::1"}:
        return urllib.request.build_opener(urllib.request.ProxyHandler({}), _NoRedirect()).open(
            req, timeout=timeout)
    proxy = os.environ.get("HG_WEB_PROXY", DEFAULT_WEB_PROXY)
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    return opener.open(req, timeout=timeout)


def _public_target(url: str, deadline=None) -> tuple[str, int, str]:
    """Resolve once, reject every non-public answer, and return a pinned address."""
    if any(ord(c) <= 32 or ord(c) == 127 for c in url) or "\\" in url:
        raise ProviderError("fetch URL contains invalid characters")
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme.lower() not in {"http", "https"}:
        raise ProviderError("fetch URL must use http or https")
    if not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ProviderError("fetch URL requires a hostname and must not contain credentials")
    host = parsed.hostname.encode("idna").decode("ascii")
    if "%" in host:
        raise ProviderError("fetch URL must not contain an encoded or scoped hostname")
    port = parsed.port or (443 if parsed.scheme.lower() == "https" else 80)
    addresses = [ipaddress.ip_address(answer) for answer in _resolve_stream_ips(host, port, deadline)]
    if not addresses:
        raise ProviderError("fetch hostname has no addresses")
    # This host's resolver advertises an unroutable IPv6 sentinel (2001::1) alongside
    # usable A records. Pin one address family: a private address in the other family
    # cannot be selected by our connector, while every candidate in the selected family
    # still has to be public. IPv6-only names remain fully checked.
    ipv4 = [address for address in addresses if isinstance(address, ipaddress.IPv4Address)]
    selected = ipv4 or addresses
    for address in selected:
        embedded = getattr(address, "ipv4_mapped", None)
        # Transition mechanisms can route a seemingly global v6 address to private v4.
        transition = isinstance(address, ipaddress.IPv6Address) and any(
            address in ipaddress.ip_network(net) for net in
            ("64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32"))
        if (not address.is_global or address.is_multicast or transition
                or (embedded is not None and not embedded.is_global)):
            raise ProviderError(f"fetch destination is not public: {address}")
    return host, port, str(selected[0])


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _parse_explicit_proxy(url: str) -> urllib.parse.SplitResult:
    try:
        if any(ord(char) <= 32 or ord(char) == 127 or char in "\\?#" for char in url):
            raise ValueError
        parts = urllib.parse.urlsplit(url)
        if (parts.scheme != "http" or not parts.hostname or "%" in parts.hostname
                or parts.username is not None or parts.password is not None
                or parts.path not in ("", "/") or parts.netloc.endswith(":") or parts.port == 0):
            raise ValueError
    except ValueError:
        raise ValueError("Use an HTTP proxy URL without credentials or a path, such as "
                         "http://proxy.example:8080.") from None
    return parts


def validate_proxy_url(url: str) -> str:
    """Normalize an optional HTTP CONNECT proxy setting without opening a connection."""
    if not isinstance(url, str):
        raise ValueError("The proxy URL must be text.")
    url = url.strip()
    if url:
        _parse_explicit_proxy(url)
    return url


def _fetch_opener(host: str, port: int, address: str, proxy_url=_GATEWAY_PROXY):
    """Keep Host/TLS identity, but connect (also through CONNECT) to the checked IP.

    The proxy receives an IP, never the original hostname, so neither urllib nor the
    egress proxy can re-resolve the target after the policy check. NO_PROXY is ignored.
    """
    if proxy_url is _GATEWAY_PROXY:
        configured = os.environ.get("HG_WEB_PROXY", DEFAULT_WEB_PROXY)
        proxy = urllib.parse.urlsplit(configured) if configured else None
        if proxy and (proxy.scheme != "http" or not proxy.hostname or proxy.username):
            raise ProviderError("HG_WEB_PROXY must be an HTTP proxy without credentials")
    else:
        proxy = _parse_explicit_proxy(proxy_url) if proxy_url else None

    class PinnedHTTP(http.client.HTTPConnection):
        _fetch_progress = (None, {})
        _fetch_budget = None

        @property
        def _deadline(self):
            return self._fetch_budget.deadline if self._fetch_budget is not None else None

        def _refresh_timeout(self):
            if self._deadline is not None and self.sock is not None:
                self.sock.settimeout(_remaining(self._deadline))

        def connect(self):
            progress, fields = self._fetch_progress
            deadline = self._deadline
            if proxy:
                tunnel_host = f"[{address}]" if ":" in address else address
                self.set_tunnel(tunnel_host, port)
                destination = (proxy.hostname, proxy.port or 80)
            else:
                destination = (address, port)
            addresses = [address]
            if deadline is not None and proxy:
                with _fetch_phase(progress, 'web_dns', deadline=deadline, phase='proxy', **fields):
                    addresses = _resolve_stream_ips(*destination, deadline)
            with _fetch_phase(progress, 'web_connect', deadline=deadline, **fields):
                if deadline is None:
                    self.sock = socket.create_connection(destination, self.timeout)
                else:
                    self.sock = _connect_pinned(addresses, destination[1], deadline)
                    self._fetch_budget.watch(self.sock)
            if proxy:
                with _fetch_phase(progress, 'web_proxy', deadline=deadline, **fields):
                    self._refresh_timeout()
                    self._tunnel()

        def getresponse(self):
            progress, fields = self._fetch_progress
            response = None
            try:
                with _fetch_phase(progress, 'web_response', deadline=self._deadline, **fields) as received:
                    self._refresh_timeout()
                    response = super().getresponse()
                    if progress is not None:
                        received.update(status_code=response.status, bytes_total=response.length)
            except BaseException:
                if response is not None:
                    response.close()
                raise
            return response

    class PinnedHTTPS(PinnedHTTP):
        def connect(self):
            super().connect()
            progress, fields = self._fetch_progress
            with _fetch_phase(progress, 'web_tls', deadline=self._deadline, **fields):
                context = ssl.create_default_context()
                self._refresh_timeout()
                self.sock = context.wrap_socket(self.sock, server_hostname=host)

    def observed_connection(connection, req):
        observation = getattr(req, '_fetch_progress', None)
        budget = getattr(req, '_fetch_budget', None)
        if observation is None and budget is None:
            return connection

        def create(*args, **kwargs):
            client = connection(*args, **kwargs)
            if observation is not None:
                client._fetch_progress = observation
            client._fetch_budget = budget
            return client

        return create

    class HTTP(urllib.request.HTTPHandler):
        def http_open(self, req):
            return self.do_open(observed_connection(PinnedHTTP, req), req)

    class HTTPS(urllib.request.HTTPSHandler):
        def https_open(self, req):
            return self.do_open(observed_connection(PinnedHTTPS, req), req)

    return urllib.request.build_opener(urllib.request.ProxyHandler({}), HTTP(), HTTPS(),
                                       _NoRedirect())


@dataclass(frozen=True)
class FetchedPage:
    status: int
    url: str
    redirects: tuple[str, ...]
    content_type: str
    body: bytes


@dataclass(frozen=True)
class DownloadedPage:
    status: int
    url: str
    content_type: str
    bytes_written: int
    content_disposition: str = ""


@contextmanager
def _open_page(url, *, admit, deadline, proxy=_GATEWAY_PROXY, progress=None):
    status, bytes_ = 0, 0
    redirects = []
    for hop in range(MAX_REDIRECTS + 1):
        with _SocketDeadline(deadline) as budget:
            try:
                if admit is not None:
                    admit(url)
                fields = {'host': urllib.parse.urlsplit(url).hostname, 'attempt': hop + 1} if progress else {}
                with _fetch_phase(progress, 'web_dns', deadline=deadline, **fields):
                    host, port, address = _public_target(url, deadline)
                remaining = TIMEOUT_S if deadline is None else _remaining(deadline)
                req = urllib.request.Request(url, headers={"User-Agent": "HarnessGrad web gateway"})
                if progress is not None:
                    req._fetch_progress = (progress, fields)
                if deadline is not None:
                    req._fetch_budget = budget
                try:
                    response = _fetch_opener(host, port, address, proxy).open(req, timeout=remaining)
                except urllib.error.HTTPError as exc:
                    response = exc
            except (ProviderError, OSError, ValueError) as exc:
                if deadline is not None:
                    if isinstance(exc, TimeoutError):
                        raise
                    if (time.monotonic() >= deadline or
                            isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, TimeoutError)):
                        raise TimeoutError('source request deadline exceeded') from exc
                prefix = "fetch redirect rejected" if hop else "fetch failed"
                raise ProviderError(f"{prefix}: {exc}", status=status, bytes_=bytes_) from exc
            with response as resp:
                if deadline is not None:
                    _remaining(deadline)
                status = int(resp.code)
                if status not in {301, 302, 303, 307, 308}:
                    yield resp, url, tuple(redirects)
                    return
                redirect_bytes = len(resp.read(MAX_FETCH_BYTES)) if deadline is None else 0
                bytes_ += redirect_bytes
                location = resp.headers.get("Location")
                if not location:
                    raise ProviderError("fetch redirect has no Location", status=status, bytes_=redirect_bytes)
                if progress is not None:
                    progress('web_response', 'completed', **fields, phase='redirect', status_code=status)
                redirects.append(url)
                try:
                    if hop == MAX_REDIRECTS:
                        raise ProviderError("fetch redirect limit exceeded")
                    url = urllib.parse.urljoin(url, location)
                except (ProviderError, ValueError) as exc:
                    raise ProviderError(f"fetch redirect rejected: {exc}", status=status,
                                        bytes_=redirect_bytes) from exc
    raise AssertionError("unreachable")


def fetch_page(url: str, *, admit=None, timeout: float | None = None,
               max_bytes: int | None = None) -> FetchedPage:
    """Fetch pinned public HTTP data, optionally applying a task policy at every hop."""
    deadline = None if timeout is None else time.monotonic() + timeout
    limit = MAX_FETCH_BYTES if max_bytes is None else max_bytes + 1
    with _open_page(url, admit=admit, deadline=deadline) as (response, final_url, redirects):
        status = int(response.code)
        body = response.read(limit) if deadline is None else b"".join(_body_chunks(response, deadline, limit))
        if max_bytes is not None and len(body) > max_bytes:
            raise ProviderError("source exceeds the web page size limit", status=status, bytes_=len(body))
        return FetchedPage(status, final_url, redirects, response.headers.get("Content-Type", ""), body)


def download_page(url: str, output: BinaryIO, *, admit=None, timeout: float,
                  proxy=_GATEWAY_PROXY, progress=None) -> DownloadedPage:
    """Stream a pinned response, using an explicit proxy URL or None for direct access."""
    deadline = time.monotonic() + timeout
    with _open_page(url, admit=admit, deadline=deadline, proxy=proxy, progress=progress) as (response, final_url, hops):
        status = int(response.code)
        bytes_written = 0
        if status == http.client.PARTIAL_CONTENT:
            raise ProviderError("server returned an unsolicited partial response", status=status)
        if 200 <= status < 300:
            expected = response.length
            fields = {'host': urllib.parse.urlsplit(final_url).hostname, 'attempt': len(hops) + 1,
                      'status_code': status, 'bytes_total': expected}
            with _fetch_phase(progress, 'web_download', deadline=deadline, **fields) as outcome:
                outcome['bytes_received'] = 0
                download_started = time.monotonic()
                next_update = download_started + 1
                for chunk in _body_chunks(response, deadline):
                    output.write(chunk)
                    bytes_written += len(chunk)
                    outcome['bytes_received'] = bytes_written
                    if progress is not None and (now := time.monotonic()) >= next_update:
                        progress('web_download', 'progress', **fields, **outcome, elapsed_s=now - download_started)
                        next_update = now + 1
                if expected is not None and bytes_written != expected:
                    raise ProviderError("download ended before the declared length",
                                        status=status, bytes_=bytes_written)
        return DownloadedPage(status, final_url, response.headers.get("Content-Type", ""), bytes_written,
                              response.headers.get("Content-Disposition", ""))


def _body_chunks(response, deadline, limit=None):
    remaining_bytes = limit
    while remaining_bytes is None or remaining_bytes > 0:
        remaining = _remaining(deadline)
        sock = getattr(getattr(getattr(response, "fp", None), "raw", None), "_sock", None)
        if sock is not None:
            sock.settimeout(remaining)
        chunk = response.read1(65536 if remaining_bytes is None else min(65536, remaining_bytes))
        _remaining(deadline)
        if not chunk:
            return
        yield chunk
        if remaining_bytes is not None:
            remaining_bytes -= len(chunk)


def _fetch_url(url: str) -> tuple[int, bytes]:
    page = fetch_page(url)
    return page.status, page.body


def parse_searxng(payload: dict, num: int = 10) -> list[dict]:
    if (not isinstance(payload, dict) or not isinstance(payload.get("results"), list)
            or any(not isinstance(row, dict) for row in payload["results"])):
        raise ValueError("searxng response has invalid or missing results")
    if payload.get("unresponsive_engines") or payload.get("errors") or payload.get("error"):
        raise ValueError("searxng provider reported failed engines or an error")
    return [{"title": str(r.get("title", "")), "url": str(r.get("url", "")),
             "snippet": str(r.get("content", r.get("snippet", "")))}
            for r in (payload.get("results") or [])[:num]
            if r.get("url")]


def parse_serper(payload: dict, num: int = 10) -> list[dict]:
    if (not isinstance(payload, dict) or not isinstance(payload.get("organic"), list)
            or any(not isinstance(row, dict) for row in payload["organic"])
            or payload.get("error")):
        raise ValueError("serper response has invalid or missing organic results")
    return [{"title": str(r.get("title", "")), "url": str(r.get("link", "")),
             "snippet": str(r.get("snippet", ""))}
            for r in (payload.get("organic") or [])[:num]
            if r.get("link")]


def parse_keenable(payload: dict, num: int = 10) -> list[dict]:
    if (not isinstance(payload, dict) or not isinstance(payload.get("results"), list)
            or any(not isinstance(row, dict) for row in payload["results"])
            or payload.get("error")):
        raise ValueError("keenable response has invalid or missing results")
    return [{"title": str(r.get("title", "")), "url": str(r.get("url", "")),
             "snippet": str(r.get("snippet", ""))}
            for r in (payload.get("results") or [])[:num]
            if r.get("url")]


def parse_fetched(status: int, url: str, body: bytes) -> dict:
    text = body.decode("utf-8", errors="replace")
    return {"url": url, "status": status, "text": text, "bytes": len(body)}


def selected_providers() -> tuple[str, str, str | None]:
    search = os.environ.get("HG_WEB_SEARCH", "searxng").lower()
    fetch = os.environ.get("HG_WEB_FETCH", "http").lower()
    if search not in {"searxng", "serper", "keenable", "google", "none"}:
        raise ValueError(f"unknown HG_WEB_SEARCH provider {search!r}")
    if fetch not in {"http", "crawl4ai", "jina"}:
        raise ValueError(f"unknown HG_WEB_FETCH provider {fetch!r}")
    # Both adapters own navigation and DNS resolution outside this process. Until they
    # can expose every redirect and resolved address to the same policy as `_fetch_url`,
    # refusing them is the only honest SSRF contract. Operators can select `http`, whose
    # resolver and connection are pinned here.
    if fetch in {"crawl4ai", "jina"}:
        raise ValueError(f"{fetch} fetch provider is unavailable: SSRF policy requires "
                         "the pinned HTTP fetch provider")
    missing = {"serper": ["SERPER_API_KEY"],
               "keenable": ["KEENABLE_API_KEY"],
               "google": ["GOOGLE_API_KEY", "GOOGLE_CSE_ID"],
               "jina": ["JINA_API_KEY"]}
    required = missing.get(search, []) + missing.get(fetch, [])
    absent = [name for name in required if not os.environ.get(name)]
    if absent:
        provider = search if search in missing and not os.environ.get(missing[search][0]) else fetch
        raise ValueError(f"{provider} provider selected but required key(s) absent: {', '.join(absent)}")
    if fetch == "crawl4ai":
        try:
            import crawl4ai  # noqa: F401
        except ImportError as exc:
            raise ValueError("crawl4ai provider selected but crawl4ai is not installed") from exc
    endpoint = os.environ.get("HG_WEB_SEARXNG_URL", DEFAULT_SEARXNG_URL) if search == "searxng" else None
    return search, fetch, endpoint


class WebGateway:
    def __init__(self, *, bind_host: str = "127.0.0.1", port: int = 0,
                 record_path: str | Path | None = None,
                 enable_search: bool = True, enable_fetch: bool = True):
        self.bind_host, self.port = bind_host, port
        self.record_path = Path(record_path) if record_path else None
        self.search, self.fetch, self.searxng_url = selected_providers()
        self.enable_search, self.enable_fetch = enable_search, enable_fetch
        self._lock = threading.Lock()
        gateway = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                return

            def _send(self, status: int, obj: dict):
                data = json.dumps(obj, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers(); self.wfile.write(data)

            def _body(self):
                n = int(self.headers.get("Content-Length", "0"))
                return json.loads(self.rfile.read(n) or b"{}")

            def do_GET(self):
                if self.path == "/health":
                    self._send(200, {"ok": True, "search": gateway.search, "fetch": gateway.fetch})
                else:
                    self._send(404, {"error": "not found"})

            def do_POST(self):
                try:
                    payload = self._body()
                    if self.path == "/search":
                        if not gateway.enable_search:
                            self._send(404, {"error": "search was not declared for this task"}); return
                        result = gateway.search_request(str(payload["query"]), int(payload.get("num", 10)))
                    elif self.path == "/fetch":
                        if not gateway.enable_fetch:
                            self._send(404, {"error": "fetch was not declared for this task"}); return
                        result = gateway.fetch_request(str(payload["url"]), payload.get("query"))
                    else:
                        self._send(404, {"error": "not found"}); return
                    self._send(200, result)
                except ProviderError as exc:
                    self._send(502, {"error": str(exc), "status": "error",
                                     "upstream_status": exc.status, "bytes": exc.bytes})
                except (KeyError, ValueError, urllib.error.URLError) as exc:
                    self._send(502, {"error": str(exc)})
                except Exception as exc:  # provider failures must be visible to the task
                    self._send(502, {"error": f"{type(exc).__name__}: {exc}"})

        self.server = ThreadingHTTPServer((bind_host, port), Handler)
        self.port = self.server.server_address[1]
        self._thread = None

    @property
    def url(self) -> str:
        return f"http://{self.bind_host}:{self.port}"

    def _record(self, kind: str, target: str, status: int, bytes_: int,
                error: str | None = None):
        if not self.record_path: return
        row = {"timestamp": time.time(), "kind": kind, "url": target,
               "provider": self.search if kind == "search" else self.fetch,
               "status": status, "bytes": bytes_, "error": error}
        self.record_path.parent.mkdir(parents=True, exist_ok=True)
        with self._lock, self.record_path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    def search_request(self, query: str, num: int = 10) -> dict:
        num = max(1, min(int(num), 50))
        status, body, results = 0, b"", []
        error = None
        try:
            if self.search == "none":
                status = 200
            elif self.search == "searxng":
                status, body = _json_request(
                    (self.searxng_url or DEFAULT_SEARXNG_URL).rstrip("/") + "/search?" +
                    urllib.parse.urlencode({"q": query, "format": "json"}),
                    local_backend=True)
                if status >= 400:
                    raise ProviderError(f"searxng returned HTTP {status}", status=status,
                                        bytes_=len(body))
                payload = json.loads(body)
                failed = (payload.get("unresponsive_engines") or payload.get("errors")
                          or payload.get("error")) if isinstance(payload, dict) else None
                if failed:
                    raise ProviderError(
                        f"searxng provider reported failed engines: {failed!s}",
                        status=status, bytes_=len(body))
                results = parse_searxng(payload, num)
            elif self.search == "serper":
                status, body = _json_request(
                    "https://google.serper.dev/search", {"q": query, "num": num},
                    {"X-API-KEY": os.environ["SERPER_API_KEY"],
                     "Content-Type": "application/json"})
                if status >= 400:
                    raise ProviderError(f"serper returned HTTP {status}", status=status,
                                        bytes_=len(body))
                results = parse_serper(json.loads(body), num)
            elif self.search == "keenable":
                status, body = _json_request(
                    "https://api.keenable.ai/v1/search", {"query": query, "max_results": num},
                    {"X-API-Key": os.environ["KEENABLE_API_KEY"],
                     "Content-Type": "application/json"})
                if status >= 400:
                    raise ProviderError(f"keenable returned HTTP {status}", status=status,
                                        bytes_=len(body))
                results = parse_keenable(json.loads(body), num)
            else:
                url = "https://www.googleapis.com/customsearch/v1?" + urllib.parse.urlencode({
                    "key": os.environ["GOOGLE_API_KEY"], "cx": os.environ["GOOGLE_CSE_ID"],
                    "q": query, "num": num})
                status, body = _json_request(url)
                if status >= 400:
                    raise ProviderError(f"google returned HTTP {status}", status=status,
                                        bytes_=len(body))
                payload = json.loads(body)
                if (not isinstance(payload, dict) or payload.get("error")
                        or not isinstance(payload.get("searchInformation"), dict)
                        or not isinstance(payload.get("items", []), list)):
                    raise ValueError("google response has invalid search results")
                results = parse_serper({"organic": [
                    {"title": x.get("title"), "link": x.get("link"),
                     "snippet": x.get("snippet")} for x in payload.get("items", [])]}, num)
            return {"results": results}
        except ProviderError as exc:
            error = str(exc)
            raise
        except (OSError, ValueError, TypeError, AttributeError) as exc:
            error = f"{self.search} provider failed: {exc}"
            raise ProviderError(f"{self.search} provider failed: {exc}", status=status,
                                bytes_=len(body)) from exc
        finally:
            self._record("search", query, status, len(body), error)

    def fetch_request(self, url: str, query: str | None = None) -> dict:
        status, body, target = 0, b"", url
        error, failure_bytes = None, 0
        try:
            scheme = urllib.parse.urlparse(url).scheme.lower()
            if scheme not in {"http", "https"}:
                raise ProviderError(f"fetch URL must use http or https, got {scheme or 'none'}")
            if self.fetch == "http":
                status, body = _fetch_url(url)
            elif self.fetch == "jina":
                req = urllib.request.Request("https://r.jina.ai/" + url,
                    headers={"Authorization": "Bearer " + os.environ["JINA_API_KEY"]})
                with _urlopen(req, timeout=TIMEOUT_S) as resp:
                    status, body = int(resp.status), resp.read(MAX_FETCH_BYTES + 1)
            else:
                from crawl4ai import AsyncWebCrawler

                async def crawl():
                    async with AsyncWebCrawler() as crawler:
                        return await crawler.arun(url=url)

                result = asyncio.run(crawl())
                status = 200
                body = (result.markdown or result.cleaned_html or "").encode("utf-8")
            body = body[:MAX_FETCH_BYTES]
            return parse_fetched(status, target, body)
        except urllib.error.HTTPError as exc:
            status, body = int(exc.code), exc.read(MAX_FETCH_BYTES)
            return parse_fetched(status, target, body)
        except ProviderError as exc:
            status, failure_bytes, error = exc.status, exc.bytes, str(exc)
            raise
        except (OSError, ValueError, RuntimeError) as exc:
            error = f"{self.fetch} provider failed: {exc}"
            raise ProviderError(f"{self.fetch} provider failed: {exc}", status=status,
                                bytes_=len(body)) from exc
        finally:
            self._record("fetch", url, status, max(len(body), failure_bytes), error)

    def start(self):
        self._thread = threading.Thread(target=self.server.serve_forever, daemon=True); self._thread.start(); return self

    def stop(self):
        self.server.shutdown(); self.server.server_close()
        if self._thread: self._thread.join(timeout=5)


def main(argv=None):
    ap = argparse.ArgumentParser(); ap.add_argument("--bind", default="127.0.0.1"); ap.add_argument("--port", type=int, default=8787); ap.add_argument("--record"); args = ap.parse_args(argv)
    try: gateway = WebGateway(bind_host=args.bind, port=args.port, record_path=args.record).start()
    except ValueError as exc: print(str(exc), file=sys.stderr); return 2
    print(gateway.url, flush=True)
    try:
        while True: time.sleep(3600)
    except KeyboardInterrupt: gateway.stop()
    return 0

if __name__ == "__main__": raise SystemExit(main())
