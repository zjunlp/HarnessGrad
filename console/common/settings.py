"""Console settings persistence and credential-safe presentation.

Paths and environment are caller inputs. No service starts and no filesystem
root is created on import or read.
"""
from __future__ import annotations
import fcntl
import json
import os
import tempfile
import urllib.request
from urllib.parse import urlsplit
from console.runs.record_reader import read_json

DOMAIN_MODEL_SIDES = ('customization', 'domain_actor', 'domain_judge', 'domain_judge_review')
DOMAIN_MODEL_INHERITANCE = frozenset(('domain_judge', 'domain_judge_review'))
SETTINGS_SIDES = ('task', 'meta', 'assistant', *DOMAIN_MODEL_SIDES)
SETTINGS_ALIASES = {'chat': 'meta'}
SETTINGS_FIELDS = ('base_url', 'api_key', 'model')
CUSTOMIZATION_WEB_PROXY_SETTING = 'customization_web_proxy'
DISPLAY_PATHS = frozenset(("", "/", "/v1", "/v1/"))
CUSTOMIZATION_DISPLAY_PATHS = DISPLAY_PATHS | {
    "/api/paas/v4", "/api/paas/v4/", "/compatible-mode/v1", "/compatible-mode/v1/",
}


class InvalidCustomizationSettings(ValueError):
    code = 'bad-customization-settings'


def domain_model_mode(side, profile):
    if profile.get('mode') == 'inherit' and side in DOMAIN_MODEL_INHERITANCE:
        return 'inherit'
    if profile.get('mode') == 'server':
        return 'server'
    return 'custom' if any(profile.get(field) for field in SETTINGS_FIELDS) else 'server'


class SettingsStore:
    def __init__(self, path, legacy_path, environment, *, validate_proxy_url):
        self.path = path
        self.legacy_path = legacy_path
        self.environment = environment
        self.validate_proxy_url = validate_proxy_url

    def read(self) -> dict:
        """Load endpoint roles using saved, legacy-meta and task-environment precedence.

        Callers producing UI data must use redacted rather than serialize credentials.
        """
        data = read_json(self.path)
        chat_fallback = read_json(self.legacy_path)
        out = {}
        for side in SETTINGS_SIDES:
            block = dict(data.get(side) or {})
            for alias, canonical in SETTINGS_ALIASES.items():
                if canonical == side and not block.get("base_url"):
                    block = {**block, **(data.get(alias) or {})}
            if side == "meta" and not block.get("base_url"):
                block = {**chat_fallback, **{k: v for k, v in block.items() if v}}
            out[side] = {field: str(block.get(field) or '').strip() for field in SETTINGS_FIELDS}
            if side in DOMAIN_MODEL_SIDES:
                mode = domain_model_mode(side, {**out[side], 'mode': block.get('mode')})
                if mode != 'custom':
                    out[side] = {field: '' for field in SETTINGS_FIELDS}
                    out[side]['mode'] = mode
        out["task"]["base_url"] = out["task"]["base_url"] or self.environment.get(
            "HG_CONSOLE_TASK_BASE_URL", "").strip()
        out["task"]["api_key"] = out["task"]["api_key"] or self.environment.get(
            "HG_CONSOLE_TASK_API_KEY", "").strip()
        # An absent setting inherits the server default. A saved blank means direct access.
        proxy = data.get(CUSTOMIZATION_WEB_PROXY_SETTING)
        if isinstance(proxy, dict) and 'url' in proxy:
            out[CUSTOMIZATION_WEB_PROXY_SETTING] = {'url': self.validate_proxy_url(proxy['url'])}
        return out

    def write(self, payload: dict) -> dict:
        """Keep blank fields and serialize partial updates across Console processes."""
        self.path.parent.mkdir(parents=True, exist_ok=True)
        lock = self.path.with_name(f'.{self.path.name}.lock')
        with os.fdopen(os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'r+b') as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX)
            merged = self._merge(payload, self.read())
            fd, temporary = tempfile.mkstemp(prefix='.settings-', dir=self.path.parent)
            try:
                with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                    os.fchmod(stream.fileno(), 0o600)
                    stream.write(json.dumps(merged, indent=1) + '\n')
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, self.path)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
            return merged

    def _merge(self, payload, current):
        merged = {}
        for side in SETTINGS_SIDES:
            if side in DOMAIN_MODEL_SIDES:
                block = _merge_domain_model(side, current[side], payload[side]) if side in payload else current[side]
                if domain_model_mode(side, block) != 'server':
                    merged[side] = block
                continue
            # Accept legacy aliases while persisting only canonical endpoint roles.
            incoming = {key: value for alias, canonical in SETTINGS_ALIASES.items()
                        if canonical == side
                        for key, value in (payload.get(alias) or {}).items()}
            incoming.update(payload.get(side) or {})
            new_url = str(incoming.get('base_url') or '').strip()
            if (new_url and new_url != current[side]['base_url'] and current[side]['api_key']
                    and not str(incoming.get('api_key') or '').strip()):
                raise ValueError(f'{side}: changing base_url requires an explicit API key')
            block = dict(current[side])
            for key in SETTINGS_FIELDS:
                value = str(incoming.get(key) or "").strip()
                if value:
                    block[key] = value
            merged[side] = block
        proxy = current.get(CUSTOMIZATION_WEB_PROXY_SETTING)
        if CUSTOMIZATION_WEB_PROXY_SETTING in payload:
            incoming = payload[CUSTOMIZATION_WEB_PROXY_SETTING]
            if not isinstance(incoming, dict) or set(incoming) != {'url'}:
                raise InvalidCustomizationSettings('Supply only the web proxy address')
            try:
                proxy = {'url': self.validate_proxy_url(incoming['url'])}
            except ValueError as exc:
                raise InvalidCustomizationSettings(str(exc)) from None
        if proxy is not None:
            merged[CUSTOMIZATION_WEB_PROXY_SETTING] = proxy
        return merged


def _merge_domain_model(side, current, incoming):
    fields = set(SETTINGS_FIELDS)
    if (not isinstance(incoming, dict) or set(incoming) - fields - {'mode'}
            or not all(isinstance(value, str) for value in incoming.values())):
        raise InvalidCustomizationSettings(f'{side}: base_url, model and api_key must be text')
    mode = incoming.get('mode', 'custom')
    if mode == 'server' or (mode == 'inherit' and side in DOMAIN_MODEL_INHERITANCE):
        if fields & incoming.keys():
            raise InvalidCustomizationSettings(f'{side}: the selected mode does not accept an endpoint profile')
        return {'mode': mode}
    if mode != 'custom':
        raise InvalidCustomizationSettings(f'{side}: invalid model configuration mode')
    previous = current if domain_model_mode(side, current) == 'custom' else {}
    block = {field: incoming.get(field, '').strip() or previous.get(field, '') for field in SETTINGS_FIELDS}
    if (previous.get('api_key') and block['base_url'] != previous.get('base_url')
            and not incoming.get('api_key', '').strip()):
        raise ValueError(f'{side}: changing base_url requires an explicit API key')
    _validate_customization(block, side=side)
    return block


def _parse_base_url(value):
    try:
        if any(c.isspace() or ord(c) < 32 or ord(c) == 127 or c in "\\?#" for c in value):
            return None
        parsed = urlsplit(value)
        if (parsed.scheme not in ("http", "https") or not parsed.hostname or
                parsed.username is not None or parsed.password is not None):
            return None
        parsed.port
        return parsed
    except ValueError:
        return None


def _validate_customization(profile, *, side):
    if not all(profile[key] for key in SETTINGS_FIELDS):
        raise InvalidCustomizationSettings(f'{side}: base_url, model and an API key are required')
    if _parse_base_url(profile['base_url']) is None:
        raise InvalidCustomizationSettings(f'{side}: enter a valid HTTP(S) base URL without embedded credentials')
    if any(ord(c) < 32 or ord(c) == 127 for c in profile['model']):
        raise InvalidCustomizationSettings(f'{side}: enter a valid model name')
    key = profile['api_key']
    if not key.isascii() or any(ord(c) < 32 or ord(c) == 127 for c in key):
        raise InvalidCustomizationSettings(f'{side}: enter a valid API key')


def valid_base_url(value):
    return isinstance(value, str) and _parse_base_url(value) is not None


def solver_service_url(value):
    """An existing OpenAI-compatible service may be entered as just its host and port."""
    value = str(value or '').strip().rstrip('/')
    parsed = _parse_base_url(value)
    return value + '/v1' if parsed and not parsed.path else value


def display_base_url(value: str, *, side=None) -> str:
    """Display only known endpoint paths, which cannot carry path credentials."""
    parsed = _parse_base_url(value)
    allowed = CUSTOMIZATION_DISPLAY_PATHS if side in DOMAIN_MODEL_SIDES else DISPLAY_PATHS
    return value if parsed is not None and parsed.path in allowed else ""


def redacted(data) -> dict:
    """Never serialize credentials or potentially secret endpoint components."""
    result = {}
    for side in SETTINGS_SIDES:
        block = data[side]
        base_url = display_base_url(block['base_url'], side=side)
        result[side] = {"base_url": base_url, "base_url_set": bool(block["base_url"]),
                        "base_url_redacted": bool(block["base_url"] and not base_url),
                        "model": block["model"], "api_key_set": bool(block["api_key"])}
        if side in DOMAIN_MODEL_SIDES:
            result[side]['mode'] = domain_model_mode(side, block)
    result[CUSTOMIZATION_WEB_PROXY_SETTING] = data.get(CUSTOMIZATION_WEB_PROXY_SETTING, {'url': ''})
    return result


def _probe_failure(code: str, status: int | None = None) -> dict:
    # Never forward upstream messages, URLs, model IDs or exception text.
    result = {"ok": False, "code": code, "detail": "Endpoint probe failed; check the URL and server configuration."}
    if status is not None:
        result["status"] = status
    return result


def _has_exception_base(exc, modules: tuple[str, ...], name: str) -> bool:
    return isinstance(exc, BaseException) and any(
        cls.__module__ in modules and cls.__name__ == name for cls in type(exc).__mro__
    )


def probe_endpoint(base_url: str, api_key: str, model: str = "") -> dict:
    """Read the model catalogue without sending a generation request."""
    if _parse_base_url(base_url) is None:
        return _probe_failure("invalid_address")
    if not api_key.isascii() or any(ord(c) < 32 or ord(c) == 127 for c in api_key):
        return _probe_failure("invalid_configuration")
    url = base_url.rstrip("/") + "/models"
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    try:
        request = urllib.request.Request(url, headers={
            "Authorization": f"Bearer {api_key or 'none'}",
            "User-Agent": "codex_cli_rs/0.1 (harnessgrad-console)"})
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=12) as response:
            body = json.loads(response.read().decode("utf-8"))
    except urllib.request.HTTPError as exc:
        status = exc.code
        exc.close()
        code = {
            401: "authentication", 403: "permission_denied", 404: "models_path_not_found",
            408: "timeout", 429: "rate_limited", 504: "timeout",
        }.get(status, "server_error" if 500 <= status < 600 else "http_error")
        return _probe_failure(code, status)
    except (urllib.request.URLError, OSError) as exc:
        reason = exc.reason if isinstance(exc, urllib.request.URLError) else exc
        if isinstance(reason, TimeoutError):
            return _probe_failure("timeout")
        if isinstance(reason, ConnectionRefusedError):
            return _probe_failure("connection_refused")
        if _has_exception_base(reason, ("socket", "_socket"), "gaierror"):
            return _probe_failure("dns_error")
        if _has_exception_base(reason, ("ssl", "_ssl"), "SSLError"):
            return _probe_failure("tls_error")
        return _probe_failure("unreachable")
    except (ValueError, RecursionError):
        return _probe_failure("invalid_response")
    except Exception:
        return _probe_failure("probe_failed")

    rows = body.get("data") if isinstance(body, dict) else None
    if not isinstance(rows, list):
        return _probe_failure("invalid_response")
    names = [row["id"] for row in rows if isinstance(row, dict)
             and isinstance(row.get("id"), str) and row["id"].strip()]
    if rows and not names:
        return _probe_failure("invalid_response")
    if model and model not in names:
        return _probe_failure("model_not_listed")
    return {"ok": True, "models": [], "count": len(names)}
