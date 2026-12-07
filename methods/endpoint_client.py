"""Bounded, credential-safe JSON endpoint transport using only the stdlib.

Supports Chat Completions and Responses paths; this is not a general SDK.
The system's standard proxy and CA configuration is honored. Redirects are
refused so an Authorization header cannot be forwarded to another destination.
"""
from __future__ import annotations

import http.client
import json
import math
import socket
import time
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import timezone
from email.utils import parsedate_to_datetime
from types import SimpleNamespace
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

MAX_RESPONSE_BYTES = 8 * 1024 * 1024
MAX_RETRIES = 2
_TRANSPORT_OBSERVER = ContextVar('method_endpoint_transport_observer', default=None)


@contextmanager
def observe_transport(observer):
    """Receive safe transport status for requests in this context."""
    token = _TRANSPORT_OBSERVER.set(observer)
    try:
        yield
    finally:
        _TRANSPORT_OBSERVER.reset(token)


def _observe(status, **fields):
    if (observer := _TRANSPORT_OBSERVER.get()) is not None:
        try:
            observer(status, **fields)
        except Exception:
            # An optional observer must not change delivery or retry semantics.
            pass


class EndpointError(RuntimeError):
    """A transport or response failure without endpoint secrets or server body."""
    def __init__(self, message, *, response_received=False, attempts=0, status=None,
                 deadline_exhausted=False):
        super().__init__(message)
        self.response_received = response_received
        self.attempts = attempts
        self.status = status
        self.deadline_exhausted = deadline_exhausted


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _endpoint(base_url, path='chat/completions'):
    if not isinstance(path, str) or path not in ('chat/completions', 'responses'):
        raise EndpointError('invalid method endpoint path')
    try:
        parts = urlsplit(base_url)
        if (parts.scheme not in ('http', 'https') or not parts.hostname or parts.username is not None
                or parts.password is not None or parts.query or parts.fragment
                or any(ord(c) < 32 or ord(c) == 127 for c in base_url)):
            raise ValueError
        parts.port  # validate even when the port is not otherwise needed
        return urlunsplit((parts.scheme, parts.netloc,
                           parts.path.rstrip('/') + '/' + path, '', ''))
    except (ValueError, TypeError):
        raise EndpointError('invalid method endpoint URL') from None


def _namespace(value):
    if isinstance(value, dict):
        return SimpleNamespace(**{key: _namespace(item) for key, item in value.items()})
    if isinstance(value, list):
        return [_namespace(item) for item in value]
    return value


def _decode_json(raw, attempts):
    try:
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError
        return value
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise EndpointError(f'invalid method endpoint response after {attempts} attempt(s)', response_received=True, attempts=attempts) from None


def _decode_responses_stream(raw, attempts):
    """Extract the final Responses object from server-sent events."""
    fields = []
    for line in [*raw.splitlines(), b'']:
        if line.startswith(b'data:'):
            fields.append(line[5:].removeprefix(b' '))
        elif not line and fields:
            event = _decode_json(b'\n'.join(fields), attempts)
            fields.clear()
            if event.get('type') == 'response.completed' and isinstance(event.get('response'), dict):
                return event['response']
    raise EndpointError('incomplete Responses stream', response_received=True, attempts=attempts)


def _decode(raw, attempts):
    try:
        value = json.loads(raw)
        if not isinstance(value, dict) or not isinstance(value.get('choices'), list) or not value['choices']:
            raise ValueError
        choice = value['choices'][0]
        if not isinstance(choice, dict) or not isinstance(choice.get('message'), dict):
            raise ValueError
        content = choice['message'].get('content')
        if content is None:
            content = ''
        if not isinstance(content, str):
            raise ValueError
        usage = value.get('usage')
        if usage is not None and not isinstance(usage, dict):
            raise ValueError
        if usage is not None:
            for name in ('prompt_tokens', 'completion_tokens'):
                if type(usage.get(name)) is not int or usage[name] < 0:
                    raise ValueError
            details = usage.get('prompt_tokens_details')
            if details is not None and not isinstance(details, dict):
                raise ValueError
            cached = []
            if isinstance(details, dict) and 'cached_tokens' in details:
                cached.append(details['cached_tokens'])
            cached.extend(usage[name] for name in
                          ('prompt_cache_hit_tokens', 'cache_read_tokens', 'cached_tokens')
                          if name in usage)
            cached = [count for count in cached if count is not None]
            if any(type(count) is not int or count < 0 or count > usage['prompt_tokens']
                   for count in cached) or len(set(cached)) > 1:
                raise ValueError
        model = value.get('model')
        if model is not None and not isinstance(model, str):
            raise ValueError
        finish = choice.get('finish_reason')
        safe_finish = finish if finish in (None, 'stop', 'length', 'tool_calls',
                                           'content_filter', 'function_call') else 'other'
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content),
                                                        finish_reason=safe_finish)],
                               usage=_namespace(usage), model=model, transport_attempts=attempts,
                               unknown_transport_attempts=attempts - 1)
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise EndpointError(f'invalid method endpoint response after {attempts} attempt(s)', response_received=True, attempts=attempts) from None


def _retry_after(headers):
    """Use the provider's retry delay when one can be parsed."""
    for name, scale in (('retry-after-ms', 1000), ('retry-after', 1)):
        value = headers.get(name)
        if value is None:
            continue
        try:
            delay = float(value) / scale
        except (TypeError, ValueError, OverflowError):
            if name != 'retry-after':
                continue
            try:
                retry_at = parsedate_to_datetime(value)
                if retry_at.tzinfo is None:
                    retry_at = retry_at.replace(tzinfo=timezone.utc)
                delay = max(0.0, retry_at.timestamp() - time.time())
            except (TypeError, ValueError, OverflowError, OSError):
                continue
        if math.isfinite(delay) and delay >= 0:
            return delay
    return None


def _retry_backoff(attempt):
    return 0.25 * (2 ** (attempt - 1))


def validate_config(*, base_url, api_key, timeout=180):
    """Validate the existing transport configuration without creating a client."""
    url = _endpoint(base_url)
    if not isinstance(api_key, str) or not api_key or not api_key.isascii() or any(ord(c) < 32 or ord(c) == 127 for c in api_key):
        raise EndpointError('invalid method endpoint credential')
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or not 0 < timeout:
        raise EndpointError('method endpoint timeout must be finite and positive')
    return url


def _wait_for_retry(delay, deadline, sent):
    if deadline is not None and time.monotonic() + delay >= deadline:
        _observe('skipped', attempt=sent + 1, code='retry_deadline', wait_s=delay)
        raise EndpointError(f'method endpoint deadline prevents retry after {sent} attempt(s)',
                            attempts=sent, deadline_exhausted=True) from None
    _observe('scheduled', attempt=sent + 1, code='retry_wait', wait_s=delay)
    time.sleep(delay)


class Client:
    def __init__(self, *, base_url, api_key, timeout=180, max_attempts=MAX_RETRIES + 1):
        self.url = validate_config(base_url=base_url, api_key=api_key, timeout=timeout)
        if type(max_attempts) is not int or not 1 <= max_attempts <= MAX_RETRIES + 1:
            raise EndpointError('invalid method endpoint attempt limit')
        self._base_url = base_url
        self.api_key = api_key
        self.timeout = timeout
        self.max_attempts = max_attempts
        self.opener = build_opener(_NoRedirect())

    def complete(self, *, model, temperature, messages, deadline=None, thinking=None,
                 response_format=None):
        if deadline is not None and (isinstance(deadline, bool)
                or not isinstance(deadline, (int, float)) or not math.isfinite(deadline)):
            raise EndpointError('method endpoint deadline must be finite')
        if thinking not in (None, 'enabled', 'disabled'):
            raise EndpointError('thinking must be enabled or disabled when explicitly configured')
        if response_format not in (None, 'json_object'):
            raise EndpointError('response_format must be json_object when explicitly configured')
        body = {'model': model, 'temperature': temperature, 'messages': messages}
        if thinking is not None:
            body['thinking'] = {'type': thinking}
        if response_format is not None:
            body['response_format'] = {'type': response_format}
        payload = json.dumps(body, ensure_ascii=False, allow_nan=False).encode('utf-8')
        result, _ = self._post_json(url=self.url, payload=payload, deadline=deadline,
                                   decode=_decode)
        return result

    def request_json(self, *, path, body, deadline=None):
        """POST an object to an allowed relative path, returning it and attempts.

        Response schema beyond the JSON object belongs to the calling adapter.
        Deadlines are absolute monotonic timestamps, as for ``complete``.
        """
        return self._request_object(path=path, body=body, deadline=deadline, decode=_decode_json)

    def request_responses_stream(self, *, body, deadline=None):
        """Use the streaming Responses wire protocol and read the final response."""
        if not isinstance(body, dict):
            raise EndpointError('invalid method endpoint request')
        return self._request_object(path='responses', body={**body, 'stream': True}, deadline=deadline,
                                    decode=_decode_responses_stream, accept='text/event-stream')

    def _request_object(self, *, path, body, deadline, decode, accept='application/json'):
        if deadline is not None and (isinstance(deadline, bool)
                or not isinstance(deadline, (int, float)) or not math.isfinite(deadline)):
            raise EndpointError('method endpoint deadline must be finite')
        url = _endpoint(self._base_url, path)
        try:
            if not isinstance(body, dict):
                raise ValueError
            payload = json.dumps(body, ensure_ascii=False, allow_nan=False).encode('utf-8')
        except (ValueError, TypeError, UnicodeError, OverflowError, RecursionError):
            raise EndpointError('invalid method endpoint request after 0 attempt(s)') from None
        return self._post_json(url=url, payload=payload, deadline=deadline, decode=decode, accept=accept)

    def _post_json(self, *, url, payload, deadline, decode, accept='application/json'):
        sent = 0
        for attempt in range(1, self.max_attempts + 1):
            timeout = self.timeout
            if deadline is not None:
                timeout = min(timeout, deadline - time.monotonic())
                if timeout <= 0:
                    _observe('skipped', attempt=attempt, code='request_deadline')
                    raise EndpointError(f'method endpoint deadline exceeded after {sent} attempt(s)',
                                        attempts=sent, deadline_exhausted=True)
            attempt_started = time.monotonic()
            _observe('started', attempt=attempt, request_bytes=len(payload))
            try:
                request = Request(url, data=payload, method='POST', headers={
                    'Authorization': 'Bearer ' + self.api_key, 'Content-Type': 'application/json',
                    'Accept': accept})
                response_deadline = time.monotonic() + timeout
                sent += 1
                with self.opener.open(request, timeout=timeout) as response:
                    _observe('progress', attempt=attempt, code='response_headers',
                             status_code=getattr(response, 'status', None), elapsed_s=time.monotonic() - attempt_started)
                    chunks, total = [], 0
                    while True:
                        remaining = response_deadline - time.monotonic()
                        if deadline is not None:
                            remaining = min(remaining, deadline - time.monotonic())
                        if remaining <= 0:
                            raise TimeoutError
                        # CPython's HTTPResponse carries the socket here; bound each read by
                        # the remaining wall-clock budget, including slow streamed bodies.
                        raw_socket = getattr(getattr(getattr(response, 'fp', None), 'raw', None), '_sock', None)
                        if raw_socket is not None:
                            raw_socket.settimeout(remaining)
                        chunk = response.read1(min(65536, MAX_RESPONSE_BYTES + 1 - total))
                        if not chunk:
                            break
                        chunks.append(chunk)
                        total += len(chunk)
                        if total > MAX_RESPONSE_BYTES:
                            raise EndpointError(f'method endpoint response exceeds limit after {attempt} attempt(s)', response_received=True, attempts=sent)
                result = decode(b''.join(chunks), attempt)
                if deadline is not None and time.monotonic() >= deadline:
                    raise EndpointError(f'method endpoint deadline exceeded after {sent} attempt(s)',
                                        response_received=True, attempts=sent, deadline_exhausted=True)
                _observe('completed', attempt=attempt, elapsed_s=time.monotonic() - attempt_started)
                return result, sent
            except HTTPError as exc:
                status = exc.code
                exc.close()
                _observe('failed', attempt=attempt, code='http_error', status_code=status,
                         elapsed_s=time.monotonic() - attempt_started)
                retry = status in (408, 409, 429) or 500 <= status <= 599
                if str(exc.headers.get('x-should-retry', '')).strip().lower() == 'false':
                    retry = False
                if retry and attempt < self.max_attempts:
                    delay = _retry_after(exc.headers)
                    retry_deadline = deadline
                    if delay is None:
                        delay = _retry_backoff(attempt)
                    elif deadline is None:
                        retry_deadline = time.monotonic() + self.timeout
                    _wait_for_retry(delay, retry_deadline, sent)
                    continue
                raise EndpointError(f'method endpoint HTTP {status} after {attempt} attempt(s)',
                                    attempts=sent, status=status) from None
            except EndpointError as exc:
                _observe('timeout' if exc.deadline_exhausted else 'failed', attempt=attempt,
                         code='request_deadline' if exc.deadline_exhausted else 'invalid_response',
                         elapsed_s=time.monotonic() - attempt_started)
                raise
            except (ValueError, UnicodeError, OverflowError):
                _observe('failed', attempt=attempt, code='invalid_request', elapsed_s=time.monotonic() - attempt_started)
                raise EndpointError(f'invalid method endpoint request after {attempt} attempt(s)', attempts=sent) from None
            except (URLError, TimeoutError, socket.timeout, OSError, http.client.HTTPException) as exc:
                timed_out = isinstance(exc.reason if isinstance(exc, URLError) else exc, TimeoutError)
                _observe('timeout' if timed_out else 'failed', attempt=attempt,
                         code='request_timeout' if timed_out else 'transport_error',
                         elapsed_s=time.monotonic() - attempt_started)
                if attempt < self.max_attempts:
                    _wait_for_retry(_retry_backoff(attempt), deadline, sent)
                    continue
                raise EndpointError(f'method endpoint transport failed after {attempt} attempt(s)', attempts=sent,
                                    deadline_exhausted=deadline is not None and time.monotonic() >= deadline) from None
        raise AssertionError('unreachable')
