"""Model discovery and independent, Console-owned solver and editor vLLM services."""
from __future__ import annotations

from http.client import HTTPException
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
from urllib import request

from console.common.settings import solver_service_url, valid_base_url


class ServiceError(ValueError):
    pass


class EditorServiceError(ServiceError):
    pass


class _NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def service_url(url):
    if not isinstance(url, str) or len(url) > 2048 or not valid_base_url(url.strip()):
        raise ServiceError("Enter an HTTP(S) base URL without credentials, query or fragment.")
    return solver_service_url(url)


def model_ids(url, key='', *, timeout=5, loopback=False, api=False):
    normalized = service_url(url)
    url = url.strip().rstrip('/') if api else normalized
    if not isinstance(key, str) or len(key) > 4096 or (key and
            (not key.isascii() or not key.isprintable())):
        raise ServiceError("Invalid API key.")
    headers = {'Authorization': 'Bearer ' + key} if key else {}
    handlers = [_NoRedirect()]
    if loopback:
        handlers.append(request.ProxyHandler({}))
    try:
        req = request.Request(url + '/models', headers=headers)
        with request.build_opener(*handlers).open(req, timeout=timeout) as response:
            raw = response.read(256 * 1024 + 1)
        if len(raw) > 256 * 1024:
            raise ValueError()
        rows = json.loads(raw)['data']
        if not isinstance(rows, list):
            raise ValueError()
    except (HTTPException, KeyError, OSError, ValueError, TypeError, RecursionError):
        raise ServiceError("Could not read /models. Check the address and credentials.") from None
    names = []
    for row in rows:
        name = row.get('id') if isinstance(row, dict) else None
        if (isinstance(name, str) and 0 < len(name) <= 256 and name.isprintable()
                and name.strip() == name and (not key or key not in name) and name not in names):
            names.append(name)
        if len(names) == 256:
            break
    return names


class _ManagedService:
    def __init__(self, state, environ, lock, *, editor=False):
        self.editor_role = editor
        self.parser = ''
        if editor:
            environ = dict(environ)
            for setting in ('MODEL_ROOT', 'VLLM_DEVICE', 'VLLM_GPU_MEMORY_UTILIZATION'):
                override = environ.get('HG_CONSOLE_EDITOR_' + setting)
                if override is not None:
                    environ['HG_CONSOLE_' + setting] = override
            self.parser = environ.get('HG_CONSOLE_EDITOR_VLLM_TOOL_CALL_PARSER', '')
        self.root = Path(environ.get('HG_CONSOLE_MODEL_ROOT') or Path.home() / 'models').expanduser().resolve()
        self.binary = shutil.which('vllm', path=environ.get('PATH'))
        self.device = environ.get('HG_CONSOLE_VLLM_DEVICE', environ.get('CUDA_VISIBLE_DEVICES', '0').split(',')[0])
        try:
            self.memory = float(environ.get('HG_CONSOLE_VLLM_GPU_MEMORY_UTILIZATION', '0.5'))
        except ValueError:
            self.memory = 0
        self.configured = (sys.platform == 'linux' and bool(self.binary)
            and bool(re.fullmatch(r'[A-Za-z0-9_.-]{0,80}', self.parser))
            and bool(re.fullmatch(r'(?:\d+|(?:GPU|MIG)-[A-Za-z0-9/-]+)', self.device))
            and math.isfinite(self.memory) and 0 < self.memory <= 1)
        self.env = {k: environ[k] for k in ('HOME', 'PATH', 'LANG', 'LD_LIBRARY_PATH', 'CUDA_HOME',
                    'TMPDIR', 'VIRTUAL_ENV', 'HF_HOME', 'XDG_CACHE_HOME') if k in environ}
        self.state = state / ('editor-model-services' if editor else 'model-services')
        self.lock = lock
        self.child = None
        self.users = []
        self.info = {'state': 'idle'}
        self.key = ''
        self.closed = False

    def _directory(self, value):
        if not isinstance(value, str) or not value or len(value) > 1024:
            raise ServiceError("Choose a local model directory.")
        path = (self.root / value).resolve()
        if not path.is_relative_to(self.root) or not (path / 'config.json').is_file():
            raise ServiceError("Choose a model under the configured root containing config.json.")
        return path

    def catalogue(self):
        directories = []
        if self.root.is_dir():
            for path in [self.root, *self.root.iterdir()]:
                if (path / 'config.json').is_file() and path.resolve().is_relative_to(self.root):
                    directories.append(str(path.relative_to(self.root)))
        return {'root': str(self.root), 'directories': sorted(directories), 'available': bool(self.configured),
                'installed': bool(self.binary), 'device': self.device,
                'memory': self.memory if math.isfinite(self.memory) else None, 'service': self.status()}

    def _exited(self):
        # Keep the leader unreaped until its process group has been cleaned up. Its PID
        # cannot be reused by another Console or another process in the meantime.
        return os.waitid(os.P_PID, self.child.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is not None

    def _terminate(self):
        proc = self.child
        if proc:
            # Only this manager creates the session. Do not inspect or signal other servers on the host.
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                deadline = time.monotonic() + 4
                while not self._exited() and time.monotonic() < deadline:
                    time.sleep(0.05)
            except ProcessLookupError:
                pass
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
        self.child = None
        self.key = ''

    def status(self):
        with self.lock:
            if self.child and self._exited():
                self.info.update(state='failed', detail='vLLM exited. Check the service log.')
                self._terminate()
            self.users = [proc for proc in self.users if proc.poll() is None]
            return {**self.info, 'active_runs': len(self.users)}

    def start(self, directory):
        with self.lock:
            if self.closed or not self.configured:
                raise ServiceError("vLLM requires Linux, a vllm executable, a GPU device and a valid memory limit.")
            path = self._directory(directory)
            selected = str(path.relative_to(self.root))
            if self.status()['state'] in ('starting', 'ready'):
                if self.info['directory'] == selected:
                    return self.status()
                raise ServiceError("Stop the current local service before choosing another directory.")
            with socket.socket() as listener:
                listener.bind(('127.0.0.1', 0))
                port = listener.getsockname()[1]
            ident = secrets.token_hex(12)
            model = re.sub(r'[^A-Za-z0-9._-]+', '-', path.name).strip('.-')[:120] or 'local-model'
            token = secrets.token_urlsafe(32)
            env = {**self.env, 'CUDA_VISIBLE_DEVICES': self.device, 'HF_HUB_OFFLINE': '1',
                   'TRANSFORMERS_OFFLINE': '1', 'VLLM_NO_USAGE_STATS': '1', 'VLLM_API_KEY': token}
            self.state.mkdir(parents=True, exist_ok=True, mode=0o700)
            log = self.state / (ident + '.log')
            with log.open('xb') as out:
                log.chmod(0o600)
                self.child = subprocess.Popen([self.binary, 'serve', str(path), '--host', '127.0.0.1',
                    '--port', str(port), '--served-model-name', model, '--load-format', 'safetensors',
                    '--gpu-memory-utilization', str(self.memory),
                    *(['--enable-auto-tool-choice', '--tool-call-parser', self.parser] if self.parser else [])],
                    cwd=self.state, env=env,
                    stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
            self.key = token
            self.info = {'id': ident, 'state': 'starting', 'directory': selected, 'model': model,
                         'url': f'http://127.0.0.1:{port}/v1', 'log': str(log)}
            threading.Thread(target=self._wait_ready, args=(ident, self.info['url'], model, token),
                             daemon=True).start()
            return self.status()

    def _wait_ready(self, ident, url, model, token):
        deadline = time.monotonic() + 600
        while True:
            with self.lock:
                if self.info.get('id') != ident or self.status()['state'] != 'starting':
                    return
                if time.monotonic() >= deadline:
                    self._terminate()
                    self.info.update(state='failed', detail='Startup timed out. Check the service log.')
                    return
            try:
                ready = model in model_ids(url, token, timeout=2, loopback=True)
            except ServiceError:
                ready = False
            if ready:
                with self.lock:
                    if self.info.get('id') == ident and self.status()['state'] == 'starting':
                        self.info['state'] = 'ready'
                return
            time.sleep(1)

    def credentials(self, form):
        with self.lock:
            current = self.status()
            prefix = 'meta_' if self.editor_role else 'task_'
            model = 'improver_model' if self.editor_role else 'task_model'
            if (current['state'] != 'ready' or current['id'] != form.get(prefix + 'service_id')
                    or current['url'] != form.get(prefix + 'base_url') or current['model'] != form.get(model)):
                error = EditorServiceError if self.editor_role else ServiceError
                raise error("Start the selected vLLM service and wait until it is ready.")
            return self.key

    def stop(self, ident):
        with self.lock:
            current = self.status()
            if not ident or current.get('id') != ident:
                raise ServiceError("This service is no longer selected.")
            if current['active_runs']:
                raise ServiceError("An experiment is using this service.")
            self._terminate()
            self.info = {'state': 'idle'}
            return self.status()

    def close(self):
        with self.lock:
            self.closed = True
            self._terminate()
            self.info = {'state': 'idle'}


class ModelServices(_ManagedService):
    """Keep the original solver API. Pin both roles atomically across launch."""

    def __init__(self, state, environ):
        super().__init__(state, environ, threading.RLock())
        self.editor = _ManagedService(state, environ, self.lock, editor=True)

    def spawn_run(self, form, *args, **kwargs):
        with self.lock:
            roles = []
            if form.get('meta_source') == 'vllm' and str(form.get('rounds')) != '0' and str(form.get('method')).strip() != 'none':
                roles.append(self.editor)
            if form.get('task_source') == 'vllm' or not roles:
                roles.append(self)
            for service in roles:
                service.credentials(form)
            proc = subprocess.Popen(*args, **kwargs)
            for service in roles:
                service.users.append(proc)
            return proc

    def close(self):
        with self.lock:
            self.editor.close()
            super().close()
