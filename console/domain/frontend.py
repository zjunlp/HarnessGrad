"""Console-owned Step 2 domain frontend generation and codex-webui-lite process manager."""
from __future__ import annotations

import atexit
import json
import os
from pathlib import Path
import threading
import time

from harnessgrad.customization.frontend.materialize import launch_webui, prepare_workspace
from harnessgrad.customization.frontend.profile import default_webui_root, inspect_domain_agent
from harnessgrad.customization.frontend.scaffold import generate_frontend


def _error(status: int, code: str, detail: str) -> tuple[int, dict]:
    return status, {'error': code, 'detail': detail}


def _default_auth_home(env: dict[str, str]) -> Path | None:
    raw = env.get('CODEX_HOME') or os.environ.get('CODEX_HOME')
    home = Path(raw) if raw else Path.home() / '.codex'
    return home if home.is_dir() else None


class DomainFrontendManager:
    """Manage per-run Step 2 workbench generation and loopback WebUI processes."""

    def __init__(self, platform: Path, environment: dict[str, str]):
        self.platform = Path(platform).resolve()
        self.environment = dict(environment)
        self._lock = threading.Lock()
        self._generating: set[str] = set()
        self._processes: dict[str, tuple[object, dict]] = {}
        atexit.register(self.stop_all)

    def _webui_root(self) -> Path:
        raw = self.environment.get('HG_CODEX_WEBUI_ROOT') or os.environ.get('HG_CODEX_WEBUI_ROOT')
        if raw:
            return Path(raw).resolve()
        candidate = self.platform / 'codex-webui-lite'
        return candidate if candidate.is_dir() else default_webui_root()

    @staticmethod
    def _workspace_dir(run: Path) -> Path:
        return run / 'frontend'

    @staticmethod
    def _status_file(run: Path) -> Path:
        return run / 'frontend' / 'status.json'

    @staticmethod
    def _read_status_file(run: Path) -> dict:
        path = DomainFrontendManager._status_file(run)
        if not path.is_file() or path.is_symlink():
            return {}
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    @staticmethod
    def _write_status_file(run: Path, payload: dict) -> None:
        path = DomainFrontendManager._status_file(run)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix('.tmp')
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        tmp.replace(path)

    def _live_info(self, run_id: str) -> dict | None:
        with self._lock:
            entry = self._processes.get(run_id)
            if entry is None:
                return None
            proc, info = entry
            if proc.poll() is not None:
                self._processes.pop(run_id, None)
                return None
            return dict(info)

    def stop_all(self) -> None:
        with self._lock:
            items = list(self._processes.items())
            self._processes.clear()
        for _, (proc, _) in items:
            try:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait(timeout=3)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def _require_frozen(self, run: Path) -> tuple[dict | None, tuple[int, dict] | None]:
        state_path = run / 'state.json'
        if not state_path.is_file():
            return None, _error(409, 'domain-run-not-frozen', 'Domain run has no state yet.')
        try:
            state = json.loads(state_path.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return None, _error(409, 'domain-run-invalid', 'Domain run state could not be read.')
        if not isinstance(state, dict) or state.get('stage') != 'frozen':
            return None, _error(409, 'domain-run-not-frozen', 'Freeze the domain agent before customizing its frontend.')
        return state, None

    def status(self, run_id: str, run: Path) -> tuple[int, dict]:
        _, err = self._require_frozen(run)
        if err is not None:
            return err
        try:
            profile = inspect_domain_agent(run_dir=run)
        except Exception as exc:
            return _error(409, 'domain-frontend-inspect-failed', str(exc))

        webui = self._webui_root()
        webui_built = (webui / 'dist-server' / 'index.js').is_file() and (webui / 'dist' / 'index.html').is_file()
        generator_ready = (webui / 'skills' / 'codex-workbench-sidebar' / 'scripts' / 'sidebar.ts').is_file()
        saved = self._read_status_file(run)
        with self._lock:
            generating = run_id in self._generating

        receipt_path = self._workspace_dir(run) / 'launch-receipt.json'
        receipt = None
        if receipt_path.is_file() and not receipt_path.is_symlink():
            try:
                receipt = json.loads(receipt_path.read_text(encoding='utf-8'))
            except (OSError, ValueError):
                receipt = None

        gen_status = 'generating' if generating else saved.get('status') or ('ready' if receipt else 'idle')
        live = self._live_info(run_id)
        rec = profile['recommendation']
        return 200, {
            'run_id': run_id,
            'codex_compatible': profile['candidate']['codex_compatible'],
            'webui_built': webui_built,
            'generator_ready': generator_ready,
            'profile': {
                'workbench_id': rec['workbench_id'],
                'title': rec['title'],
                'pattern': rec['pattern'],
                'skills': [{'name': s['name'], 'description': s.get('description', '')} for s in profile['skills']],
                'mcp_servers': [{'name': m['name'], 'transport': m.get('transport', 'stdio')} for m in profile['mcp_servers']],
            },
            'generation': {
                'status': gen_status,
                'mode': saved.get('mode'),
                'workbench_key': (receipt or {}).get('workbench', {}).get('workbench_key') or saved.get('workbench_key'),
                'error': saved.get('error') if gen_status == 'failed' else None,
                'updated_at': saved.get('updated_at'),
            },
            'prepared': receipt is not None,
            'live': {'running': True, **live} if live else {'running': False},
        }

    def generate(self, run_id: str, run: Path, body: dict) -> tuple[int, dict]:
        _, err = self._require_frozen(run)
        if err is not None:
            return err

        mode = str(body.get('mode') or 'scaffold')
        if mode not in ('scaffold', 'codex'):
            return _error(400, 'bad-frontend-mode', 'mode must be "scaffold" or "codex".')
        title = body.get('title')
        if title is not None and (not isinstance(title, str) or not title.strip() or len(title) > 80):
            return _error(400, 'bad-frontend-title', 'title must be a short string.')
        version = str(body.get('version') or '0.1.0')
        skip_activation = bool(body.get('skip_plugin_activation', False))
        copy_auth = body.get('copy_auth', True) is not False

        with self._lock:
            if run_id in self._generating:
                return _error(409, 'domain-frontend-busy', 'Frontend generation is already running for this run.')
            self._generating.add(run_id)

        self._write_status_file(run, {
            'status': 'generating',
            'mode': mode,
            'updated_at': time.time(),
        })

        def _worker():
            try:
                webui = self._webui_root()
                profile = inspect_domain_agent(run_dir=run, title=title)
                if not profile['candidate']['codex_compatible']:
                    raise ValueError('Only Codex base harnesses can be natively hosted in codex-webui-lite.')
                workspace = self._workspace_dir(run)
                workspace.mkdir(parents=True, exist_ok=True)
                (workspace / 'agent-profile.json').write_text(
                    json.dumps(profile, ensure_ascii=False, indent=2) + '\n',
                    encoding='utf-8',
                )
                wb_out = workspace / 'workbench' / profile['recommendation']['workbench_id']
                gen = generate_frontend(
                    profile,
                    wb_out,
                    mode=mode,
                    version=version,
                    webui_root=webui,
                    overwrite=True,
                )
                prep = prepare_workspace(
                    profile,
                    workspace,
                    workbench_package=wb_out,
                    auth_from=_default_auth_home(self.environment) if copy_auth else None,
                    activate_plugins=not skip_activation,
                    webui_root=webui,
                )
                self._write_status_file(run, {
                    'status': 'ready',
                    'mode': mode,
                    'workbench_key': gen['key'],
                    'codex_home': prep['codex_home'],
                    'updated_at': time.time(),
                })
            except Exception as exc:
                self._write_status_file(run, {
                    'status': 'failed',
                    'mode': mode,
                    'error': str(exc)[:1000],
                    'updated_at': time.time(),
                })
            finally:
                with self._lock:
                    self._generating.discard(run_id)

        threading.Thread(target=_worker, name=f'domain-frontend-{run_id[:8]}', daemon=True).start()
        return 202, {'status': 'generating', 'mode': mode, 'run_id': run_id}

    def launch(self, run_id: str, run: Path, body: dict) -> tuple[int, dict]:
        _, err = self._require_frozen(run)
        if err is not None:
            return err

        existing = self._live_info(run_id)
        if existing is not None:
            return 200, {'running': True, **existing}

        workspace = self._workspace_dir(run)
        if not (workspace / 'launch-receipt.json').is_file():
            return _error(409, 'domain-frontend-not-ready', 'Generate the domain frontend workbench first.')

        port = body.get('port')
        if port is not None and (type(port) is not int or not (1024 <= port <= 65535)):
            return _error(400, 'bad-frontend-port', 'port must be an integer between 1024 and 65535.')

        try:
            proc, info = launch_webui(
                workspace,
                port=port,
                webui_root=self._webui_root(),
            )
        except Exception as exc:
            return _error(503, 'domain-frontend-launch-failed', str(exc))

        with self._lock:
            self._processes[run_id] = (proc, info)
        return 200, {'running': True, **info}

    def stop(self, run_id: str) -> tuple[int, dict]:
        with self._lock:
            entry = self._processes.pop(run_id, None)
        if entry is None:
            return 200, {'running': False}
        proc, _ = entry
        try:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=5)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
        return 200, {'running': False}
