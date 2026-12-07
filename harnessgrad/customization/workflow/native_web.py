"""Adapt role API requests with local functions and official native web search."""
from __future__ import annotations

import json
import math
import re
from types import SimpleNamespace
from urllib.parse import urlsplit

from methods.endpoint_client import Client, EndpointError


_BASES = {
    'api.openai.com/v1': 'openai',
    'api.deepseek.com': 'deepseek',
    'api.deepseek.com/v1': 'deepseek',
    'dashscope.aliyuncs.com/compatible-mode/v1': 'qwen',
    'dashscope-intl.aliyuncs.com/compatible-mode/v1': 'qwen',
    'api.moonshot.ai/v1': 'kimi',
    'api.moonshot.cn/v1': 'kimi',
    'open.bigmodel.cn/api/paas/v4': 'glm',
    'api.z.ai/api/paas/v4': 'glm',
    'tokenhub.tencentmaas.com/v1': 'hy',
}
_RESPONSES_PROVIDERS = frozenset({'openai', 'qwen', 'kimi'})
_BAILIAN_WORKSPACE = re.compile(
    r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.'
    r'(?:cn-beijing|ap-southeast-1|us-east-1|eu-central-1|ap-northeast-1|cn-hongkong)'
    r'\.maas\.aliyuncs\.com/compatible-mode/v1')
_FAMILIES = {
    'openai': r'gpt-', 'deepseek': r'deepseek-', 'qwen': r'qwen(?:-|(?=[0-9]))',
    'kimi': r'kimi-', 'glm': r'glm-', 'hy': r'hy(?:-|(?=[0-9]))',
}
_DISPLAY_FIELDS = {
    'snippet': ('snippet', 'content'),
    'site_name': ('site_name', 'site', 'media'),
    'published_at': ('published_at', 'publish_date', 'page_age'),
    'site_icon': ('site_icon', 'icon'),
}
_PRIVATE_FIELD_WORDS = frozenset({
    'authorization', 'cookie', 'cookies', 'credential', 'credentials', 'encrypted',
    'headers', 'password', 'private', 'reasoning', 'secret', 'signature', 'thinking',
    'token', 'tokens',
})
_OMIT = object()


def _route(base_url, model):
    # Ports, credentials, unrecognized paths and other compatible hosts cannot
    # select a protocol or receive a credential intended for an official API.
    try:
        parts = urlsplit(base_url)
        if (parts.scheme != 'https' or not parts.hostname
                or parts.netloc.lower() not in (parts.hostname, parts.hostname + ':443')
                or any(ord(c) <= 32 or ord(c) == 127 or c in '?#' for c in base_url)):
            raise ValueError
        base = parts.hostname + parts.path.removesuffix('/')
        provider = _BASES.get(base)
        if _BAILIAN_WORKSPACE.fullmatch(base):
            provider = 'qwen'
        if provider and re.fullmatch(_FAMILIES[provider] + r'[a-z0-9][a-z0-9._-]*',
                                     model, re.IGNORECASE | re.ASCII):
            return provider
    except (TypeError, ValueError, AttributeError):
        pass
    raise ValueError('native web search requires a supported official customization endpoint and model family')


def search_capability(base_url, model):
    """Describe whether the workflow can configure native search without contacting the provider."""
    if not all(isinstance(value, str) and value.strip() for value in (base_url, model)):
        return 'unconfigured'
    try:
        _route(base_url, model)
    except ValueError:
        return 'unavailable'
    return 'matched'


def _request(provider, model, messages, allowed_domains, *, temperature, thinking, response_format,
             native_search):
    domain_instruction = (
        'Use the native web search tool only for these public hosts and their subdomains: '
        + json.dumps(allowed_domains, ensure_ascii=False)
    ) if native_search and allowed_domains else None
    instructions = [message['content'] for message in messages if message['role'] == 'system']
    context = [message for message in messages if message['role'] != 'system']
    if domain_instruction:
        instructions.append(domain_instruction)
    system_prompt = '\n\n'.join(instructions)
    tool = {'type': 'web_search'}
    if provider in _RESPONSES_PROVIDERS:
        body = {'model': model, 'input': [{'type': 'message', **message} for message in context],
                'instructions': system_prompt}
        if native_search:
            body['tools'] = [tool]
        if native_search and provider in ('openai', 'kimi'):
            body['include'] = ['web_search_call.action.sources']
        if provider in ('openai', 'qwen'):
            body['store'] = False
        if native_search and provider == 'openai' and allowed_domains:
            tool['filters'] = {'allowed_domains': allowed_domains}
        if provider == 'qwen':
            body['temperature'] = temperature
            if thinking is not None:
                body['enable_thinking'] = thinking == 'enabled'
        # Qwen's Responses API documents JSON mode for the 3.8 series. JsonModel
        # enforces the object contract for routes without documented wire support.
        if response_format and (provider == 'openai' or model.lower().startswith('qwen3.8-')):
            body['text'] = {'format': {'type': response_format}}
        return 'responses', body

    if system_prompt:
        messages = [{'role': 'system', 'content': system_prompt}, *context]
    body = {'model': model, 'messages': messages}
    if thinking is not None:
        body['thinking'] = {'type': thinking}
    if provider == 'deepseek':
        # Its hosted web tool rejects response_format=json_object.
        if native_search:
            body['tools'] = [{'type': 'deepseek_web_search'}]
        return 'chat/completions', body

    body['temperature'] = temperature
    if response_format and (provider in (None, 'hy') or
                            model.lower().startswith(('glm-5.4', 'glm-5.3'))):
        body['response_format'] = {'type': response_format}
    if native_search and provider == 'glm':
        tool['web_search'] = {'enable': True, 'search_result': True}
        if len(allowed_domains) == 1:
            tool['web_search']['search_domain_filter'] = allowed_domains[0]
        body['tools'] = [tool]
    elif native_search and provider == 'hy':
        body['web_search_options'] = {'enable': True}
    return 'chat/completions', body


def _objects(value):
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _count(value):
    return value if type(value) is int and value >= 0 else None


class _Evidence:
    def __init__(self, credential):
        self.credential = credential
        self.searched = False
        self.failed_search_calls = 0
        self.queries = []
        self.results = {}
        self.response_output = None

    def _public_string(self, value, *, multiline=False):
        return (isinstance(value, str) and value.strip()
                and (not self.credential or self.credential not in value)
                and self._safe_characters(value, multiline))

    @staticmethod
    def _safe_characters(value, multiline):
        return all((ord(char) >= 32 and ord(char) != 127 and not 0xD800 <= ord(char) <= 0xDFFF)
                   or (multiline and char in '\n\r\t') for char in value)

    def _public_metadata(self, value):
        if isinstance(value, dict):
            clean = {}
            for key, item in value.items():
                if not self._public_string(key):
                    continue
                normalized = re.sub(r'(?<=[a-z0-9])(?=[A-Z])', '_', key).lower()
                words = set(re.findall(r'[a-z0-9]+', normalized))
                if words & _PRIVATE_FIELD_WORDS or {'api', 'key'} <= words or normalized == 'apikey':
                    continue
                item = self._public_metadata(item)
                if item is not _OMIT:
                    clean[key] = item
            return clean
        if isinstance(value, list):
            return [item for entry in value if (item := self._public_metadata(entry)) is not _OMIT]
        if isinstance(value, str):
            if (not self.credential or self.credential not in value) and self._safe_characters(value, multiline=True):
                return value
            return _OMIT
        if value is None or isinstance(value, (bool, int)) or (isinstance(value, float) and math.isfinite(value)):
            return value
        return _OMIT

    @staticmethod
    def _remember(source, key, record):
        records = source.setdefault(key, [])
        if record not in records:
            records.append(record)

    def source(self, row, query=None, *, url_key='url', title_key='title',
               citation=False, answer_offset=None):
        url = row.get(url_key)
        if not self._public_string(url):
            return
        title = row.get(title_key)
        source = self.results.setdefault(url, {'url': url, 'title': ''})
        if not source['title'] and self._public_string(title, multiline=True):
            source['title'] = title.strip()
        if query:
            source.setdefault('query', query)
        record = self._public_metadata(row)
        if citation:
            if answer_offset is not None:
                record['answer_offset'] = answer_offset
            self._remember(source, 'citations', record)
            return
        for field, aliases in _DISPLAY_FIELDS.items():
            for alias in aliases:
                value = record.get(alias)
                if self._public_string(value, multiline=True):
                    source.setdefault(field, value)
                    break
        self._remember(source, 'provider_metadata', record)

    def search_call(self, call, sources):
        self.searched = True
        action = call.get('action') or {}
        values = action.get('queries')
        if not isinstance(values, list) or not values:
            values = [action.get('query')]
        queries = [value.strip() for value in values if self._public_string(value)]
        for query in queries:
            if query not in self.queries:
                self.queries.append(query)
        # A single group can have several queries with no source-to-query map.
        for source in _objects(sources):
            self.source(source, queries[0] if len(queries) == 1 else None)

    def annotations(self, value, *, answer_offset=None):
        for item in _objects(value):
            if item.get('type') == 'url_citation':
                citation = item.get('url_citation', item)
                if isinstance(citation, dict):
                    self.source({**item, **citation}, citation=True, answer_offset=answer_offset)

    def _output_type(self, item):
        value = item.get('type') if isinstance(item, dict) else None
        return value if self._public_string(value) and value.isidentifier() else 'unknown'

    def responses(self, payload):
        output = payload.get('output')
        if not isinstance(output, list):
            raise ValueError
        summaries = []
        messages, searches = {}, []
        last_message = marked_final = None
        message_statuses = ((None, 'completed', 'incomplete') if payload.get('status') == 'incomplete'
                            else (None, 'completed'))
        for index, item in enumerate(output):
            summary = {'index': index, 'type': self._output_type(item)}
            summaries.append(summary)
            if not isinstance(item, dict):
                continue
            kind = item.get('type')
            if kind == 'web_search_call':
                # A search after a message makes that message intermediate.
                last_message = marked_final = None
                if item.get('status') == 'completed':
                    action = item.get('action') or {}
                    if action.get('type') == 'search':
                        searches.append((item, action.get('sources')))
                elif item.get('status') in ('failed', 'cancelled'):
                    self.failed_search_calls += 1
            elif kind == 'message':
                content = item.get('content')
                parts = content if isinstance(content, list) else []
                summary['content_types'] = [self._output_type(part) for part in parts]
                phase = item.get('phase')
                if phase in ('commentary', 'final_answer'):
                    summary['phase'] = phase
                status = item.get('status')
                if status in ('completed', 'in_progress', 'incomplete'):
                    summary['status'] = status
                if item.get('role') in (None, 'assistant'):
                    messages[index] = [part for part in _objects(parts)
                                       if part.get('type') in ('output_text', 'text')]
                    if status in message_statuses and phase != 'commentary':
                        last_message = index
                        if phase == 'final_answer':
                            marked_final = index
        final_index = marked_final if marked_final is not None else last_message
        self.response_output = {'items': summaries, 'final_message_index': final_index}

        reply_parts = []
        reply_length = 0
        # Only offsets within the selected message point into the returned reply.
        for part in messages.get(final_index, ()):
            content = part.get('text')
            if not isinstance(content, str):
                raise ValueError
            self.annotations(part.get('annotations'), answer_offset=reply_length)
            reply_parts.append(content)
            reply_length += len(content)
        for index, parts in messages.items():
            if index != final_index:
                for part in parts:
                    self.annotations(part.get('annotations'))
        for item, sources in searches:
            self.search_call(item, sources)
        return ''.join(reply_parts), 'stop'

    def chat(self, provider, payload):
        choices = _objects(payload.get('choices'))
        message = choices[0].get('message') if choices else None
        if not isinstance(message, dict):
            raise ValueError
        content = message.get('content')
        if content is None:
            content = ''
        if not isinstance(content, str):
            raise ValueError
        if message.get('role') in (None, 'assistant'):
            self.annotations(message.get('annotations'), answer_offset=0)
        if provider == 'deepseek':
            for step in _objects(message.get('server_tool_calls')):
                for call in _objects(step.get('calls')):
                    if call.get('type') != 'deepseek_web_search':
                        continue
                    if call.get('status') in ('failed', 'cancelled'):
                        self.failed_search_calls += 1
                    elif call.get('status') == 'completed' and (call.get('action') or {}).get('type') == 'search':
                        self.search_call(call, call.get('sources'))
        elif provider == 'glm':
            rows = _objects(payload.get('web_search'))
            self.searched = bool(rows)
            for row in rows:
                self.source(row, url_key='link')
        elif provider == 'hy':
            rows = _objects(message.get('search_results'))
            usage = payload.get('usage') or {}
            count = _count((usage.get('tool_usage') or {}).get('web_search_call'))
            self.searched = bool(count or rows)
            for row in rows:
                self.source(row, title_key='name')
        finish = choices[0].get('finish_reason')
        if finish not in (None, 'stop', 'length', 'tool_calls', 'content_filter', 'function_call'):
            finish = 'other'
        return content, finish


class _RoleClient:
    def __init__(self, client, provider, credential, allowed_domains, conversation, *, native_search):
        self._client = client
        self._provider = provider
        self._credential = credential
        self._allowed_domains = list(allowed_domains)
        self._conversation = conversation
        self._native_search = native_search
        self.search_result = None
        self.failed_search_calls = 0
        self.response_output = None

    @property
    def provider(self):
        return self._provider

    @property
    def protocol(self):
        return 'responses' if self._provider in _RESPONSES_PROVIDERS else 'chat_completions'

    def without_tools(self):
        return _RoleClient(self._client, self._provider, self._credential, (), None, native_search=False)

    def complete(self, *, model, temperature, messages, deadline=None, thinking=None, response_format=None):
        self.search_result = None
        self.failed_search_calls = 0
        self.response_output = None
        path, body = _request(self._provider, model, messages, self._allowed_domains,
                              temperature=temperature, thinking=thinking, response_format=response_format,
                              native_search=self._native_search)
        if self._conversation is not None:
            self._conversation.prepare(path, body)
            if self._provider == 'openai':
                # Keep optional parameters optional and carry opaque reasoning
                # into a stateless continuation.
                for tool in body['tools']:
                    if tool['type'] == 'function':
                        tool['strict'] = False
                body['include'].append('reasoning.encrypted_content')
        payload, attempts = self._client.request_json(path=path, body=body, deadline=deadline)
        status = payload.get('status')
        incomplete = path == 'responses' and status == 'incomplete'
        if not incomplete and (payload.get('error') or status in ('failed', 'cancelled', 'incomplete', 'in_progress', 'queued')):
            raise EndpointError('tool-enabled model response did not complete',
                                response_received=True, attempts=attempts)
        evidence = _Evidence(self._credential)
        calls = ()
        try:
            content, finish = (evidence.responses(payload) if path == 'responses'
                               else evidence.chat(self._provider, payload))
            if path == 'chat/completions' and finish in ('length', 'content_filter'):
                incomplete = True
            if self._conversation is not None and not incomplete:
                calls = self._conversation.capture(path, payload)
        except (ValueError, AttributeError, KeyError, TypeError, RecursionError):
            if not incomplete:
                raise EndpointError('invalid tool-enabled model response',
                                    response_received=True, attempts=attempts) from None
            content = ''
        finally:
            self.response_output = evidence.response_output
            if self._native_search:
                self.failed_search_calls = evidence.failed_search_calls
                if evidence.searched:
                    self.search_result = {'provider': self._provider, 'queries': evidence.queries,
                                          'results': list(evidence.results.values())}
        incomplete_reason = None
        if incomplete:
            if path == 'responses':
                details = payload.get('incomplete_details')
                reason = details.get('reason') if isinstance(details, dict) else None
                if reason in ('max_output_tokens', 'content_filter'):
                    incomplete_reason = reason
                finish = {'max_output_tokens': 'length', 'content_filter': 'content_filter'}.get(incomplete_reason)
            else:
                incomplete_reason = 'max_output_tokens' if finish == 'length' else 'content_filter'
        usage = payload.get('usage')
        usage = usage if isinstance(usage, dict) else {}
        prompt_key, completion_key = (('input_tokens', 'output_tokens') if path == 'responses' else
                                      ('prompt_tokens', 'completion_tokens'))
        return SimpleNamespace(
            choices=[SimpleNamespace(message=SimpleNamespace(content=content), finish_reason=finish)],
            usage=SimpleNamespace(prompt_tokens=_count(usage.get(prompt_key)),
                                  completion_tokens=_count(usage.get(completion_key))),
            response_incomplete=incomplete, incomplete_reason=incomplete_reason,
            model=payload.get('model'), transport_attempts=attempts, unknown_transport_attempts=attempts - 1,
            function_calls=calls)


def with_web_search(base_url, api_key, model, *, timeout, allowed_domains, client=None, conversation=None):
    """Adapt a role client on an official route. Unsupported routes get no native tool."""
    try:
        provider = _route(base_url, model)
    except ValueError:
        return None
    if client is None:
        client = Client(base_url=base_url, api_key=api_key, timeout=timeout)
    return _RoleClient(client, provider, api_key, allowed_domains, conversation, native_search=True)


def with_local_tools(base_url, api_key, *, timeout, client, conversation):
    """Use function calling on the workflow's existing Chat Completions route."""
    if client is None:
        client = Client(base_url=base_url, api_key=api_key, timeout=timeout)
    return _RoleClient(client, None, api_key, (), conversation, native_search=False)
