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

SETTINGS_SIDES = ('task', 'meta', 'assistant')
SETTINGS_ALIASES = {'chat': 'meta'}
SETTINGS_FIELDS = ('base_url', 'api_key', 'model')
DISPLAY_PATHS = frozenset(("", "/", "/v1", "/v1/"))


class UnknownSettingsSide(ValueError):
    code = 'unknown-side'


class SettingsStore:
    def __init__(self, path, legacy_path, environment):
        self.path = path
        self.legacy_path = legacy_path
        self.environment = environment

    def read(self) -> dict:
        """Load endpoint roles using saved, legacy-meta and task-environment precedence.

        Callers producing UI data must use redacted rather than serialize credentials.
        """
        return self._with_task_defaults(self._read_saved())

    def _read_saved(self) -> dict:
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
        return out

    def _task_defaults(self, saved):
        base_url = self.environment.get('HG_CONSOLE_TASK_BASE_URL', '').strip()
        block = {**saved, 'base_url': saved['base_url'] or base_url}
        if not block['api_key'] and (not base_url or block['base_url'] == base_url):
            block['api_key'] = self.environment.get('HG_CONSOLE_TASK_API_KEY', '').strip()
        return block

    def _with_task_defaults(self, settings):
        return {**settings, 'task': self._task_defaults(settings['task'])}

    def write(self, payload: dict) -> dict:
        """Keep blank fields and serialize partial updates across Console processes."""
        if any(side not in SETTINGS_SIDES and side not in SETTINGS_ALIASES for side in payload):
            raise UnknownSettingsSide('Unknown endpoint role')
        self.path.parent.mkdir(parents=True, exist_ok=True)
        lock = self.path.with_name(f'.{self.path.name}.lock')
        with os.fdopen(os.open(lock, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'r+b') as held:
            fcntl.flock(held.fileno(), fcntl.LOCK_EX)
            merged = self._merge(payload, self._read_saved())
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
            return self._with_task_defaults(merged)

    def _merge(self, payload, current):
        merged = {}
        for side in SETTINGS_SIDES:
            # Accept legacy aliases while persisting only canonical endpoint roles.
            incoming = {key: value for alias, canonical in SETTINGS_ALIASES.items()
                        if canonical == side
                        for key, value in (payload.get(alias) or {}).items()}
            incoming.update(payload.get(side) or {})
            new_url = str(incoming.get('base_url') or '').strip()
            effective = self._task_defaults(current[side]) if side == 'task' else current[side]
            if (new_url and new_url != effective['base_url'] and effective['api_key']
                    and not str(incoming.get('api_key') or '').strip()):
                raise ValueError(f'{side}: changing base_url requires an explicit API key')
            block = dict(current[side])
            for key in SETTINGS_FIELDS:
                value = str(incoming.get(key) or "").strip()
                if value:
                    block[key] = value
            merged[side] = block
        return merged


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


def valid_base_url(value):
    return isinstance(value, str) and _parse_base_url(value) is not None


def solver_service_url(value):
    """An existing OpenAI-compatible service may be entered as just its host and port."""
    value = str(value or '').strip().rstrip('/')
    parsed = _parse_base_url(value)
    return value + '/v1' if parsed and not parsed.path else value


def display_base_url(value: str) -> str:
    """Display only known endpoint paths, which cannot carry path credentials."""
    parsed = _parse_base_url(value)
    return value if parsed is not None and parsed.path in DISPLAY_PATHS else ""


def redacted(data) -> dict:
    """Never serialize credentials or potentially secret endpoint components."""
    result = {}
    for side in SETTINGS_SIDES:
        block = data[side]
        base_url = display_base_url(block['base_url'])
        result[side] = {"base_url": base_url, "base_url_set": bool(block["base_url"]),
                        "base_url_redacted": bool(block["base_url"] and not base_url),
                        "model": block["model"], "api_key_set": bool(block["api_key"])}
    return result


def probe_endpoint(base_url: str, api_key: str) -> dict:
    """`GET {base_url}/models` -- the cheapest question that distinguishes "wrong URL" from "no key"."""
    if not base_url:
        return {"ok": False, "detail": "base_url 为空"}
    url = base_url.rstrip("/") + "/models"
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            return None

    try:
        request = urllib.request.Request(url, headers={
            "Authorization": f"Bearer {api_key or 'none'}",
            "User-Agent": "codex_cli_rs/0.1 (harnessgrad-console)"})
        with urllib.request.build_opener(NoRedirect()).open(request, timeout=12) as response:
            body = json.loads(response.read().decode("utf-8", "replace"))
    except Exception:  # Transport exceptions may contain URLs, headers, or credentials.
        return {"ok": False, "detail": "Endpoint probe failed; check the URL and server configuration."}
    names = [row.get("id") for row in (body.get("data") or []) if isinstance(row, dict)]
    # Provider-controlled IDs can echo credentials; the UI only needs the count.
    return {"ok": True, "models": [], "count": len(names)}
