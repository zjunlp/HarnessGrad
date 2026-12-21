"""Credential-safe manual model checks for the customization flow."""
from __future__ import annotations

from console.common.settings import DOMAIN_MODEL_INHERITANCE, SETTINGS_FIELDS, domain_model_mode, valid_provider_model
from console.domain.workflow import (DOMAIN_MODEL_PREFIXES, _HARNESS_VERSION, _read, _validate_model_profile, codex_actor_problem,
                                     domain_model_environment, domain_model_prefix)

MODEL_PROBE_TIMEOUT = 12


def _effective_provider(profiles, prefix):
    for side, configured_prefix in DOMAIN_MODEL_PREFIXES.items():
        if prefix == configured_prefix:
            uid = profiles.get(side, {}).get('provider')
            return profiles.get('providers', {}).get(uid)
    return None


def model_status(env, profiles):
    """Readiness is a local configuration check and never calls the provider."""
    from harnessgrad.customization.workflow.native_web import search_capability

    result = {'native_web_search': search_capability(env.get('HG_CUSTOMIZATION_BASE_URL'),
                                                    env.get('HG_CUSTOMIZATION_MODEL'))}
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
        model = env.get(prefix + 'MODEL', '').strip() or None
        provider = _effective_provider(profiles, prefix)
        if provider is not None and not valid_provider_model(model, provider):
            model = None
            ready = False
        result[role] = {'model': model, 'ready': ready, 'source': source}
    return result


def probe_role(workflow, profiles, side, body):
    """Probe either the effective configuration or an unsaved form choice."""
    result = {'ok': False, 'protocol': 'responses' if side == 'domain_actor' else 'chat_completions',
              'code': 'invalid_configuration'}
    fields = set(SETTINGS_FIELDS)
    if (set(body) - fields - {'side', 'mode', 'provider'} or not all(isinstance(value, str) for value in body.values())):
        return 200, result
    mode = body.get('mode')
    provider_id = body.get('provider')
    if provider_id is not None:
        if mode is not None or set(body) - {'side', 'provider', 'model'}:
            return 200, result
        provider = (profiles.get('providers') or {}).get(provider_id)
        if not provider:
            return 200, result
        model = body.get('model', '')
        if not valid_provider_model(model, provider):
            return 200, {**result, 'code': 'invalid_provider_model'}
        try:
            base_env = workflow.model_environment(saved_models={})
        except (OSError, ValueError):
            return 200, result
        draft = {'base_url': provider['base_url'], 'api_key': provider['api_key'], 'model': model}
        env = domain_model_environment(base_env, {**profiles, side: draft})
    else:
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
        if mode == 'custom' or edited_fields:
            prefix = domain_model_prefix(side, env)
            current_url = env.get(prefix + 'BASE_URL', '')
            base_url = body.get('base_url', '').strip() or current_url
            model = body.get('model', '').strip() or env.get(prefix + 'MODEL', '')
            api_key = body.get('api_key', '').strip()
            if not api_key and base_url != current_url:
                result['error'] = 'api-key-required-for-different-base-url'
                if side == 'customization':
                    from harnessgrad.customization.workflow.native_web import search_capability

                    result['native_web_search'] = search_capability(base_url, model)
                return 400, result
            draft = {'base_url': base_url, 'model': model, 'api_key': api_key or env.get(prefix + 'API_KEY', '')}
            env = domain_model_environment(base_env, {**profiles, side: draft})
        else:
            prefix = domain_model_prefix(side, env)
            provider = _effective_provider(profiles, prefix)
            if provider is not None and not valid_provider_model(env.get(prefix + 'MODEL', ''), provider):
                return 200, {**result, 'code': 'invalid_provider_model'}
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
    result = {'ok': False, 'protocol': 'chat_completions'}
    if side == 'customization':
        from harnessgrad.customization.workflow.native_web import search_capability

        result['native_web_search'] = search_capability(base_url, model)

    try:
        if not model.strip() or any(ord(c) < 32 or ord(c) == 127 for c in model):
            raise ValueError('invalid model name')
        client = Client(base_url=base_url, api_key=api_key, timeout=MODEL_PROBE_TIMEOUT, max_attempts=1)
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
