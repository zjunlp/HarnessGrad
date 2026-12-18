"""Materialize candidate-owned native Codex resources into a task-local home.

This is resource preparation, not an alternative agent loop. Codex loads the
result using its normal global AGENTS, config, skills, hooks and plugin loaders.
"""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import subprocess
import tomllib

FILES = ('AGENTS.md', 'config.toml', 'instructions.md', 'compact.md')
DIRECTORIES = ('skills', 'agents', 'rules', 'hooks', 'plugins', 'prompts',
               'servers', 'tools', 'output-styles')
PLUGIN_ID = re.compile(r'[a-z0-9]+(?:-[a-z0-9]+)*@[a-z0-9]+(?:-[a-z0-9]+)*')
PLATFORM_KEYS = frozenset({
    'model', 'model_provider', 'model_providers', 'openai_base_url',
    'chatgpt_base_url', 'model_catalog_json', 'forced_login_method',
    'forced_chatgpt_workspace_id', 'cli_auth_credentials_store',
    'approval_policy', 'approvals_reviewer', 'sandbox_mode', 'permissions',
    'default_permissions', 'model_context_window', 'model_auto_compact_token_limit',
    'model_reasoning_effort', 'service_tier', 'profile', 'profiles',
    'sqlite_home', 'log_dir', 'experimental_thread_store', 'cloud',
})


def _regular_files(path: Path, root: Path):
    if path.is_symlink() or path.resolve() != root / path.relative_to(root):
        raise ValueError(f'Codex resource must be owned without links: {path.name}')
    if path.is_file():
        yield path
    elif path.is_dir():
        for child in sorted(path.iterdir()):
            yield from _regular_files(child, root)
    else:
        raise ValueError(f'Codex resource must be a regular file or directory: {path.name}')


def _toml(value):
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if type(value) is bool:
        return 'true' if value else 'false'
    if type(value) is int:
        return str(value)
    if type(value) is float and math.isfinite(value):
        return repr(value)
    if isinstance(value, list):
        return '[' + ', '.join(_toml(v) for v in value) + ']'
    if isinstance(value, dict):
        return '{' + ', '.join(_toml(str(k)) + ' = ' + _toml(v) for k, v in value.items()) + '}'
    raise ValueError('Codex configuration uses an unsupported value type')


def configuration(home: Path, fixed: dict) -> dict:
    path = home / 'config.toml'
    if path.exists():
        # Explicit runtime-local expansion, not shell evaluation. Native path
        # resolution still applies to all ordinary relative config paths.
        text = path.read_text(encoding='utf-8').replace('${HARNESS_ROOT}', str(home))
        candidate = tomllib.loads(text)
    else:
        candidate = {}
    blocked = sorted(PLATFORM_KEYS & candidate.keys())
    if blocked:
        raise ValueError('Codex candidate config cannot replace platform settings: ' + ', '.join(blocked))
    agents = candidate.get('agents') or {}
    if not isinstance(agents, dict):
        raise ValueError('Codex agents configuration must be a table')
    for name, role in agents.items():
        if name == 'default_subagent_model':
            raise ValueError('Codex candidate cannot select another subagent model')
        if isinstance(role, dict) and 'config_file' in role:
            if not isinstance(role['config_file'], str) or not role['config_file']:
                raise ValueError('Codex agent config_file must be a nonempty resource path')
            role_path = Path(role['config_file'])
            role_path = role_path if role_path.is_absolute() else home / role_path
            if not role_path.resolve().is_relative_to(home.resolve()) or not role_path.is_file():
                raise ValueError('Codex agent config_file must refer to a candidate-owned resource')
            parsed = tomllib.loads(role_path.read_text())
            if PLATFORM_KEYS & parsed.keys():
                raise ValueError('Codex agent config cannot replace platform settings')
    result = {**candidate, **fixed}
    path.write_text('\n'.join(_toml(k) + ' = ' + _toml(v) for k, v in result.items()) + '\n')
    return result


def stage(candidate: Path, home: Path) -> dict:
    candidate = candidate.resolve()
    hashes = {}
    for name in (*FILES, *DIRECTORIES):
        source = candidate / name
        if not source.exists() and not source.is_symlink():
            continue
        for path in _regular_files(source, candidate):
            rel = path.relative_to(candidate)
            if path.name.startswith(('.credentials', '.env')) or path.name in ('auth.json', 'credentials.json'):
                raise ValueError('Codex candidate resources must not contain credentials')
            hashes[str(rel)] = hashlib.sha256(path.read_bytes()).hexdigest()
        if source.is_dir():
            shutil.copytree(source, home / name)
        else:
            shutil.copy2(source, home / name)
    payload = json.dumps(hashes, sort_keys=True, separators=(',', ':')).encode()
    return {'schema': 'harnessgrad.codex-resources.v1', 'files': hashes,
            'sha256': hashlib.sha256(payload).hexdigest(),
            'loader': 'native Codex global home and config',
            'note': 'presence is resource identity; native load and behavior receipts establish effect'}


def _local_marketplace(home: Path, source: dict):
    if not isinstance(source, dict):
        raise ValueError('Codex marketplace configuration must be a table')
    if source.get('source_type') != 'local' or not isinstance(source.get('source'), str):
        raise ValueError('Codex plugins require a prepared candidate-local marketplace')
    location = (home / source['source']).resolve()
    if not location.is_relative_to(home.resolve()) or not location.is_dir():
        raise ValueError('Codex plugin marketplace must belong to candidate resources')
    manifests = [location / '.agents/plugins/marketplace.json',
                 location / '.agents/plugins/api_marketplace.json']
    manifest = next((p for p in manifests if p.is_file()), None)
    if manifest is None:
        raise ValueError('Codex local marketplace has no native manifest')
    entries = {}
    for entry in json.loads(manifest.read_text()).get('plugins', []):
        entries.setdefault(entry.get('name'), []).append(entry)
    return location, entries


class PluginPreparationError(ValueError):
    def __init__(self, code: str, plugin: str):
        super().__init__(code)
        self.code = code
        self.plugin = plugin if PLUGIN_ID.fullmatch(plugin) else None


def activate_plugins(home: Path, config: dict, argv: list[str], env: dict) -> list[dict]:
    """Install declared candidate-local plugins with Codex's own plugin manager.

    Merely writing an enabled plugin row does not populate Codex's native store.
    These installs are local copies and never fetch remote package dependencies.
    """
    declarations = config.get('plugins') or {}
    if not isinstance(declarations, dict):
        raise ValueError('Codex plugins configuration must be a table')
    active = [key for key, value in declarations.items()
              if key != '_default' and isinstance(value, dict) and value.get('enabled', True)]
    if not active:
        return []
    marketplaces = config.get('marketplaces') or {}
    if not isinstance(marketplaces, dict):
        raise ValueError('Codex marketplaces configuration must be a table')
    receipts = []
    registered_markets = {}
    for key in active:
        if '@' not in key:
            raise ValueError('Codex plugin ID must be name@marketplace')
        plugin_name, market = key.rsplit('@', 1)
        new_market = market not in registered_markets
        if new_market:
            registered_markets[market] = _local_marketplace(home, marketplaces.get(market) or {})
        location, catalog = registered_markets[market]
        entries = catalog.get(plugin_name, [])
        if len(entries) != 1 or entries[0].get('source', {}).get('source') != 'local':
            raise ValueError('Codex candidate plugin source must be local and declared once')
        plugin_path = location / entries[0]['source'].get('path', '')
        if not plugin_path.resolve().is_relative_to(location) or not plugin_path.is_dir():
            raise ValueError('Codex plugin source must stay within the candidate marketplace')
        operations = [['plugin', 'add', key, '--json']]
        if new_market:
            operations.insert(0, ['plugin', 'marketplace', 'add', str(location), '--json'])
        for args in operations:
            try:
                result = subprocess.run([*argv, *args], env=env, cwd=home, capture_output=True,
                                        text=True, encoding='utf-8', errors='replace', timeout=60)
            except subprocess.TimeoutExpired as exc:
                raise PluginPreparationError('plugin_preparation_timeout', key) from exc
            except OSError as exc:
                raise PluginPreparationError('plugin_preparation_failed', key) from exc
            if result.returncode:
                # Avoid recording configuration/provider data in an exception.
                raise PluginPreparationError('plugin_preparation_failed', key)
            try:
                receipt = json.loads(result.stdout)
            except ValueError as exc:
                raise PluginPreparationError('plugin_preparation_invalid_receipt', key) from exc
            receipts.append({'operation': args[:2], 'plugin': key, 'receipt': receipt})
    return receipts
