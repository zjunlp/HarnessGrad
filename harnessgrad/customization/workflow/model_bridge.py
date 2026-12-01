"""Fixed-upstream model HTTP bridge for the existing isolated native model route.

The actor gets a per-bridge token and an isolated loopback route. Only model POST
paths on the configured upstream are forwarded; this is not a web proxy. Transport
statuses (including 429) pass through without adding retries or switching models.
"""
from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
import json
import secrets
import threading
import time
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ModelBridge:
    def __init__(self, upstream, api_key, *, timeout, model=None, thinking=None):
        if thinking not in (None, 'enabled', 'disabled'):
            raise ValueError('thinking must be enabled or disabled when explicitly configured')
        parts = urlsplit(upstream)
        if (parts.scheme not in ('http', 'https') or not parts.hostname
                or parts.username or parts.password or parts.query or parts.fragment):
            raise ValueError('invalid fixed model upstream')
        self.upstream = upstream.rstrip('/')
        self.prefix = parts.path.rstrip('/')
        self.api_key = api_key
        self.token = secrets.token_urlsafe(24)
        self.timeout = timeout
        self.requests = 0
        self.statuses = []
        self.opener = build_opener(NoRedirect())
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *args):
                pass

            def do_POST(self):
                self.close_connection = True
                parsed = urlsplit(self.path)
                allowed = {owner.prefix + '/' + name for name in
                           ('chat/completions', 'completions', 'responses', 'messages')}
                if parsed.scheme or parsed.netloc or parsed.query or parsed.path not in allowed:
                    self.send_error(403, 'model path not allowed')
                    return
                if self.headers.get('Authorization') != 'Bearer ' + owner.token:
                    self.send_error(403, 'invalid model route token')
                    return
                try:
                    length = int(self.headers.get('Content-Length', '-1'))
                except ValueError:
                    length = -1
                if not 0 <= length <= 8 * 1024 * 1024 or self.headers.get('Transfer-Encoding'):
                    self.send_error(400, 'invalid model request length')
                    return
                self.connection.settimeout(owner.timeout)
                body = self.rfile.read(length)
                if len(body) != length:
                    return
                if model is not None:
                    try:
                        selected = json.loads(body).get('model')
                    except (ValueError, AttributeError):
                        selected = None
                    if selected != model:
                        self.send_error(403, 'model differs from configured actor')
                        return
                suffix = parsed.path[len(owner.prefix):]
                if thinking is not None:
                    if suffix != '/chat/completions':
                        self.send_error(400, 'thinking configuration requires chat/completions')
                        return
                    try:
                        payload = json.loads(body)
                        payload['thinking'] = {'type': thinking}
                        body = json.dumps(payload).encode()
                    except (ValueError, TypeError):
                        self.send_error(400, 'invalid model request')
                        return
                request = Request(owner.upstream + suffix, data=body, method='POST', headers={
                    'Authorization': 'Bearer ' + owner.api_key,
                    'Content-Type': self.headers.get('Content-Type', 'application/json'),
                    'Accept': self.headers.get('Accept', 'application/json')})
                deadline = time.monotonic() + owner.timeout
                owner.requests += 1
                try:
                    try:
                        response = owner.opener.open(request, timeout=owner.timeout)
                    except HTTPError as exc:
                        response = exc
                    with response:
                        owner.statuses.append(response.status)
                        self.send_response(response.status)
                        self.send_header('Content-Type', response.headers.get('Content-Type', 'application/json'))
                        self.send_header('Connection', 'close')
                        for header in ('retry-after', 'retry-after-ms', 'x-should-retry'):
                            if response.headers.get(header):
                                self.send_header(header, response.headers[header])
                        self.end_headers()
                        while True:
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                break
                            sock = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
                            if sock is not None:
                                sock.settimeout(remaining)
                            chunk = response.read1(65536)
                            if not chunk:
                                break
                            self.wfile.write(chunk)
                            self.wfile.flush()
                except OSError:
                    # Disconnect/timeout ends this request. No provider body or
                    # credential is logged, and no extra retry is initiated here.
                    self.close_connection = True

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.url = f'http://127.0.0.1:{self.server.server_port}' + self.prefix

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *args):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


@contextmanager
def actor_model_route(config):
    upstream = os.environ.get('HG_AGENT_BASE_URL', '')
    if (config['protocol']['network'] != 'none' or not upstream.startswith(('http://', 'https://'))
            or os.environ.get('HG_AGENT_BACKEND', 'mock') == 'mock'):
        yield None
        return
    from harnessgrad import config as platform_config
    key = os.environ.get('HG_AGENT_API_KEY', '')
    with ModelBridge(upstream, key, timeout=config['execution']['request_timeout_s'],
                     model=os.environ.get('HG_AGENT_MODEL'),
                     thinking=os.environ.get('HG_AGENT_THINKING') or None) as bridge:
        os.environ['HG_AGENT_BASE_URL'] = bridge.url
        os.environ['HG_AGENT_API_KEY'] = bridge.token
        platform_config.reset()
        try:
            yield {'transport': 'fixed-upstream-model-bridge', 'upstream': upstream,
                   'thinking': os.environ.get('HG_AGENT_THINKING') or None}
        finally:
            os.environ['HG_AGENT_BASE_URL'] = upstream
            os.environ['HG_AGENT_API_KEY'] = key
            platform_config.reset()
