"""Project hosted model search responses and stream events into research evidence."""
from __future__ import annotations

from copy import deepcopy
from ipaddress import ip_address
import re
from urllib.parse import unquote, unquote_plus, urlsplit, urlunsplit


_SECRET_PARAMETER = re.compile(
    r'(?:^|[^a-z0-9])(?:api[_-]?key|access[_-]?key|token|secret|password|auth|authorization|'
    r'credential|signature|sig|jwt|cookie)(?:$|[^a-z0-9])', re.I,
)
_HOST_LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]*[a-z0-9])?', re.I | re.ASCII)
_SOURCE_TEXT = {
    'title': ('title', 'name'),
    'snippet': ('snippet', 'summary'),
    'content': ('content', 'snippet', 'summary', 'description'),
    'site_name': ('site_name', 'site', 'media'),
    'published_at': ('published_at', 'publish_time', 'publish_date', 'published_date', 'page_age'),
    'refer': ('refer',),
}
_SOURCE_URL = {
    'site_icon': ('site_icon', 'logo_url', 'icon'),
    'image_url': ('image_url',),
}
_CITATION_TYPES = ('url_citation', 'web_search_result_location')
_ACTION_TYPES = ('search', 'open_page', 'find_in_page', 'read_link')
_ACTION_KINDS = ('search', 'deep_search', 'image_search', 'deep_image_search', 'read_link')
_STATUS_ORDER = {
    'queued': 0, 'in_progress': 1, 'searching': 2, 'completed': 3, 'failed': 3,
    'cancelled': 3, 'incomplete': 3,
}
_FINAL_RESPONSES = ('response.completed', 'response.incomplete', 'response.failed')
_SEARCH_PROGRESS = {
    'response.web_search_call.in_progress': 'in_progress',
    'response.web_search_call.searching': 'searching',
    'response.web_search_call.completed': 'completed',
    'response.web_search_call.failed': 'failed',
}


def _obj(value):
    return value if isinstance(value, dict) else {}


def _objects(value):
    return (item for item in value if isinstance(item, dict)) if isinstance(value, list) else ()


def _index(value, default=None):
    return value if type(value) is int and value >= 0 else default


def _append_once(values, value):
    if value not in values:
        values.append(value)


def _secret_parameters(component):
    # Keep the provider's spelling and order for ordinary query parameters.
    return '&'.join(part for part in component.split('&')
                    if not _SECRET_PARAMETER.search(unquote_plus(part.partition('=')[0])))


def search_outcome(evidence):
    """Distinguish a completed search from a start signal or a search error."""
    if evidence.get('error') or evidence.get('code'):
        return 'failed'
    if not evidence.get('observed'):
        return 'incomplete'
    actions = evidence.get('actions') or []
    if (evidence.get('sources') or any(
        name != 'search_intents' and value for name, value in (evidence.get('usage') or {}).items()
    ) or any(action.get('status') == 'completed' and not action.get('error_code')
             for action in actions)):
        return 'completed'
    if any(action.get('status') == 'failed' or action.get('error_code') for action in actions):
        return 'failed'
    return 'incomplete'


class NativeEvidence:
    """Collect only known fields from one model response, streamed or complete."""

    def __init__(self, provider, *, credential=None):
        self.provider = provider
        self._credential = credential
        self._sources = {}
        self._actions = []
        self._call_slots = {}
        self._call_ids = {}
        self._usage = {}
        self._search_reported = False

    def _text(self, value, *, multiline=False):
        if (not isinstance(value, str) or not value.strip()
                or (self._credential and self._credential in value)):
            return None
        if any((ord(char) < 32 or 127 <= ord(char) <= 159 or 0xD800 <= ord(char) <= 0xDFFF)
               and not (multiline and char in '\r\n\t') for char in value):
            return None
        return value.strip()

    def _url(self, value):
        if not self._text(value) or any(char.isspace() or char == '\\' for char in value):
            return None
        if self._credential and self._credential in unquote(value):
            return None
        try:
            parts = urlsplit(value)
            host = parts.hostname
            if (parts.scheme not in ('http', 'https') or not host or '%' in host
                    or parts.username is not None or parts.password is not None):
                return None
            try:
                address = ip_address(host)
            except ValueError:
                host = host.rstrip('.').encode('idna').decode('ascii').lower()
                if ('.' not in host
                        or host.endswith(('.localhost', '.local', '.internal'))
                        or not all(_HOST_LABEL.fullmatch(label) for label in host.split('.'))
                        or host.rsplit('.', 1)[-1].isdigit()
                        or re.fullmatch(r'0x[0-9a-f]+', host.rsplit('.', 1)[-1])):
                    return None
            else:
                if not address.is_global or address.is_multicast:
                    return None
                host = f'[{address}]' if address.version == 6 else str(address)
            default = 443 if parts.scheme == 'https' else 80
            port = parts.port
            authority = f'{host}:{port}' if port not in (None, default) else host
            return urlunsplit((parts.scheme, authority, parts.path or '/', _secret_parameters(parts.query),
                               _secret_parameters(parts.fragment)))
        except (ValueError, UnicodeError):
            return None

    def _source(self, row, *, citation=False, action=None):
        url = self._url(row.get('url')) or self._url(row.get('link'))
        if url is None:
            return
        source = self._sources.setdefault(url, {'url': url})
        for field, aliases in _SOURCE_TEXT.items():
            for alias in aliases:
                value = self._text(row.get(alias), multiline=field in ('snippet', 'content'))
                if field == 'title' and value and value.lower().startswith(('https://', 'http://')):
                    value = self._url(value)
                if value is not None:
                    # A citation can fall back to the URL as its title. Prefer
                    # the actual page title if a richer source row also arrives.
                    if field == 'title' and source.get(field) == url:
                        source[field] = value
                    else:
                        source.setdefault(field, value)
                    break
        for field, aliases in _SOURCE_URL.items():
            for alias in aliases:
                if value := self._url(row.get(alias)):
                    source.setdefault(field, value)
                    break
        if citation:
            indices = {field: value for field in ('index', 'start_index', 'end_index')
                       if (value := _index(row.get(field))) is not None}
            if indices:
                _append_once(source.setdefault('citations', []), indices)
        elif (index := _index(row.get('index'))) is not None:
            source.setdefault('index', index)
        if action is not None:
            _append_once(action.setdefault('source_urls', []), url)

    def _annotations(self, annotations):
        for item in _objects(annotations):
            if item.get('type') in _CITATION_TYPES:
                self._search_reported = True
                self._source({**item, **_obj(item.get('url_citation'))}, citation=True)

    def _search_sources(self, rows, *, action=None):
        for row in _objects(rows):
            self._search_reported = True
            self._source(row, action=action)

    def _action(self, item, *, channel, slot=None, event_id=None, fallback_status=None):
        call_id = event_id or item.get('id')
        id_key = (channel, call_id) if isinstance(call_id, str) and call_id else None
        record = self._call_ids.get(id_key)
        if record is None and slot is not None:
            record = self._call_slots.get(slot)
        if record is None:
            record = {}
            self._actions.append(record)
        if id_key is not None:
            self._call_ids[id_key] = record
        if slot is not None:
            self._call_slots[slot] = record
        action = _obj(item.get('action'))
        action_type = action.get('type')
        if action_type in _ACTION_TYPES:
            record['type'] = action_type
        kind = item.get('kind')
        if kind in _ACTION_KINDS:
            record['kind'] = kind
        status = item.get('status')
        if not status and _STATUS_ORDER.get(record.get('status'), -1) < _STATUS_ORDER['completed']:
            status = fallback_status
        if (isinstance(status, str) and status in _STATUS_ORDER
                and _STATUS_ORDER[status] >= _STATUS_ORDER.get(record.get('status'), -1)):
            record['status'] = status
        queries = action.get('queries')
        for raw in [*(queries if isinstance(queries, list) else []), action.get('query')]:
            if query := self._text(raw):
                _append_once(record.setdefault('queries', []), query)
        if url := self._url(action.get('url')):
            record['url'] = url
        if pattern := self._text(action.get('pattern')):
            record['pattern'] = pattern
        error_code = _obj(item.get('error')).get('code')
        if error_code in ('unavailable', 'url_not_accessible', 'url_not_allowed'):
            record['error_code'] = error_code
        self._search_sources(action.get('sources'), action=record)
        self._search_sources(item.get('sources'), action=record)
        if self.provider in ('glm', 'zhipu'):
            # GLM Responses adds URL strings in action.source and a separate
            # results array. Expose only link and display fields from the rows.
            if isinstance(source_links := action.get('source'), list):
                for url in source_links:
                    self._source({'url': url}, action=record)
            self._search_sources(item.get('result'), action=record)
        if page := _obj(item.get('page')):
            self._source(page, action=record)
        self._search_reported = True

    def _responses_item(self, item, index=None, fallback_status=None):
        if item.get('type') == 'web_search_call':
            self._action(item, channel='responses', slot=('responses', index) if index is not None else None,
                         fallback_status=fallback_status)
        elif item.get('type') == 'message' and item.get('role') in (None, 'assistant'):
            for part in _objects(item.get('content')):
                self._responses_part(part)

    def _responses_part(self, part):
        if part.get('type') in ('output_text', 'text'):
            self._annotations(part.get('annotations'))

    def _chat_choice(self, choice, position):
        index = _index(choice.get('index'), position)
        message = _obj(choice.get('message')) or _obj(choice.get('delta'))
        if message.get('role') not in (None, 'assistant'):
            return
        self._annotations(message.get('annotations'))
        if self.provider in ('hy', 'hunyuan'):
            self._search_sources(message.get('search_results'))
        if self.provider != 'deepseek':
            return
        progress = _obj(choice.get('server_tool_event'))
        phase = progress.get('type')
        if phase in ('call_started', 'call_completed'):
            call = _obj(progress.get('call'))
            self._deepseek_call(call, index, _index(progress.get('step')), _index(call.get('index')),
                                'in_progress' if phase == 'call_started' else 'completed')
        for step_position, step in enumerate(_objects(message.get('server_tool_calls'))):
            step_index = _index(step.get('index'), step_position)
            for call_position, call in enumerate(_objects(step.get('calls'))):
                self._deepseek_call(call, index, step_index, _index(call.get('index'), call_position),
                                    'completed' if choice.get('finish_reason') else None)

    def _deepseek_call(self, call, choice, step, index, status=None):
        if call.get('type') in ('deepseek_web_search', 'deepseek_read_url'):
            channel = ('chat', choice)
            slot = (*channel, step, index) if step is not None and index is not None else None
            self._action(call, channel=channel, slot=slot, fallback_status=status)

    def _provider_usage(self, body):
        usage = _obj(body.get('usage'))
        counts = {}
        if self.provider == 'deepseek':
            tools = _obj(usage.get('server_tool_use'))
            counts = {'search_requests': tools.get('tool_search'), 'fetch_requests': tools.get('tool_fetch'),
                      'image_search_requests': tools.get('tool_image_search')}
        elif self.provider in ('hy', 'hunyuan'):
            counts['search_requests'] = _obj(usage.get('tool_usage')).get('web_search_call')
        elif self.provider == 'mimo':
            tools = _obj(usage.get('web_search_usage'))
            counts = {'search_requests': tools.get('tool_usage'), 'page_requests': tools.get('page_usage')}
        elif self.provider == 'qwen':
            counts['search_requests'] = _obj(_obj(body.get('tool_usage')).get('web_search')).get('num_requests')
            tools = _obj(usage.get('x_tools'))
            # The x_tools counters can increment when a search intent is
            # recognized, even if subsequent retrieval is rate-limited.
            counts['search_intents'] = max(_index(value, 0) for value in (
                _obj(tools.get('web_search')).get('count'), _obj(tools.get('search')).get('count'),
            ))
        for name, raw in counts.items():
            if count := _index(raw):
                self._usage[name] = max(self._usage.get(name, 0), count)

    def feed(self, event_or_response):
        """Accept a parsed SSE data object or a non-streaming response object."""
        body = _obj(event_or_response)
        event = body.get('type')
        if not isinstance(event, str):
            event = None
        if event in _FINAL_RESPONSES:
            body = _obj(body.get('response'))
        elif event in ('response.output_item.added', 'response.output_item.done'):
            self._responses_item(_obj(body.get('item')), _index(body.get('output_index')),
                                 'completed' if event.endswith('.done') else 'queued')
        elif event in ('response.content_part.added', 'response.content_part.done'):
            self._responses_part(_obj(body.get('part')))
        elif event == 'response.output_text.annotation.added':
            self._annotations([body.get('annotation')])
        elif event in _SEARCH_PROGRESS:
            index = _index(body.get('output_index'))
            if index is not None or isinstance(body.get('item_id'), str):
                self._action(body, channel='responses', slot=('responses', index) if index is not None else None,
                             event_id=body.get('item_id'), fallback_status=_SEARCH_PROGRESS[event])
        output = body.get('output')
        if isinstance(output, list):
            fallback_status = 'completed' if event == 'response.completed' or body.get('status') == 'completed' else None
            for index, item in enumerate(output):
                self._responses_item(_obj(item), index, fallback_status)
        choices = body.get('choices')
        if isinstance(choices, list):
            for index, choice in enumerate(choices):
                self._chat_choice(_obj(choice), index)
        if self.provider in ('glm', 'zhipu'):
            self._search_sources(body.get('web_search'))
        self._provider_usage(body)

    def result(self):
        """Snapshot display evidence without assistant text or continuation items."""
        return deepcopy({
            'observed': self._search_reported or any(name != 'search_intents' for name in self._usage),
            'sources': list(self._sources.values()),
            'actions': [{'type': 'search', **action} for action in self._actions],
            **({'usage': self._usage} if self._usage else {}),
        })
