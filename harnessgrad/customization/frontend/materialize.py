"""Materialize a frozen Codex candidate into an isolated CODEX_HOME and launch codex-webui-lite."""
from __future__ import annotations

from collections.abc import Iterable
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import time
import tomllib
from urllib.error import HTTPError
from urllib.request import urlopen

from .profile import default_webui_root

WORKSPACE_SCHEMA = 'harnessgrad.domain-frontend-workspace.v1'

_CANDIDATE_FILES = ('AGENTS.md', 'config.toml', 'instructions.md', 'compact.md')
_CANDIDATE_DIRS = ('skills', 'agents', 'rules', 'hooks', 'plugins', 'prompts',
                   'servers', 'tools', 'output-styles')
_MANAGED_MARKETPLACES = Path('plugins/.harnessgrad-marketplaces')
_PLUGIN_ID_RE = re.compile(r'^[a-z0-9]+(?:-[a-z0-9]+)*@[a-z0-9]+(?:-[a-z0-9]+)*$')
_CREDENTIAL_NAMES = frozenset({'auth.json', 'credentials.json'})

# Keys owned by user/platform auth & provider setup (candidate cannot override these).
_PLATFORM_KEYS = frozenset({
    'model', 'model_provider', 'model_providers', 'openai_base_url',
    'chatgpt_base_url', 'model_catalog_json', 'forced_login_method',
    'forced_chatgpt_workspace_id', 'cli_auth_credentials_store',
    'approval_policy', 'approvals_reviewer', 'sandbox_mode', 'permissions',
    'default_permissions', 'model_context_window', 'model_auto_compact_token_limit',
    'model_reasoning_effort', 'service_tier', 'profile', 'profiles',
    'sqlite_home', 'log_dir', 'experimental_thread_store', 'cloud',
})


def _toml_value(value: object) -> str:
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if type(value) is bool:
        return 'true' if value else 'false'
    if type(value) is int:
        return str(value)
    if type(value) is float and math.isfinite(value):
        return repr(value)
    if isinstance(value, list):
        return '[' + ', '.join(_toml_value(item) for item in value) + ']'
    if isinstance(value, dict):
        return '{' + ', '.join(f'{_toml_key(str(k))} = {_toml_value(v)}' for k, v in value.items()) + '}'
    raise ValueError(f'Unsupported TOML value type: {type(value).__name__}')


def _toml_key(key: str) -> str:
    if re.fullmatch(r'[A-Za-z0-9_-]+', key):
        return key
    return json.dumps(key, ensure_ascii=False)


def _dump_toml(table: dict) -> str:
    return '\n'.join(f'{_toml_key(str(k))} = {_toml_value(v)}' for k, v in table.items()) + '\n'


def _iter_regular_files(path: Path, root: Path):
    if path.is_symlink() or path.resolve() != root / path.relative_to(root):
        raise ValueError(f'Codex candidate resource must not contain symlinks: {path.name}')
    if path.is_file():
        yield path
    elif path.is_dir():
        for child in sorted(path.iterdir()):
            yield from _iter_regular_files(child, root)
    else:
        raise ValueError(f'Codex candidate resource must be a regular file or directory: {path.name}')


def _read_plugin_receipts(candidate: Path) -> list[dict]:
    receipt_path = candidate / 'harnessgrad-plugins.json'
    if receipt_path.is_symlink():
        raise ValueError('harnessgrad-plugins.json must be a regular candidate file')
    if not receipt_path.is_file():
        return []
    rows = json.loads(receipt_path.read_text(encoding='utf-8'))
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError('Invalid harnessgrad-plugins.json')
    return rows


def _installed_mcp_servers(home: Path, receipts: Iterable[dict]) -> dict:
    servers: dict[str, dict] = {}
    for row in receipts:
        for item in row.get('components', ()):
            if not isinstance(item, dict) or item.get('kind') != 'mcp':
                continue
            name = item['name']
            if name in servers:
                raise ValueError(f'Installed plugin MCP server is declared twice: {name}')
            settings = {**item['config'], 'required': True}
            if 'path' in item:
                entry = (home / item['path']).resolve(strict=True)
                if not entry.is_relative_to((home / 'plugins').resolve()) or not entry.is_file():
                    raise ValueError('Bundled MCP entrypoint must live under staged plugins/')
                settings['args'] = [str(entry), *settings.get('args', [])]
            servers[name] = settings
    return servers


def _configure_installed_plugins(config: dict, home: Path, receipts: Iterable[dict]) -> None:
    installed: dict[str, str] = {}
    for row in receipts:
        if 'codex_plugin' not in row or not row['codex_plugin']:
            continue
        plugin_id = row['codex_plugin']
        if not isinstance(plugin_id, str) or _PLUGIN_ID_RE.fullmatch(plugin_id) is None:
            raise ValueError(f'Invalid Codex plugin ID: {plugin_id}')
        if plugin_id in installed:
            raise ValueError(f'Codex plugin declared twice: {plugin_id}')
        installed[plugin_id] = plugin_id.rsplit('@', 1)[1]
    if not installed:
        return

    marketplaces = config.setdefault('marketplaces', {})
    plugins = config.setdefault('plugins', {})
    if not isinstance(marketplaces, dict) or not isinstance(plugins, dict):
        raise ValueError('Codex marketplaces and plugins configuration must be tables')

    local_root = home.resolve() / _MANAGED_MARKETPLACES
    for market in dict.fromkeys(installed.values()):
        location = local_root / market
        if market in marketplaces:
            authored = marketplaces[market]
            if (not isinstance(authored, dict) or authored.get('source_type') != 'local'
                    or not isinstance(authored.get('source'), str)
                    or (home / authored['source']).resolve() != location):
                raise ValueError(f'Installed Codex marketplace conflicts with candidate config: {market}')
        else:
            marketplaces[market] = {'source_type': 'local', 'source': str(location)}

    for plugin_id in installed:
        if plugin_id in plugins:
            raise ValueError(f'Installed Codex plugin already manually declared: {plugin_id}')
        plugins[plugin_id] = {'enabled': True}


def _mirror_marketplace_skills(home: Path, receipts: Iterable[dict]) -> list[str]:
    """Copy marketplace-packaged skills into $CODEX_HOME/skills/ for Codex CLI versions without `plugin add`."""
    mirrored: list[str] = []
    skills_dir = home / 'skills'
    for row in receipts:
        if not row.get('codex_plugin'):
            continue
        for comp in row.get('components', ()):
            if not isinstance(comp, dict) or comp.get('kind') != 'skill':
                continue
            rel = comp.get('path')
            name = comp.get('name')
            if not isinstance(rel, str) or not isinstance(name, str) or not name:
                continue
            src = (home / rel).resolve()
            if not src.is_relative_to(home.resolve()) or not src.is_dir():
                continue
            dst = skills_dir / name
            if dst.exists():
                continue
            skills_dir.mkdir(parents=True, exist_ok=True)
            shutil.copytree(src, dst)
            mirrored.append(name)
    return mirrored


def _activate_local_plugins(home: Path, config: dict, *, codex_bin: str, plugin_receipts: Iterable[dict] = ()) -> tuple[str, list[dict]]:
    declarations = config.get('plugins') or {}
    if not isinstance(declarations, dict):
        return 'not_needed', []
    active = [
        key for key, value in declarations.items()
        if key != '_default' and isinstance(value, dict) and value.get('enabled', True)
    ]
    if not active:
        return 'not_needed', []
    marketplaces = config.get('marketplaces') or {}
    registered_markets: set[str] = set()
    receipts: list[dict] = []
    env = {**os.environ, 'CODEX_HOME': str(home)}
    fallback_used = False

    def _run_codex(args: list[str]) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [codex_bin, *args],
            cwd=str(home),
            env=env,
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=60,
        )

    for key in active:
        if '@' not in key:
            raise ValueError(f'Invalid Codex plugin ID: {key}')
        _, market = key.rsplit('@', 1)
        source = marketplaces.get(market)
        if not isinstance(source, dict) or source.get('source_type') != 'local':
            raise ValueError(f'Codex plugin {key} requires a local marketplace')
        location = (home / str(source['source'])).resolve()
        if not location.is_relative_to(home.resolve()) or not location.is_dir():
            raise ValueError(f'Local marketplace directory missing: {location}')

        ops: list[list[str]] = [['plugin', 'add', key, '--json']]
        if market not in registered_markets:
            ops.insert(0, ['plugin', 'marketplace', 'add', str(location), '--json'])
            registered_markets.add(market)
        for args in ops:
            proc = _run_codex(args)
            if proc.returncode != 0 and '--json' in args and "unexpected argument '--json'" in (proc.stderr or ''):
                proc = _run_codex([a for a in args if a != '--json'])
            if proc.returncode != 0 and args[:2] == ['plugin', 'add'] and "unrecognized subcommand 'add'" in (proc.stderr or ''):
                fallback_used = True
                receipts.append({
                    'operation': args[:2],
                    'plugin': key,
                    'receipt': {'status': 'fallback_to_skills_dir', 'reason': 'codex CLI lacks `plugin add`'},
                })
                continue
            if proc.returncode != 0:
                detail = (proc.stderr or proc.stdout or '').strip()[:500]
                raise RuntimeError(f'Codex plugin activation failed for {key}: {detail}')
            try:
                parsed = json.loads(proc.stdout)
            except ValueError:
                parsed = {'stdout': proc.stdout.strip()}
            receipts.append({'operation': args[:2], 'plugin': key, 'receipt': parsed})

    if fallback_used:
        mirrored = _mirror_marketplace_skills(home, plugin_receipts)
        receipts.append({'operation': ['skills', 'mirror'], 'skills': mirrored})
        return 'activated_with_skills_fallback', receipts
    return 'activated', receipts


def resolve_codex_binary(candidate: Path, *, explicit: str | None = None) -> str | None:
    if explicit:
        return explicit
    install_json = candidate / 'installation.json'
    if install_json.is_file() and not install_json.is_symlink():
        try:
            meta = json.loads(install_json.read_text(encoding='utf-8'))
            binary = meta.get('binary') or meta.get('executable')
            if isinstance(binary, str) and Path(binary).is_file():
                return binary
        except (OSError, ValueError):
            pass
    return shutil.which('codex')


def materialize_codex_home(
    candidate: Path,
    codex_home: Path,
    *,
    auth_from: Path | None = None,
    codex_bin: str | None = None,
    activate_plugins: bool = True,
) -> dict:
    """Materialize a frozen Codex candidate into an isolated, live CODEX_HOME."""
    candidate = Path(candidate).resolve()
    harness_path = candidate / 'harness.json'
    if not harness_path.is_file():
        raise ValueError(f'Candidate harness.json not found: {harness_path}')
    harness_meta = json.loads(harness_path.read_text(encoding='utf-8'))
    adapter = harness_meta.get('external_adapter') or harness_meta.get('name')
    if adapter != 'codex':
        raise ValueError(
            f'codex-webui-lite natively hosts Codex candidates (got adapter={adapter!r}); '
            'non-Codex harnesses require a dedicated runtime adapter.'
        )

    codex_home = Path(codex_home).resolve()
    if codex_home.exists():
        shutil.rmtree(codex_home)
    codex_home.mkdir(parents=True, exist_ok=True, mode=0o700)

    # 1. Stage candidate-owned resources without symlinks or embedded secrets
    staged_hashes: dict[str, str] = {}
    for name in (*_CANDIDATE_FILES, *_CANDIDATE_DIRS):
        source = candidate / name
        if not source.exists() and not source.is_symlink():
            continue
        for item in _iter_regular_files(source, candidate):
            if item.name.startswith(('.credentials', '.env')) or item.name in _CREDENTIAL_NAMES:
                raise ValueError(f'Codex candidate must not contain credentials: {item.name}')
            rel = str(item.relative_to(candidate))
            staged_hashes[rel] = hashlib.sha256(item.read_bytes()).hexdigest()
        dest = codex_home / name
        if source.is_dir():
            shutil.copytree(source, dest)
        else:
            shutil.copy2(source, dest)

    # 2. Load candidate config.toml + installed plugin MCPs & marketplaces
    receipts = _read_plugin_receipts(candidate)
    config_path = codex_home / 'config.toml'
    if config_path.is_file():
        expanded = config_path.read_text(encoding='utf-8').replace('${HARNESS_ROOT}', str(codex_home))
        candidate_cfg = tomllib.loads(expanded)
    else:
        candidate_cfg = {}

    blocked = sorted(_PLATFORM_KEYS & candidate_cfg.keys())
    if blocked:
        raise ValueError('Codex candidate config cannot override platform settings: ' + ', '.join(blocked))

    plugin_mcps = _installed_mcp_servers(codex_home, receipts)
    if plugin_mcps:
        existing_mcps = candidate_cfg.get('mcp_servers', {})
        if not isinstance(existing_mcps, dict) or (existing_mcps.keys() & plugin_mcps.keys()):
            raise ValueError('Plugin MCP server conflicts with candidate config.toml mcp_servers')
        candidate_cfg['mcp_servers'] = {**existing_mcps, **plugin_mcps}

    _configure_installed_plugins(candidate_cfg, codex_home, receipts)

    # 3. Merge safe auth/provider baseline from source CODEX_HOME (never mutating source)
    auth_copied = False
    user_platform_cfg: dict = {}
    if auth_from is not None:
        auth_root = Path(auth_from).expanduser().resolve()
        auth_file = auth_root / 'auth.json'
        if auth_file.is_file() and not auth_file.is_symlink():
            dest_auth = codex_home / 'auth.json'
            shutil.copy2(auth_file, dest_auth)
            os.chmod(dest_auth, 0o600)
            auth_copied = True
        user_toml = auth_root / 'config.toml'
        if user_toml.is_file() and not user_toml.is_symlink():
            parsed_user = tomllib.loads(user_toml.read_text(encoding='utf-8'))
            for key in _PLATFORM_KEYS:
                if key in parsed_user:
                    user_platform_cfg[key] = parsed_user[key]

    merged_cfg = {**candidate_cfg, **user_platform_cfg}
    config_path.write_text(_dump_toml(merged_cfg), encoding='utf-8')

    # 4. Activate candidate-local Codex marketplaces if present
    resolved_bin = resolve_codex_binary(candidate, explicit=codex_bin)
    activation_receipts: list[dict] = []
    activation_status = 'not_needed'
    if merged_cfg.get('plugins'):
        if not activate_plugins:
            activation_status = 'skipped'
        elif not resolved_bin:
            raise FileNotFoundError(
                'Candidate declares Codex marketplace plugins, but no codex CLI binary was found. '
                'Pass --codex-bin or --skip-plugin-activation.'
            )
        else:
            activation_status, activation_receipts = _activate_local_plugins(
                codex_home, merged_cfg, codex_bin=resolved_bin, plugin_receipts=receipts,
            )

    digest_payload = json.dumps(staged_hashes, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return {
        'codex_home': str(codex_home),
        'codex_bin': resolved_bin,
        'staged_sha256': hashlib.sha256(digest_payload).hexdigest(),
        'staged_files': sorted(staged_hashes),
        'mcp_servers': sorted((merged_cfg.get('mcp_servers') or {}).keys()),
        'codex_plugins': sorted((merged_cfg.get('plugins') or {}).keys()),
        'auth_copied': auth_copied,
        'plugin_activation': {'status': activation_status, 'receipts': activation_receipts},
    }


def install_workbench_package(
    package_dir: Path,
    workbench_dir: Path,
    *,
    webui_root: Path | None = None,
    set_default: bool = True,
) -> dict:
    """Install a domain-workbench.v1 package into a target WebUI workbench directory."""
    webui = Path(webui_root).resolve() if webui_root else default_webui_root()
    package_dir = Path(package_dir).resolve()
    workbench_dir = Path(workbench_dir).resolve()
    workbench_dir.mkdir(parents=True, exist_ok=True)

    installer = webui / 'server' / 'workbench' / 'install.ts'
    if not installer.is_file():
        raise FileNotFoundError(f'codex-webui-lite installer not found: {installer}')

    cmd = ['node', '--import', 'tsx', str(installer), str(package_dir)]
    if set_default:
        cmd.append('--set-default')
    env = {**os.environ, 'CODEX_WEB_WORKBENCH_DIR': str(workbench_dir)}
    proc = subprocess.run(
        cmd,
        cwd=str(webui),
        env=env,
        capture_output=True,
        text=True,
        encoding='utf-8',
        errors='replace',
        timeout=60,
    )
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or '').strip()
        raise RuntimeError(f'Workbench install failed (exit {proc.returncode}): {detail}')

    manifest = json.loads((package_dir / 'plugin.json').read_text(encoding='utf-8'))
    return {
        'workbench_dir': str(workbench_dir),
        'workbench_key': f"{manifest['id']}@{manifest['version']}",
        'workbench_id': manifest['id'],
        'workbench_version': manifest['version'],
        'title': manifest['title'],
        'set_default': set_default,
        'output': (proc.stdout or '').strip(),
    }


def prepare_workspace(
    profile: dict,
    workspace_dir: Path,
    *,
    workbench_package: Path | None = None,
    auth_from: Path | None = None,
    codex_bin: str | None = None,
    activate_plugins: bool = True,
    webui_root: Path | None = None,
) -> dict:
    """Prepare a complete, launchable domain workspace combining CODEX_HOME + workbench plugin."""
    webui = Path(webui_root).resolve() if webui_root else default_webui_root()
    workspace_dir = Path(workspace_dir).resolve()
    workspace_dir.mkdir(parents=True, exist_ok=True)

    codex_home = workspace_dir / 'codex-home'
    workbench_dir = codex_home / 'web-ui' / 'workbenches'
    candidate_root = Path(profile['candidate']['path'])

    home_receipt = materialize_codex_home(
        candidate_root,
        codex_home,
        auth_from=auth_from,
        codex_bin=codex_bin,
        activate_plugins=activate_plugins,
    )

    install_receipt = None
    if workbench_package is not None:
        install_receipt = install_workbench_package(
            workbench_package,
            workbench_dir,
            webui_root=webui,
            set_default=True,
        )

    receipt = {
        'schema': WORKSPACE_SCHEMA,
        'workspace_dir': str(workspace_dir),
        'webui_root': str(webui),
        'candidate': {
            'path': profile['candidate']['path'],
            'sha256': profile['candidate']['sha256'],
            'name': profile['candidate'].get('name'),
            'version': profile['candidate'].get('version'),
        },
        'run_dir': (profile.get('run') or {}).get('run_dir'),
        'codex_home': home_receipt['codex_home'],
        'codex_bin': home_receipt['codex_bin'],
        'staged_sha256': home_receipt['staged_sha256'],
        'mcp_servers': home_receipt['mcp_servers'],
        'codex_plugins': home_receipt['codex_plugins'],
        'auth_copied': home_receipt['auth_copied'],
        'plugin_activation': home_receipt['plugin_activation'],
        'workbench_dir': str(workbench_dir),
        'workbench': install_receipt,
    }
    (workspace_dir / 'launch-receipt.json').write_text(
        json.dumps(receipt, ensure_ascii=False, indent=2) + '\n',
        encoding='utf-8',
    )
    return receipt


def pick_free_port(preferred: int = 8765) -> int:
    for candidate in (preferred, 0):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind(('127.0.0.1', candidate))
                return int(sock.getsockname()[1])
            except OSError:
                continue
    raise RuntimeError('Unable to bind a free loopback port')


def _wait_ready(port: int, proc: subprocess.Popen, *, timeout_s: float = 20.0) -> None:
    deadline = time.monotonic() + timeout_s
    url = f'http://127.0.0.1:{port}/api/runtime'
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(f'codex-webui-lite exited prematurely with code {proc.returncode}')
        try:
            with urlopen(url, timeout=1.5) as resp:
                if resp.status < 500:
                    return
        except HTTPError as exc:
            if exc.code < 500:
                return
            time.sleep(0.25)
        except OSError:
            time.sleep(0.25)
    raise TimeoutError(f'codex-webui-lite did not become ready on http://127.0.0.1:{port} within {timeout_s}s')


def launch_webui(
    workspace_dir: Path,
    *,
    port: int | None = None,
    default_cwd: Path | None = None,
    webui_root: Path | None = None,
    log_path: Path | None = None,
    wait_ready: bool = True,
) -> tuple[subprocess.Popen, dict]:
    """Launch codex-webui-lite bound to a prepared domain workspace."""
    workspace_dir = Path(workspace_dir).resolve()
    receipt_path = workspace_dir / 'launch-receipt.json'
    if not receipt_path.is_file():
        raise FileNotFoundError(f'Prepared launch-receipt.json not found: {receipt_path}')
    receipt = json.loads(receipt_path.read_text(encoding='utf-8'))

    webui = Path(webui_root or receipt.get('webui_root') or default_webui_root()).resolve()
    server_entry = webui / 'dist-server' / 'index.js'
    client_entry = webui / 'dist' / 'index.html'
    if not server_entry.is_file() or not client_entry.is_file():
        raise FileNotFoundError(
            f'codex-webui-lite is not built at {webui}. Run `npm --prefix {webui} run build` first.'
        )

    chosen_port = pick_free_port() if port is None else int(port)
    env = {
        **os.environ,
        'CODEX_HOME': receipt['codex_home'],
        'CODEX_WEB_WORKBENCH_DIR': receipt['workbench_dir'],
        'CODEX_WEB_HOST': '127.0.0.1',
        'CODEX_WEB_PORT': str(chosen_port),
        'NODE_USE_ENV_PROXY': os.environ.get('NODE_USE_ENV_PROXY', '1'),
    }
    if receipt.get('codex_bin'):
        env['CODEX_BIN'] = str(receipt['codex_bin'])
    if default_cwd is not None:
        env['CODEX_WEB_DEFAULT_WORKSPACE'] = str(Path(default_cwd).resolve())

    log_file = Path(log_path) if log_path else workspace_dir / 'webui.log'
    log_file.parent.mkdir(parents=True, exist_ok=True)
    stream = log_file.open('ab')
    proc = subprocess.Popen(
        ['node', '--max-old-space-size=256', str(server_entry)],
        cwd=str(webui),
        env=env,
        stdout=stream,
        stderr=subprocess.STDOUT,
    )
    stream.close()

    try:
        if wait_ready:
            _wait_ready(chosen_port, proc)
    except Exception:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
        raise

    wb = receipt.get('workbench') or {}
    wb_key = wb.get('workbench_key')
    url = f'http://127.0.0.1:{chosen_port}/' + (f'?workbench={wb_key}' if wb_key else '')
    return proc, {
        'pid': proc.pid,
        'port': chosen_port,
        'url': url,
        'workbench_key': wb_key,
        'codex_home': receipt['codex_home'],
        'log_path': str(log_file),
    }
