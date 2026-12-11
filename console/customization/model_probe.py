"""Credential-safe manual model checks for the customization flow."""
from __future__ import annotations

from console.common.settings import DOMAIN_MODEL_INHERITANCE, SETTINGS_FIELDS, domain_model_mode
from console.customization.workflow import (
    DOMAIN_MODEL_PREFIXES, _HARNESS_VERSION, _read, _validate_model_profile,
    codex_actor_problem, domain_model_environment, domain_model_prefix,
)

MODEL_PROBE_TIMEOUT = 12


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
    if (set(body) - fields - {'side', 'mode'} or not all(isinstance(value, str) for value in body.values())):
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
    if side == 'customization' and env.get('HG_CUSTOMIZATION_PI_WIRE_API') == 'openai-responses':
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
    return 200, probe_model(env, side=side)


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
        status = error.status
        if status in (401, 403):
            code = 'authentication'
        elif status == 404:
            code = 'model_unavailable'
        elif status in (400, 405, 415, 422, 501) or (status is not None and 300 <= status < 400):
            code = 'unsupported_protocol'
        elif status == 429:
            code = 'rate_limited'
        elif not error.attempts:
            code = 'invalid_configuration'
        elif error.response_received:
            code = 'invalid_response'
        else:
            code = 'unreachable'
        return {**result, 'code': code}
    return {**result, 'ok': True}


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
