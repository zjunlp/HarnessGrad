"""Explicit JSON-object callback shared by improvement workflows.

The caller owns prompts, endpoint selection and persistent task budgets. Importing
the public improvement package or a pure proposal stage does not load this module.
"""
from __future__ import annotations

import json
from typing import Any, NamedTuple

from methods.endpoint_client import (
    Client,
    EndpointError as EndpointError,
    observe_transport as observe_transport,
    validate_config as validate_endpoint,
)

from harnessgrad.improvement.contracts import reject_json_constant, unique_json_object


class ModelReplyError(ValueError):
    """An unusable reply with safe structural diagnostics and observed usage."""

    def __init__(self, *, diagnostics, usage):
        super().__init__('provider reported an incomplete model response'
                         if diagnostics.get('failure') == 'incomplete_response'
                         else 'model reply must be one JSON object')
        self.diagnostics = diagnostics
        self.usage = usage


class ModelToolCalls(NamedTuple):
    """A structured tool turn returned by a tool-aware client."""

    calls: tuple


class JsonModel:
    """A JSON-object callback with a logical-call limit or shared deadline."""

    def __init__(self, *, base_url: str, api_key: str, model: str,
                 max_calls: int | None, system_prompt: str, timeout: float = 180,
                 client=None, deadline: float | None = None, thinking: str | None = None,
                 response_format: str | None = None, observe_reply=None, prepare_json=None):
        if not isinstance(model, str) or not model.strip():
            raise ValueError('model name is required')
        if max_calls is None:
            if deadline is None:
                raise ValueError('an unlimited logical call count requires a deadline')
        elif type(max_calls) is not int or max_calls < 1:
            raise ValueError('max_calls must be a positive integer')
        if not isinstance(system_prompt, str) or not system_prompt.strip():
            raise ValueError('system prompt is required')
        self._client = client if client is not None else Client(
            base_url=base_url, api_key=api_key, timeout=timeout)
        self.model = model
        self.system_prompt = system_prompt
        self.deadline = deadline
        if thinking not in (None, 'enabled', 'disabled'):
            raise ValueError('thinking must be enabled or disabled when explicitly configured')
        self.thinking = thinking
        if response_format not in (None, 'json_object'):
            raise ValueError('response_format must be json_object when explicitly configured')
        self.response_format = response_format
        self.observe_reply = observe_reply
        self.prepare_json = prepare_json
        self.max_calls = max_calls
        self.calls = 0
        self.attempts = 0
        self.observed_usage: list[dict[str, Any]] = []

    def __call__(self, prompt: str) -> dict | ModelToolCalls:
        if self.max_calls is not None and self.calls >= self.max_calls:
            raise ValueError('logical model call limit reached')
        self.calls += 1
        options = {'deadline': self.deadline} if self.deadline is not None else {}
        if self.thinking is not None:
            options['thinking'] = self.thinking
        if self.response_format is not None:
            options['response_format'] = self.response_format
        system_prompt = self.system_prompt
        if self.response_format == 'json_object':
            system_prompt += '\nReturn exactly one JSON object.'
        try:
            result = self._client.complete(model=self.model, temperature=0.0, messages=[
                {'role': 'system', 'content': system_prompt},
                {'role': 'user', 'content': prompt}], **options)
        except EndpointError as exc:
            self.attempts += exc.attempts
            exc.usage = self.usage()
            raise
        self.attempts += result.transport_attempts
        usage = result.usage
        call_usage = {
            'prompt_tokens': getattr(usage, 'prompt_tokens', None),
            'completion_tokens': getattr(usage, 'completion_tokens', None),
            'transport_attempts': result.transport_attempts,
            'unknown_transport_attempts': result.unknown_transport_attempts,
        }
        self.observed_usage.append(call_usage)
        content = result.choices[0].message.content
        stripped = content.lstrip() if isinstance(content, str) else ''
        finish = getattr(result.choices[0], 'finish_reason', None)
        diagnostics = {
            'reply_characters': len(content) if isinstance(content, str) else None,
            'envelope': ('empty' if not stripped else 'markdown_fence' if stripped.startswith('```')
                         else 'object_prefix' if stripped.startswith('{') else 'other'),
            'finish_reason': finish if finish in (None, 'stop', 'length', 'tool_calls',
                                                  'content_filter', 'function_call') else 'other',
        }
        if getattr(result, 'response_incomplete', False):
            diagnostics['failure'] = 'incomplete_response'
            if result.incomplete_reason is not None:
                diagnostics['incomplete_reason'] = result.incomplete_reason
        if self.observe_reply is not None:
            self.observe_reply(content, dict(diagnostics), dict(call_usage))
        if 'failure' in diagnostics:
            raise ModelReplyError(diagnostics=diagnostics, usage=self.usage())
        if calls := getattr(result, 'function_calls', ()):
            return ModelToolCalls(calls)
        if self.prepare_json is not None:
            content = self.prepare_json(content)
        try:
            value = json.loads(content, object_pairs_hook=unique_json_object,
                               parse_constant=reject_json_constant)
        except (TypeError, ValueError, RecursionError) as exc:
            diagnostics['failure'] = 'invalid_json'
            if isinstance(exc, json.JSONDecodeError):
                diagnostics.update(position=exc.pos, line=exc.lineno, column=exc.colno)
                # Classify syntax without persisting parser text or reply data.
                # In particular, extra trailing data is not a truncated object.
                diagnostics['json_error'] = {
                    'Extra data': 'extra_data',
                    'Expecting value': 'expected_value',
                    'Expecting property name enclosed in double quotes': 'expected_property',
                    "Expecting ':' delimiter": 'expected_colon',
                    "Expecting ',' delimiter": 'expected_comma',
                    'Unterminated string starting at': 'unterminated_string',
                    'Invalid control character at': 'invalid_control_character',
                }.get(exc.msg, 'other')
            elif str(exc) == 'duplicate JSON key':
                diagnostics['json_error'] = 'duplicate_key'
            elif str(exc) == 'non-finite JSON number':
                diagnostics['json_error'] = 'non_finite_number'
            # Keep raw replies and parser exception text out of failure
            # diagnostics, which may be forwarded to another role.
            raise ModelReplyError(diagnostics=diagnostics, usage=self.usage()) from None
        if not isinstance(value, dict):
            raise ModelReplyError(diagnostics={**diagnostics, 'failure': 'non_object'},
                                  usage=self.usage())
        return value

    def usage(self) -> dict:
        """Return observed values without treating missing provider usage as zero."""
        return {'logical_calls': self.calls, 'transport_attempts': self.attempts,
                'calls': list(self.observed_usage)}
