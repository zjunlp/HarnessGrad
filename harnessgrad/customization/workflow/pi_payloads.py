"""Project known Pi and HarnessGrad payloads onto public Console records."""
from __future__ import annotations

import json
import math
import re

from .agents.roles import COMMON, INSTRUCTIONS

_OMITTED = '[private runtime content omitted]'
_MCP_PREFIX = 'mcp__harnessgrad__'
_DISPATCH = frozenset({
    'run_build', 'run_verify', 'run_training', 'run_validation', 'run_improve', 'compare_candidate',
    'run_independent_trial', 'submit_review', 'submit_candidate', 'search_web', 'fetch_source',
})
_RECEIPT = 'id kind status'
_CASE = 'id purpose state version'
_SOURCE = 'source_id title locator offset next_offset text status artifact_id filename url network_route bytes'
_FIELDS = {
    'record_decision': 'recorded', 'withdraw_candidate': 'withdrawn', 'record_blocker': 'stopped',
    'submit_solution': 'submitted', 'submit_finish_review': 'submitted', 'report_no_change': 'submitted',
    'read_draft': _CASE, 'submit_case': _CASE, 'record_plan': 'revision', 'register_scorer': 'name kind version',
    'publish_cases': 'dataset_version validation_version', 'case_format': 'notes revision review_notes',
    'read_source': _SOURCE, 'register_evidence': 'source_id path',
    'save_plugin': 'ref id version description', 'checkout_plugin': 'ref directory',
    'request_finish': 'frozen', 'status': 'target candidate_id minimum_validation_families current',
}
_PRIVATE_KEYS = frozenset({
    'apikey', 'apikeys', 'authorization', 'cookie', 'cookies', 'credentials', 'environment', 'environ', 'env',
    'headers', 'accesstoken', 'refreshtoken', 'password', 'secret', 'token', 'tokens', 'idempotencykey',
    'system', 'systemprompt', 'developerprompt', 'roleprompt', 'internalprompt', 'messages', 'sessionentries',
    'thinking', 'thinkingsignature', 'reasoning', 'reasoningcontent', 'reasoningdetails',
})
_PRIVATE_ROLES = frozenset({'system', 'developer', 'user', 'assistant', 'tool', 'toolResult', 'bashExecution'})
_SESSION_ENTRIES = frozenset({'message', 'custom', 'custom_message', 'compaction', 'branch_summary',
                              'model_change', 'thinking_level_change', 'label', 'session_info'})
_REASONING = re.compile(r'(?is)<(think|thinking|reasoning)(?:\s[^>]*)?>.*?(?:</\1>|\Z)')
_ENV_LINE = re.compile(r'(?m)^(?:export[ \t]+)?[A-Z_][A-Z0-9_]*=[^\r\n]+$')
_JSON_START = re.compile(r"""(?m)^[ \t]*[\[{]|^[^\r\n{}]*?[ \t][{](?=[ \t]*['"])""")
_PRIVATE_FRAME = re.compile(
    r"""['"](?:type|role)['"]\s*:\s*['"](?:session|message|custom_message|compaction|branch_summary|"""
    r"""system|developer|user|assistant|toolResult|thinking|reasoning)['"]"""
    r"""|['"](?:systemPrompt|role_prompt|reasoning_content|thinkingSignature)['"]\s*:"""
)
_PROCESS_ENV = re.compile(r'(?m)^.*?\benviron\(\{[^\r\n]*$')
_PRIVATE_FILE = re.compile(
    r'/hg/(?:config|sessions|gateway\.sock)\b|/proc/(?:self|thread-self|\d+)/(?:environ|fd|cmdline)\b'
    r'|(?:^|[\s/\'"`])\.env(?:[.\s\'"`]|$)|\b(?:printenv|export\s+-p)\b'
    r'|(?:^|[;&|]\s*)\s*(?:env|set)\s*(?=$|[;&|])', re.M
)
_PROMPT_START = re.compile(
    r'(?m)^[ \t]*(?:Use the current assignment and available tools\.'
    r'|Continue the interrupted work in this session\. Resume summary:'
    r'|Completed job results:)[ \t]*(?:\r?\n[ \t]*)?(?=[{\[]|$)'
)
_CONFIG_REGISTRY = frozenset({'models', 'providers', 'mcpServers'})
_JSON = json.JSONDecoder()


def mcp_tool(name):
    if not isinstance(name, str):
        return None
    if name.startswith(_MCP_PREFIX):
        return name.removeprefix(_MCP_PREFIX)
    if name.startswith('mcp__'):
        # The role only exposes HarnessGrad tools. Unknown MCP results have no public projection.
        return ''
    if name in ('get_jobs', 'wait_jobs'):
        return name
    return None


def private_tool_input(value):
    if isinstance(value, str):
        return bool(_PRIVATE_FILE.search(value))
    if isinstance(value, list):
        return any(private_tool_input(item) for item in value)
    if isinstance(value, dict):
        return any(private_tool_input(item) for item in value.values())
    return False


def _protected(value):
    entry, role = value.get('type'), value.get('role')
    if entry in ('thinking', 'reasoning') or (
        isinstance(role, str) and role in _PRIVATE_ROLES and ('content' in value or 'text' in value)
    ):
        return True
    if entry == 'session' and ('version' in value or 'id' in value):
        return True
    if isinstance(entry, str) and entry in _SESSION_ENTRIES and (
        'parentId' in value or 'timestamp' in value or 'message' in value
    ):
        return True
    if any(isinstance(value.get(key), dict) and (
        'apiKey' in value[key] or 'authHeader' in value[key] or key == 'mcpServers'
    ) for key in _CONFIG_REGISTRY):
        return True
    providers = value.get('providers')
    if isinstance(providers, dict) and any(isinstance(config, dict) and ('apiKey' in config or 'authHeader' in config)
                                           for config in providers.values()):
        return True
    return bool({'PATH', 'HOME', 'LANG', 'XDG_DATA_HOME'} & value.keys()) and all(
        isinstance(v, str) and bool(re.fullmatch(r'[A-Z_][A-Z0-9_]*', k)) for k, v in value.items()
    )


def _key(value):
    return re.sub(r'[^a-z0-9]', '', value.lower())


def role_prompt_variants(role, system_prompt=''):
    sections = tuple(filter(None, (COMMON, INSTRUCTIONS.get(role), *system_prompt.split('\n\n', 1))))
    # Split exact prompt lines too, for runtime output limited to a file excerpt.
    return prompt_variants(*sections, *(line.strip() for section in sections for line in section.splitlines()))


def prompt_variants(*parts):
    return tuple(dict.fromkeys(spelling for part in parts if part for spelling in (
        part, json.dumps(part, ensure_ascii=False)[1:-1], json.dumps(part, ensure_ascii=True)[1:-1],
    )))


class PublicPayload:
    def __init__(self, clean_text, private=()):
        self.clean_text = clean_text
        self.private = private

    def value(self, value):
        if isinstance(value, str):
            return self.text(value)
        if isinstance(value, dict):
            if _protected(value):
                return _OMITTED
            return {self.text(key): self.value(item) for key, item in value.items()
                    if _key(key) not in _PRIVATE_KEYS}
        if isinstance(value, list):
            return [self.value(item) for item in value if not (isinstance(item, dict) and _protected(item))]
        if isinstance(value, float) and not math.isfinite(value):
            return None
        return value

    def _json_spans(self, value):
        # Handle both pretty JSON and complete records in a mixed JSONL stream.
        position = 0
        for match in _JSON_START.finditer(value):
            start = match.end() - 1
            if start < position:
                continue
            try:
                decoded, end = _JSON.raw_decode(value, start)
                visible = self.value(decoded)
                if visible == decoded:
                    continue
                replacement = visible if visible == _OMITTED else json.dumps(visible, ensure_ascii=False)
            except (ValueError, RecursionError):
                end = value.find('\n', start)
                end = len(value) if end < 0 else end
                if not _PRIVATE_FRAME.search(value, start, end):
                    continue
                replacement = _OMITTED
            yield value[position:start]
            yield replacement
            position = end
        yield value[position:]

    def _prompts(self, value):
        position = 0
        for match in _PROMPT_START.finditer(value):
            if match.start() < position:
                continue
            yield value[position:match.start()]
            yield _OMITTED
            position = match.end()
            if value[position:position + 1] in ('[', '{'):
                try:
                    _, position = _JSON.raw_decode(value, position)
                except (ValueError, RecursionError):
                    # A truncated private frame has no reliable endpoint.
                    position = len(value)
                    break
        yield value[position:]

    def text(self, value):
        # Do not let raw provider reasoning, prompt frames or complete session
        # records escape through a workspace read, command log or Agent reply.
        # Remove known frames before generic JSON projection can rewrite their contents.
        value = ''.join(self._prompts(value))
        value = ''.join(self._json_spans(value))
        for private in self.private:
            value = value.replace(private, _OMITTED)
        value = _REASONING.sub('', value)
        if '\0' in value and _ENV_LINE.search(value.replace('\0', '\n')):
            value = value.replace('\0', '\n')
        return self.clean_text(_ENV_LINE.sub(_OMITTED, _PROCESS_ENV.sub(_OMITTED, value)))

    def mcp_result(self, tool, value):
        if not isinstance(value, dict) or _protected(value):
            return None
        result = self._fields(value, _RECEIPT if tool in _DISPATCH else _FIELDS.get(tool, ''))
        if tool in ('status', 'get_jobs', 'wait_jobs'):
            if isinstance(jobs := value.get('jobs'), list):
                result['jobs'] = [row for job in jobs if (row := self._fields(job, _RECEIPT))]
        if tool in ('status', 'publish_cases'):
            key = 'coverage' if tool == 'status' else 'counts'
            if counts := self._fields(value.get(key), 'train validation'):
                result[key] = counts
        if tool == 'request_finish' and (receipt := self._fields(value.get('review'), _RECEIPT)):
            result['review'] = receipt
        if tool == 'search_plugins':
            if isinstance(available := value.get('available'), list):
                result['available'] = [row for plugin in available
                                       if (row := self._fields(plugin, 'ref description installable'))]
            for key in ('installed', 'removable'):
                if isinstance(refs := value.get(key), list):
                    result[key] = [self.text(ref) for ref in refs if isinstance(ref, str)]
        if tool == 'checkout_plugin' and isinstance(files := value.get('files'), list):
            result['files'] = [self.text(item) for item in files if isinstance(item, str)]
        if tool == 'read_source' and (citation := self._fields(value.get('citation'), 'locator offset length')):
            result['citation'] = citation
        return result or None

    def _fields(self, value, keys):
        if not isinstance(value, dict):
            return {}
        return {key: self.value(value[key]) for key in keys.split()
                if key in value and type(value[key]) in (str, int, float, bool, type(None))}


def related_jobs(tool, result):
    if not isinstance(result, dict):
        return []
    ids = [result.get('id')] if tool in _DISPATCH else []
    if isinstance(review := result.get('review'), dict):
        ids.append(review.get('id'))
    if isinstance(jobs := result.get('jobs'), list):
        ids.extend(item.get('id') for item in jobs if isinstance(item, dict))
    return [jid for jid in ids if isinstance(jid, str)]
