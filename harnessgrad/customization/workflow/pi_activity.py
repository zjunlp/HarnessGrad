"""Record the operator-facing parts of Pi RPC activity."""
from __future__ import annotations

from contextlib import closing, contextmanager
from dataclasses import dataclass, field
import json
import math
from pathlib import Path
import re
import time
from urllib.parse import urlsplit, urlunsplit
import uuid

from . import timeline
from .activity import _secret_pattern
from .contracts import ToolError, WorkflowPaused
from .pi_payloads import (PublicPayload, mcp_tool, private_tool_input, prompt_variants, related_jobs,
                          role_prompt_variants)
from .research.native_events import search_outcome
from .store import atomic
from .tools import _CREDENTIAL

ARTIFACTS = 'pi-events'
CURRENT = 'pi-current.json'
EVENT_ID = re.compile(r'[0-9a-f]{32}\Z')
_JOB_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]*\Z')
_TOOL_NAME = re.compile(r'[A-Za-z0-9_][A-Za-z0-9_.:-]*\Z')
_LOCATIONS = re.compile(
    r'(?P<url>[A-Za-z][A-Za-z0-9+.-]*://[^\s\'"`<>]+)'
    r'|(?P<path>(?:(?<![\w/.\\])|(?<=\s-[A-Za-z]))(?:[A-Za-z]:[\\/]|/(?=[\w.~]))[^\s\'"`<>;,|(){}]+)'
)
_PUBLIC_ROOTS = frozenset({'workspace', 'inputs', 'sources', 'candidate'})
_AUTH_HEADER = re.compile(r'(?i)\b(?:authorization|proxy-authorization|cookie|set-cookie)\s*:[ \t]*[^\r\n\'"\x60]+')
_INLINE_SECRET = re.compile(
    r'(?:\b[A-Z][A-Z0-9_]*_)(?:API_KEY|ACCESS_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)\s*=\s*'
    r'(?:"[^"]*"|\'[^\']*\'|[^\s;&|]+)'
)
_USAGE = {'input': 'uncached_input_tokens', 'output': 'completion_tokens',
          'cacheRead': 'cache_read_tokens', 'cacheWrite': 'cache_write_tokens', 'totalTokens': 'total_tokens'}


def safe_text(text: str, pattern: re.Pattern[str] | None = None) -> str:
    """Remove credential values, URL credentials and queries, and host file paths."""
    if pattern is not None:
        text = pattern.sub('[redacted]', text)
    text = _AUTH_HEADER.sub('[redacted]', _INLINE_SECRET.sub('[redacted]', text))

    def location(match):
        if url := match['url']:
            try:
                parts = urlsplit(url)
                if parts.scheme.lower() == 'file':
                    return '[local path]'
                return urlunsplit((parts.scheme, parts.netloc.rsplit('@', 1)[-1], parts.path, '', ''))
            except ValueError:
                return '[redacted URL]'
        path = match['path']
        if path.startswith('/') and path.split('/', 2)[1] in _PUBLIC_ROOTS:
            return path
        return '[local path]'

    return _CREDENTIAL.sub('[redacted]', _LOCATIONS.sub(location, text))


def _seconds(value):
    if type(value) in (int, float) and 0 <= value < math.inf:
        return value


def _content(value):
    if not isinstance(value, list):
        return ''
    return '\n'.join(item['text'] for item in value
                     if isinstance(item, dict) and item.get('type') == 'text' and isinstance(item.get('text'), str))


def _object(value):
    return value if isinstance(value, dict) else {}


def _job_ids(value):
    if not isinstance(value, list):
        return []
    return list(dict.fromkeys(jid for jid in value if isinstance(jid, str) and _JOB_ID.fullmatch(jid)))


def _usage(message):
    usage = _object(message.get('usage'))
    # Pi initializes absent provider usage with zeros. A positive total or
    # field value distinguishes observations from that placeholder.
    reported = {dest: usage[src] for src, dest in _USAGE.items()
                if type(usage.get(src)) is int and usage[src] >= 0}
    if not any(reported.values()):
        return {}
    inputs = ('uncached_input_tokens', 'cache_read_tokens', 'cache_write_tokens')
    if all(key in reported for key in inputs):
        reported['prompt_tokens'] = sum(reported[key] for key in inputs)
    return reported


def _outcome(event):
    if event.get('aborted') is True:
        return 'cancelled'
    return 'failed' if event.get('isError') is True or event.get('success') is False else 'completed'


@dataclass
class _Span:
    action: str
    at: float = field(default_factory=time.time)
    start: float = field(default_factory=time.monotonic)
    fields: dict = field(default_factory=dict)
    artifact_id: str | None = None
    data: dict = field(default_factory=dict)

    def elapsed(self):
        return time.monotonic() - self.start


class PiActivity:
    """Keep compact activity and separately save details selected from known event fields."""

    def __init__(self, job_directory: Path, role: str, env, *, model=None, system_prompt=''):
        self.directory = job_directory
        self.root = job_directory.parent.parent
        self.role = role
        self.env = env
        self.secrets = _secret_pattern(env)
        self.model = safe_text(model, self.secrets) if model else None
        self.fixed_prompt = role_prompt_variants(role, system_prompt)
        self.initial_prompt = ()
        self.payload = PublicPayload(lambda value: safe_text(value, self.secrets), self.fixed_prompt)
        self.agent = None
        self.request = None
        self.retry = None
        self.tools = {}
        self.model_status = None
        self.settled = False
        self.current = None

    def __enter__(self):
        self._current()
        return self

    def __exit__(self, error_type, error, _traceback):
        status = ('paused' if isinstance(error, WorkflowPaused) else
                  'failed' if isinstance(error, Exception) else 'interrupted')
        self._settled(status, report=error is not None and not self.settled,
                      error_type=error_type.__name__ if error_type else None)

    def prompt(self, pi, message):
        body = message.partition('\n')[2]
        variants = prompt_variants(message, body if body.startswith('{') else '')
        if not self.initial_prompt:
            self.initial_prompt = variants
        self.payload.private = tuple(dict.fromkeys((*self.fixed_prompt, *self.initial_prompt, *variants)))
        self.settled = False
        pi.prompt(message)

    def _write(self, path, value):
        try:
            atomic(path, value)
            return True
        except (OSError, ValueError, TypeError, OverflowError, RecursionError):
            timeline._degraded(self.root, OSError('could not save Pi activity'))
            return False

    def _record(self, operation, status, **fields):
        with timeline.bind(self.directory, env=self.env, role=self.role):
            timeline.record('pi_activity', status, operation=operation, **fields)

    def _artifact(self, span, status, **fields):
        if span.artifact_id is None:
            span.artifact_id = uuid.uuid4().hex
        record = dict(id=span.artifact_id, at=span.at, action=span.action, job=self.directory.name,
                      role=self.role, status=status, **span.fields, **fields, **span.data)
        if self._write(self.root / ARTIFACTS / f'{span.artifact_id}.json', record):
            return {'artifact_id': span.artifact_id}
        return {}

    def native_search(self, evidence):
        """Save structured model-provider search evidence as a separate Console activity."""
        public = self.payload.value(evidence)
        if not isinstance(public, dict):
            return
        status = search_outcome(public)
        fields = {key: public[key] for key in ('provider', 'protocol', 'elapsed_s', 'code', 'status_code')
                  if key in public}
        if public.get('error'):
            fields['request_failed'] = True
        span = _Span('native_search', fields=fields)
        artifact = self._artifact(span, status, result={key: public[key] for key in (
            'observed', 'sources', 'actions', 'usage', 'search_count') if key in public})
        self._record('native_search', status, **fields, **artifact,
                     result_count=len(public.get('sources') or []))

    def read_native_search(self, index=0):
        """Read only this job's search activity, including earlier turns."""
        if type(index) is not int or index < 0:
            raise ToolError('index must be a nonnegative integer')
        with closing(timeline.events(self.root)) as events:
            records = (fields['artifact_id'] for event in events
                       if event.get('job') == self.directory.name and event['event'] == 'pi_activity'
                       and (fields := event['fields']).get('operation') == 'native_search'
                       and EVENT_ID.fullmatch(fields.get('artifact_id', '')))
            record_id = next((value for position, value in enumerate(records) if position == index), None)
        if record_id is None:
            return {'index': index, 'search': None}
        record_path = self.root / ARTIFACTS / f'{record_id}.json'
        try:
            record = json.loads(record_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            raise ToolError('the recorded search result could not be read') from None
        if record.get('job') != self.directory.name or record.get('action') != 'native_search':
            raise ToolError('the recorded search result belongs to another job')
        return {'index': index, 'status': record['status'],
                'provider': record.get('provider'), 'search': record['result']}

    def _current(self, waiting=None):
        if self.tools:
            span = next(reversed(self.tools.values()))
        else:
            span = waiting or self.retry or self.request or self.agent
        payload = {} if span is None else dict(
            at=span.at, action=span.action, **({'tool': span.fields['tool']} if 'tool' in span.fields else {}),
            **({'job_ids': span.data['job_ids']} if 'job_ids' in span.data else {}),
            **({'artifact_id': span.artifact_id} if span.artifact_id else {}),
        )
        if payload == self.current:
            return
        path = self.directory / CURRENT
        if payload:
            if self._write(path, payload):
                self.current = payload
        else:
            try:
                path.unlink(missing_ok=True)
                self.current = {}
            except OSError as exc:
                timeline._degraded(self.root, exc)

    def _model_start(self):
        if self.request is None:
            self.model_status = None
            self.request = _Span('model', fields={'model': self.model} if self.model else {})
            self._record('message_start', 'started', **self.request.fields)
        self._current()

    def _model_end(self, message):
        span, self.request = self.request, None
        duration = {'elapsed_s': span.elapsed()} if span is not None else {}
        span = span or _Span('model')
        reason = message.get('stopReason')
        status = 'failed' if reason == 'error' else 'cancelled' if reason == 'aborted' else 'completed'
        self.model_status = status
        report = _usage(message)
        if isinstance(model := message.get('model'), str) and not self.model:
            span.fields['model'] = self.payload.text(model)
        if isinstance(reason, str) and reason in ('stop', 'length', 'toolUse', 'error', 'aborted'):
            report['finish_reason'] = reason
        provider_status = message.get('errorStatus')
        if status == 'failed':
            # Never copy a provider error body, which may repeat request messages.
            if not isinstance(provider_status, int) and isinstance(error := message.get('errorMessage'), str):
                match = re.match(r'([45][0-9]{2})(?=[\s:]|$)', error)
                provider_status = int(match[1]) if match else None
            if type(provider_status) is int and 400 <= provider_status <= 599:
                report['status_code'] = provider_status
        if response := _content(message.get('content')):
            span.data['reply'] = self.payload.text(response)
        if span.fields.get('model') is None and self.model:
            span.fields['model'] = self.model
        details = {**report, **duration}
        self._record('message_end', status, kind='assistant', **span.fields, **details,
                     **self._artifact(span, status, **details))
        self._current()

    def _tool_start(self, event, name, call):
        args = _object(event.get('args'))
        command = name in ('bash', 'shell')
        wait = name in ('wait_jobs', 'mcp__harnessgrad__wait_jobs')
        fields = {'tool_call_id': call, 'tool': name}
        span = self.tools[call] = _Span('command' if command else 'wait_jobs' if wait else 'tool', fields=fields)
        if wait:
            span.data['job_ids'] = _job_ids(self.payload.value(args.get('ids')))
        restricted = private_tool_input(args)
        if restricted:
            span.data['private_result'] = True
        elif command:
            for key in ('command', 'cwd'):
                if isinstance(value := args.get(key), str):
                    span.data[key] = self.payload.text(value)
            if 'cwd' not in span.data:
                # Pi launches inside the sandbox workspace.
                span.data['cwd'] = '/workspace'
            if options := {k: v for k, v in args.items() if k not in ('command', 'cwd')}:
                span.data['arguments'] = self.payload.value(options)
        else:
            span.data['arguments'] = self.payload.value(args)
        self._record('tool_execution_start', 'started', **fields, **self._artifact(span, 'started'))
        self._current()

    def _tool_end(self, event, name, call):
        span = self.tools.pop(call, None)
        elapsed = {'elapsed_s': span.elapsed()} if span is not None else {}
        if span is None:
            span = _Span('command' if name in ('bash', 'shell') else 'tool',
                         fields={'tool_call_id': call, 'tool': name})
        result = _object(event.get('result'))
        details, structured = (_object(result.get(key)) for key in ('details', 'structuredContent'))
        status = _outcome(event)
        if result.get('isError') is True and status == 'completed':
            status = 'failed'
        exit_code = next((value for obj in (details, structured, result, event) for key in ('exitCode', 'exit_code')
                          if type(value := obj.get(key)) is int), None)
        if exit_code is not None and span.action == 'command':
            elapsed['exit_code'] = exit_code
            if exit_code and status == 'completed':
                status = 'failed'
        if not span.data.get('private_result'):
            if span.action == 'command':
                if cwd := next((value for obj in (details, structured, result, event)
                                if isinstance(value := obj.get('cwd'), str)), None):
                    span.data['cwd'] = self.payload.text(cwd)
            tool = mcp_tool(name)
            if tool is not None:
                content = _content(result.get('content'))
                try:
                    decoded = json.loads(content) if content else structured
                except (ValueError, RecursionError):
                    decoded = structured
                report = self.payload.mcp_result(tool, decoded)
                if report is not None:
                    span.data['result'] = report
                    receipts = related_jobs(tool, report)
                    if found := _job_ids(span.data.get('job_ids', []) + receipts):
                        span.data['job_ids'] = found
            else:
                if content := _content(result.get('content')):
                    span.data['output'] = self.payload.text(content)
                if structured and span.action != 'command':
                    span.data['structured_result'] = self.payload.value(structured)
                for key in ('stdout', 'stderr', 'output'):
                    for obj in (details, structured, result, event):
                        if isinstance(value := obj.get(key), str):
                            span.data[key] = self.payload.text(value)
                            break
        if _object(details.get('truncation')).get('truncated') is True:
            span.data['truncated'] = True
        self._record('tool_execution_end', status, **span.fields, **elapsed, **self._artifact(span, status, **elapsed))
        self._current()

    def _settled(self, status, *, report=False, **fields):
        interrupted = 'interrupted' if status == 'completed' else status
        for operation, span in [('tool_execution_end', span) for span in self.tools.values()] + [
            ('auto_retry_end', self.retry), ('model_interrupted', self.request),
        ]:
            if span is not None:
                elapsed = {'elapsed_s': span.elapsed()}
                self._record(operation, interrupted, **span.fields, **elapsed,
                             **self._artifact(span, interrupted, **elapsed))
        self.tools.clear()
        self.retry = None
        self.request = None
        if self.agent is not None or report:
            duration = {'elapsed_s': self.agent.elapsed()} if self.agent is not None else {}
            self._record('agent_settled', status, **duration, **fields)
        self.agent = None
        self.settled = True
        self._current()

    def event(self, event):
        # Malformed optional metadata must not interrupt Pi's RPC reader.
        try:
            self._event(event)
        except (ValueError, TypeError, OverflowError, RecursionError) as exc:
            timeline._degraded(self.root, exc)

    def _event(self, event):
        operation = event.get('type')
        if operation == 'agent_start':
            self.agent = _Span('agent')
            self.model_status = None
            self._record(operation, 'started')
            self._current()
        elif operation == 'agent_settled':
            status = _outcome(event)
            self._settled((self.model_status or status) if status == 'completed' else status, report=True)
        elif operation in ('message_start', 'message_end', 'turn_start'):
            message = _object(event.get('message'))
            if operation == 'turn_start' or (operation == 'message_start' and message.get('role') == 'assistant'):
                self._model_start()
            elif operation == 'message_end' and message.get('role') == 'assistant':
                self._model_end(message)
        elif operation in ('tool_execution_start', 'tool_execution_end'):
            call, name = event.get('toolCallId'), event.get('toolName')
            if not isinstance(call, str):
                return
            call = self.payload.text(call)
            if not isinstance(name, str) or not _TOOL_NAME.fullmatch(name):
                name = self.tools[call].fields['tool'] if call in self.tools else 'tool'
            elif self.secrets is not None and self.secrets.search(name):
                name = 'tool'
            if operation == 'tool_execution_start':
                self._tool_start(event, name, call)
            else:
                self._tool_end(event, name, call)
        elif operation == 'auto_retry_start':
            self.retry = _Span('retry')
            fields = self.retry.fields
            if type(attempt := event.get('attempt')) is int:
                fields['attempt'] = attempt
            if (delay := _seconds(event.get('delayMs'))) is not None:
                fields['wait_s'] = delay / 1000
            self._record(operation, 'retrying', **fields, **self._artifact(self.retry, 'retrying'))
            self._current()
        elif operation == 'auto_retry_end' and self.retry is not None:
            span, self.retry = self.retry, None
            status, duration = _outcome(event), {'elapsed_s': span.elapsed()}
            self._record(operation, status, **span.fields, **duration, **self._artifact(span, status, **duration))
            self._current()

    @contextmanager
    def waiting(self, ids):
        span = _Span('wait_jobs', data={'job_ids': _job_ids(ids)})
        self._record('wait_jobs', 'started', **self._artifact(span, 'started'))
        self._current(waiting=span)
        status = 'completed'
        try:
            yield
        except WorkflowPaused:
            status = 'paused'
            raise
        except Exception:
            status = 'failed'
            raise
        finally:
            duration = {'elapsed_s': span.elapsed()}
            self._record('wait_jobs', status, **duration, **self._artifact(span, status, **duration))
            self._current()
