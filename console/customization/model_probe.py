"""Credential-safe manual model checks for the customization flow."""
from __future__ import annotations

import json
import time

from console.common.settings import DOMAIN_MODEL_INHERITANCE, SETTINGS_FIELDS, domain_model_mode
from console.customization.workflow import (
    DOMAIN_MODEL_PREFIXES, _HARNESS_VERSION, _read, _validate_model_profile,
    codex_actor_problem, domain_model_environment, domain_model_prefix,
)

MODEL_PROBE_TIMEOUT = 12
_WORKFLOW_WIRE_API = 'HG_CUSTOMIZATION_PI_WIRE_API'
_DEFAULT_WIRE_API = 'openai-completions'
_RESPONSES_WIRE_API = 'openai-responses'
_NATIVE_PROBE_PROMPT = (
    'Use web search once to find the official World Meteorological Organization website. '
    'Do not call the local test function. Reply with the link only.'
)


def model_status(env, profiles):
    """Readiness is a local configuration check and never calls the provider."""
    from harnessgrad.customization.workflow.research import search_capability

    result = {'web_search': search_capability(env)}
    for side, configured_prefix in DOMAIN_MODEL_PREFIXES.items():
        role = 'workflow' if side == 'customization' else side.removeprefix('domain_')
        prefix = domain_model_prefix(side, env)
        mode = domain_model_mode(side, profiles.get(side, {}))
        source = 'saved' if mode == 'custom' else 'inherited' if prefix != configured_prefix else 'server'
        if side == 'domain_actor':
            ready = codex_actor_problem(env, timeout=MODEL_PROBE_TIMEOUT) is None
        else:
            try:
                _validate_model_profile(env, prefix, MODEL_PROBE_TIMEOUT)
            except (ValueError, RuntimeError):
                ready = False
            else:
                ready = True
        result[role] = {'model': env.get(prefix + 'MODEL', '').strip() or None, 'ready': ready, 'source': source}
    return result


def probe_role(workflow, profiles, side, body):
    """Probe either the effective configuration or an unsaved form choice."""
    result = {'ok': False, 'protocol': 'responses' if side == 'domain_actor' else 'chat_completions',
              'code': 'invalid_configuration'}
    fields = set(SETTINGS_FIELDS)
    if side == 'customization':
        fields.add('wire_api')
    check = body.get('check')
    if check == 'native_search' and side == 'customization':
        result['native_search'] = {'state': 'unconfigured', 'reason': 'invalid_configuration'}
    elif check is not None:
        return 200, result
    if (set(body) - fields - {'side', 'mode', 'check'}
            or not all(isinstance(value, str) for value in body.values())):
        return 200, result
    wire_api = body.get('wire_api')
    if wire_api is not None and wire_api not in (_DEFAULT_WIRE_API, _RESPONSES_WIRE_API):
        return 200, result
    mode = body.get('mode')
    if mode not in (None, 'custom', 'server', 'inherit') or (mode == 'inherit' and side not in DOMAIN_MODEL_INHERITANCE):
        return 200, result
    edited_fields = fields & body.keys()
    if mode in ('server', 'inherit') and edited_fields:
        return 200, result
    try:
        base_env = workflow.model_environment(saved_models={})
    except (OSError, ValueError):
        return 200, result
    if mode in ('server', 'inherit'):
        profiles = {**profiles, side: {'mode': mode}}
    env = domain_model_environment(base_env, profiles)
    if side == 'customization' and (wire_api or env.get(_WORKFLOW_WIRE_API)) == _RESPONSES_WIRE_API:
        result['protocol'] = 'responses'
    if mode == 'custom' or edited_fields:
        prefix = domain_model_prefix(side, env)
        current_url = env.get(prefix + 'BASE_URL', '')
        base_url = body.get('base_url', '').strip() or current_url
        model = body.get('model', '').strip() or env.get(prefix + 'MODEL', '')
        api_key = body.get('api_key', '').strip()
        if not api_key and base_url != current_url:
            result['error'] = 'api-key-required-for-different-base-url'
            return 400, result
        draft = {'base_url': base_url, 'model': model, 'api_key': api_key or env.get(prefix + 'API_KEY', '')}
        if side == 'customization':
            draft['wire_api'] = wire_api or env.get(_WORKFLOW_WIRE_API, _DEFAULT_WIRE_API)
        env = domain_model_environment(base_env, {**profiles, side: draft})
    if side == 'domain_actor':
        from harnessgrad.customization.workflow.actor_preflight import probe_harness

        if codex_actor_problem(env, timeout=MODEL_PROBE_TIMEOUT):
            return 200, result
        try:
            source = workflow._base_harness_paths()['codex']
            harness = workflow._prepared_base_harness('codex', source, env)
            manifest = _read(harness / 'harness.json', default={})
        except (OSError, ValueError, KeyError):
            return 200, {**result, 'code': 'harness_unavailable'}
        result = probe_harness(harness, env, platform=workflow.platform, timeout=MODEL_PROBE_TIMEOUT)
        runtime = manifest.get('_codex_runtime')
        if isinstance(runtime, dict) and isinstance(version := runtime.get('version'), str):
            version = version.removeprefix('codex-cli ')
            if _HARNESS_VERSION.fullmatch(version):
                result['installation'] = {'version': version}
                adapter = manifest.get('version')
                if isinstance(adapter, str) and _HARNESS_VERSION.fullmatch(adapter):
                    result['installation']['adapter_version'] = adapter
        return 200, result
    if check == 'native_search':
        return 200, probe_native_search(env)
    return 200, probe_model(env, side=side)


def _native_setup(env):
    from harnessgrad.customization.workflow.research.native import native_match
    from methods.endpoint_client import EndpointError, validate_config

    prefix = domain_model_prefix('customization', env)
    base_url = env.get(prefix + 'BASE_URL', '')
    model = env.get(prefix + 'MODEL', '')
    api_key = env.get(prefix + 'API_KEY', '')
    wire_api = env.get(_WORKFLOW_WIRE_API, _DEFAULT_WIRE_API)
    if (not base_url or not model.strip() or wire_api not in (_DEFAULT_WIRE_API, _RESPONSES_WIRE_API)
            or any(ord(char) < 32 or ord(char) == 127 for char in model)):
        match = None
        status = {'state': 'unconfigured', 'reason': 'invalid_configuration'}
    else:
        match = native_match(base_url, model, wire_api)
        status = {'state': match.state}
        for field in ('provider', 'label', 'reason'):
            if value := getattr(match, field):
                status[field] = value
        if match.state == 'ready':
            try:
                validate_config(base_url=base_url, api_key=api_key, timeout=MODEL_PROBE_TIMEOUT)
            except EndpointError:
                status.update(state='unconfigured', reason='invalid_configuration')
    return status, match, base_url, model, api_key, wire_api


def native_search_status(env):
    """Identify the effective model's native search route without a request."""
    return _native_setup(env)[0]


def probe_native_search(env):
    """Send one public test query and check for provider-reported search use."""
    from harnessgrad.customization.workflow.research.native import native_request
    from harnessgrad.customization.workflow.research.native_events import search_outcome
    from methods.endpoint_client import Client, EndpointError

    status, match, base_url, model, api_key, wire_api = _native_setup(env)
    responses = wire_api == _RESPONSES_WIRE_API
    result = {'ok': False, 'native_search': status,
              'protocol': 'responses' if responses else 'chat_completions'}
    if status['state'] != 'ready':
        return result
    # Verify search alongside a function declaration, as in a Pi turn. The test
    # has no run context and does not execute functions.
    function = {'name': 'local_test_function', 'description': 'A local test function. Do not call it.',
                'parameters': {'type': 'object', 'properties': {}, 'additionalProperties': False}}
    body = {'model': model, 'stream': True}
    if responses:
        body.update(input=_NATIVE_PROBE_PROMPT, store=False, tools=[{'type': 'function', **function}])
    else:
        body.update(messages=[{'role': 'user', 'content': _NATIVE_PROBE_PROMPT}],
                    tools=[{'type': 'function', 'function': function}])
    try:
        body = native_request(match, body, probe=True)
        client = Client(base_url=base_url, api_key=api_key, timeout=MODEL_PROBE_TIMEOUT, max_attempts=1)
        # Inspect all stream frames, including search events omitted from the final reply.
        # Reuse the bounded endpoint transport and its no-redirect credential handling.
        evidence, _ = client._request_object(
            path='responses' if responses else 'chat/completions', body=body,
            deadline=time.monotonic() + MODEL_PROBE_TIMEOUT, accept='text/event-stream',
            decode=lambda raw, attempts: _decode_native_probe(raw, attempts, match.provider, responses=responses),
        )
    except ValueError:
        code = 'invalid_configuration'
    except EndpointError as error:
        code = _probe_error_code(error)
    else:
        status['source_count'] = len(evidence['sources'])
        outcome = search_outcome(evidence)
        if outcome == 'completed':
            status.update(state='succeeded')
            status.pop('reason', None)
            return {**result, 'ok': True}
        if outcome == 'failed':
            code = 'search_failed'
        else:
            status.update(state='not_observed', reason='no_search_evidence')
            return result
    status.update(state='failed', reason=code)
    return {**result, 'code': code}


def _probe_events(raw):
    """Yield response objects from an SSE body or a complete JSON reply."""
    if raw.lstrip().startswith(b'{'):
        yield None, json.loads(raw), True
        return
    event = None
    fields = []
    for line in [*raw.splitlines(), b'']:
        if line.startswith(b'data:'):
            fields.append(line[5:].removeprefix(b' '))
        elif line.startswith(b'event:'):
            event = line[6:].strip().decode('ascii')
        elif not line:
            if fields:
                payload = b'\n'.join(fields)
                if payload.strip() != b'[DONE]':
                    yield event, json.loads(payload), False
            event, fields = None, []


def _decode_native_probe(raw, attempts, provider, *, responses):
    from harnessgrad.customization.workflow.research.native_events import NativeEvidence
    from methods.endpoint_client import EndpointError

    evidence = NativeEvidence(provider)
    completed = False
    try:
        for event, value, complete_json in _probe_events(raw):
            if not isinstance(value, dict):
                raise ValueError
            if event and 'type' not in value:
                value = {**value, 'type': event}
            kind = value.get('type')
            if value.get('error') or kind in ('error', 'response.failed', 'response.incomplete'):
                raise ValueError
            if responses:
                response = value.get('response') if kind == 'response.completed' else value if complete_json else None
                if (isinstance(response, dict) and isinstance(response.get('output'), list)
                        and response.get('status') in (None, 'completed') and not response.get('error')):
                    completed = True
            elif isinstance(choices := value.get('choices'), list) and choices:
                completed |= any(
                    isinstance(choice, dict) and (
                        (complete_json and isinstance(choice.get('message'), dict))
                        or isinstance(choice.get('finish_reason'), str) and bool(choice['finish_reason'])
                    ) for choice in choices
                )
            evidence.feed(value)
        if not completed:
            raise ValueError
        return evidence.result()
    except (ValueError, TypeError, RecursionError):
        raise EndpointError('invalid native search test response', response_received=True, attempts=attempts) from None


def probe_model(env: dict, *, side: str) -> dict:
    """Run a single small request on the selected model's actual wire protocol."""
    from methods.endpoint_client import Client, EndpointError

    prefix = domain_model_prefix(side, env)
    base_url = env.get(prefix + 'BASE_URL', '')
    model = env.get(prefix + 'MODEL', '')
    api_key = env.get(prefix + 'API_KEY', '')
    api = env.get('HG_CUSTOMIZATION_PI_WIRE_API', 'openai-completions') if side == 'customization' else 'openai-completions'
    result = {'ok': False, 'protocol': 'responses' if api == 'openai-responses' else 'chat_completions'}
    if api not in ('openai-completions', 'openai-responses'):
        return {**result, 'code': 'invalid_configuration'}
    try:
        if not model.strip() or any(ord(c) < 32 or ord(c) == 127 for c in model):
            raise ValueError('invalid model name')
        client = Client(base_url=base_url, api_key=api_key, timeout=MODEL_PROBE_TIMEOUT, max_attempts=1)
        if api == 'openai-responses':
            response, _ = client.request_responses_stream(body={
                'model': model, 'input': 'Reply with one word: OK.', 'stream': True, 'store': False,
            })
            if not _responses_text(response):
                return {**result, 'code': 'invalid_response'}
        else:
            from harnessgrad.improvement.model import JsonModel, ModelReplyError

            callback = JsonModel(base_url=base_url, api_key=api_key, model=model, client=client,
                                 max_calls=1, system_prompt='Return exactly one JSON object.',
                                 thinking=env.get(prefix + 'THINKING') or None,
                                 response_format=env.get(prefix + 'RESPONSE_FORMAT') or None)
            try:
                callback('Reply with {"ok": true}.')
            except ModelReplyError:
                return {**result, 'code': 'invalid_response'}
    except ValueError:
        return {**result, 'code': 'invalid_configuration'}
    except EndpointError as error:
        return {**result, 'code': _probe_error_code(error)}
    return {**result, 'ok': True}


def _probe_error_code(error):
    status = error.status
    if status in (401, 403):
        return 'authentication'
    if status == 404:
        return 'model_unavailable'
    if status in (400, 405, 415, 422, 501) or (status is not None and 300 <= status < 400):
        return 'unsupported_protocol'
    if status == 429:
        return 'rate_limited'
    if not error.attempts:
        return 'invalid_configuration'
    if error.response_received:
        return 'invalid_response'
    return 'unreachable'


def _responses_text(response):
    output = response.get('output')
    if not isinstance(output, list):
        return False
    for item in output:
        if not isinstance(item, dict) or item.get('type') != 'message':
            continue
        content = item.get('content')
        if not isinstance(content, list):
            continue
        for part in content:
            if isinstance(part, dict) and part.get('type') == 'output_text':
                value = part.get('text')
                if isinstance(value, str) and value.strip():
                    return True
    return False
