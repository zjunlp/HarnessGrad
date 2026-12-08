"""Isolated native Pi CLI invocation for an explicitly declared model endpoint."""
from __future__ import annotations

import json
import hashlib
from pathlib import Path
import re
from urllib.parse import urlsplit


try:
    from .pi_model_options import model_options
except ImportError:
    from pi_model_options import model_options


def identity(improver):
    fields = ('provider', 'model', 'base_url', 'api_key_env')
    values = {key: str(improver.get(key) or '') for key in fields}
    if any(not value or '\n' in value or '\r' in value for value in values.values()):
        raise ValueError('Pi requires an explicit provider, model, base_url and api_key_env')
    if not re.fullmatch(r'[A-Za-z0-9_-]+', values['provider']):
        raise ValueError('Pi provider must be an explicit provider identifier')
    if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', values['api_key_env']):
        raise ValueError('Pi api_key_env must name an environment variable')
    if values['api_key_env'].startswith('HG_AGENT_'):
        raise ValueError('Pi improver cannot borrow the task agent credential')
    endpoint = urlsplit(values['base_url'])
    if (endpoint.scheme not in ('http', 'https') or not endpoint.hostname
            or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment):
        raise ValueError('Pi base_url must be an HTTP endpoint without credentials or query')
    if improver.get('wire') != 'openai-completions':
        raise ValueError('Pi improver currently requires wire=openai-completions')
    model_options(improver)
    return values


def argv(command, improver, task, *, extra=(), effort=None):
    values = identity(improver)
    if extra:
        raise ValueError('Pi improver does not accept HG_IMPROVER_ARGS identity overrides')
    args = [*command, '--mode', 'json', '--provider', values['provider'],
            '--model', values['model'], '--no-session', '--offline', '--no-approve',
            '--no-context-files', '--no-extensions', '--no-skills', '--no-prompt-templates',
            '--no-themes', '--no-mcp', '--tools', 'read,bash,edit,write']
    if effort:
        if effort not in ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'):
            raise ValueError('unsupported Pi thinking level')
        args += ['--thinking', effort]
    return args + ['--', task]


def seed_home(workspace, env, improver):
    values = identity(improver)
    if not env.get(values['api_key_env']):
        raise ValueError('Pi improver credential reference is unavailable')
    home = Path(workspace) / '.pi-home'
    home.mkdir(mode=0o700, exist_ok=False)
    models = {'providers': {values['provider']: {
        'baseUrl': values['base_url'], 'api': 'openai-completions',
        'apiKey': '$' + values['api_key_env'],
        'models': [{'id': values['model'], **model_options(improver)}],
    }}}
    (home / 'models.json').write_text(json.dumps(models) + '\n')
    (home / 'settings.json').write_text(json.dumps({
        'compaction': {'enabled': False}, 'retry': {'enabled': False}, 'cacheWarming': 'off'}) + '\n')
    env['PI_CODING_AGENT_DIR'] = str(home)
    env['PI_CODING_AGENT_SESSION_DIR'] = str(home / 'sessions')
    return home


def completion_error(transcript, improver):
    """A zero process exit alone does not establish a successful model turn."""
    values = identity(improver)
    settled, reason, pending = False, None, set()
    for line in transcript.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get('type')
        if kind == 'message_end':
            message = event.get('message') or {}
            if message.get('role') != 'assistant':
                continue
            if (message.get('provider'), message.get('model')) != (values['provider'], values['model']):
                return 'Pi reported a different provider or model'
            reason = message.get('stopReason')
            if reason in ('error', 'aborted'):
                return 'Pi model turn failed or was aborted'
        elif kind == 'tool_execution_start':
            pending.add(event.get('toolCallId'))
        elif kind == 'tool_execution_end':
            pending.discard(event.get('toolCallId'))
        elif kind == 'agent_settled':
            settled = True
    if not settled or pending or reason != 'stop':
        return 'Pi did not finish a successful turn'
    return None


def usage_records(transcript):
    """Native final assistant observations, not streaming snapshots or HTTP counts."""
    session, started, ended = 'unspecified', 0, 0
    records = []
    for line_index, line in enumerate((transcript or '').splitlines()):
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if not isinstance(event, dict):
            continue
        kind = event.get('type')
        if kind == 'session':
            session = str(event.get('id') or event.get('sessionId') or 'unspecified')
        message = event.get('message')
        if not isinstance(message, dict) or message.get('role') != 'assistant':
            continue
        if not all(key in message for key in ('provider', 'model', 'api')):
            continue
        if kind == 'message_start':
            started += 1
        if kind != 'message_end':
            continue
        ended += 1
        usage = message.get('usage')
        usage = usage if isinstance(usage, dict) else {}
        keys = ('input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens')
        counts = {key: usage.get(key) for key in keys}
        def count(key):
            value = counts.get(key)
            return value if type(value) is int and value >= 0 else None
        fresh, written = count('input'), count('cacheWrite')
        # Pi normalizes missing wire fields to zero and derives totalTokens.
        # Preserve those native counters without asserting original wire presence.
        raw_fields = {key: usage[key] for key in (*keys, 'reasoning') if key in usage}
        identity = str(message.get('responseId') or json.dumps(message, sort_keys=True))
        payload = {
            'session_id': 'pi-' + hashlib.sha256(session.encode()).hexdigest()[:32],
            'attempt_id': 'response-' + hashlib.sha256(identity.encode()).hexdigest()[:32],
            'request_id': None,
            'input_tokens': (fresh + written if fresh is not None and written is not None
                             and fresh + written > 0 else None),
            'output_tokens': count('output') if count('output') else None,
            'cache_read_tokens': count('cacheRead'),
            'total_tokens': count('totalTokens'),
            'usage_evidence': {'source': 'pi-ai', 'raw': raw_fields,
                'fields': {'inputTokens': 'derived',
                    'outputTokens': 'observed' if count('output') else 'unknown',
                    'cacheReadTokens': 'observed' if count('cacheRead') else 'unknown',
                    'cacheWriteTokens': 'observed' if count('cacheWrite') else 'unknown',
                    'totalTokens': 'derived'}},
            'call_count_basis': 'native_assistant_message_end_not_http_request_count',
        }
        payload['usage_evidence']['fields']['reasoningTokens'] = (
            'observed' if type(usage.get('reasoning')) is int and usage['reasoning'] > 0 else 'unknown')
        records.append((line_index, payload, 'pi-message-end'))
    # Cancellation can leave a started assistant response without a final usage event.
    for _ in range(max(0, started - ended)):
        records.append((None, {'session_id': None, 'attempt_id': None, 'request_id': None,
            'call_count_basis': 'unfinished_native_assistant_message_not_http_request_count'},
            'pi-message-incomplete'))
    return records
