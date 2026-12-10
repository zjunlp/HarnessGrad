"""Carry local function calls and their results through a role's API conversation."""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass

from .contracts import encode


TOOL_HISTORY_BYTES = 128 * 1024


@dataclass(frozen=True)
class FunctionCall:
    id: str
    name: str
    arguments: str


class ToolConversation:
    def __init__(self, definitions):
        self.definitions = definitions
        self._history = deque()
        self._history_bytes = 0
        self._assistant_items = []
        self._responses = False

    def prepare(self, path, body):
        responses = path == 'responses'
        functions = ({'type': 'function', **spec} if responses
                     else {'type': 'function', 'function': spec} for spec in self.definitions)
        body.setdefault('tools', []).extend(functions)
        # Do not send an empty tools array on paths without any registered tools.
        if not body['tools']:
            del body['tools']
        body['input' if responses else 'messages'].extend(
            item for group, _ in self._history for item in group)

    def result_ids(self):
        """Return the function results carried into the next model request."""
        return [item['call_id'] if self._responses else item['tool_call_id']
                for group, _ in self._history for item in group
                if item.get('type') == 'function_call_output' or item.get('role') == 'tool']

    def capture(self, path, payload):
        self._responses = path == 'responses'
        if self._responses:
            items = payload['output']
            raw_calls = [item for item in items if isinstance(item, dict) and item.get('type') == 'function_call']
            calls = tuple(_function_call(item, item.get('call_id')) for item in raw_calls)
            self._assistant_items = [item for item in items if isinstance(item, dict) and
                                     item.get('type') in ('function_call', 'message', 'reasoning', 'web_search_call')]
        else:
            message = payload['choices'][0]['message']
            raw_calls = message.get('tool_calls') or []
            if not isinstance(raw_calls, list) or any(
                    not isinstance(item, dict) or item.get('type') != 'function' for item in raw_calls):
                raise ValueError('invalid assistant tool calls')
            calls = tuple(_function_call(item.get('function'), item.get('id')) for item in raw_calls)
            # Some thinking models require their reasoning in a tool continuation.
            # Keep it in the API conversation, outside workflow activity records.
            self._assistant_items = [{'role': 'assistant', **{key: message[key] for key in
                                      ('content', 'reasoning_content', 'tool_calls') if key in message}}]
        if len({call.id for call in calls}) != len(calls):
            raise ValueError('duplicate tool call ID')
        if not calls:
            self._assistant_items = []
        return calls

    def add_results(self, results):
        if self._responses:
            items = []
            for item in self._assistant_items:
                items.append(item)
                if item['type'] == 'function_call':
                    call_id = item['call_id']
                    # Qwen expects each result immediately after its function call.
                    items.append({'type': 'function_call_output', 'call_id': call_id,
                                  'output': encode(results[call_id])})
        else:
            items = [*self._assistant_items, *(
                {'role': 'tool', 'tool_call_id': call_id, 'content': encode(result)}
                for call_id, result in results.items())]
        self._assistant_items = []
        size = len(encode(items).encode('utf-8'))
        if size > TOOL_HISTORY_BYTES:
            size = self._compact_results(items, size)
        # Retain the latest call/result group intact even if the provider's
        # continuation metadata alone exceeds the recent tool history budget.
        while self._history and self._history_bytes + size > TOOL_HISTORY_BYTES:
            _, removed_size = self._history.popleft()
            self._history_bytes -= removed_size
        self._history.append((items, size))
        self._history_bytes += size

    def _compact_results(self, items, size):
        field = 'output' if self._responses else 'content'
        omitted = encode({'error': 'Tool result exceeded the available context. Request a smaller result.'})
        omitted_bytes = len(encode(omitted).encode('utf-8'))
        for item in reversed(items):
            if item.get('type') != 'function_call_output' and item.get('role') != 'tool':
                continue
            saved = len(encode(item[field]).encode('utf-8')) - omitted_bytes
            if saved > 0:
                item[field] = omitted
                size -= saved
            if size <= TOOL_HISTORY_BYTES:
                break
        return size


def _function_call(function, call_id):
    if (not isinstance(function, dict) or not isinstance(call_id, str) or not call_id
            or not isinstance(function.get('name'), str) or not function['name']
            or not isinstance(function.get('arguments'), str)):
        raise ValueError('invalid function call')
    return FunctionCall(call_id, function['name'], function['arguments'])
