"""Offline lifecycle and destination binding for Console-managed solver services."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor

import pytest

from console.experiments import launch
from console.experiments.model_services import ModelServices, ServiceError, model_ids, service_url


# Implements only the two wire calls used in these tests; no weights or GPU.
FIXTURE_CLI = r"""
import json, os, sys
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
args = sys.argv[1:]
directory = Path(args[1])
model = args[args.index('--served-model-name') + 1]
if directory.name == 'broken':
    sys.exit(42)
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass
    def reply(self, value):
        raw = json.dumps(value).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def allowed(self):
        key = os.environ.get('VLLM_API_KEY')
        if key and self.headers.get('Authorization') != 'Bearer ' + key:
            self.send_error(401)
            return False
        return True
    def do_GET(self):
        if self.allowed() and self.path == '/v1/models':
            self.reply({'data': [{'id': model}]})
    def do_POST(self):
        if not self.allowed():
            return
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if self.path != '/v1/chat/completions' or data['model'] != model:
            self.send_error(400)
            return
        with (directory / 'calls').open('a') as calls:
            calls.write('chat\n')
        self.reply({'model': model, 'choices': [{'message': {'role':'assistant','content':'alpha'}, 'finish_reason':'stop'}],
                    'usage': {'prompt_tokens':1,'completion_tokens':1,'total_tokens':2}})
with ThreadingHTTPServer(('127.0.0.1',int(args[args.index('--port') + 1])), Handler) as server:
    server.serve_forever()
"""


def ready(manager, expected):
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        status = manager.status()
        if status['state'] == expected:
            return status
        time.sleep(.05)
    raise AssertionError(status)


def test_url_source_never_inherits_api_credentials():
    saved = lambda: {'task': {'api_key': 'saved-token', 'base_url': 'https://example.test/v1'}}
    form = {'task_backend': 'openai', 'task_model': 'solver', 'task_base_url': 'https://example.test/v1'}
    assert launch.build_environment(form, load_settings=saved)['HG_AGENT_API_KEY'] == 'saved-token'
    explicit = launch.build_environment({**form, 'task_source': 'url'}, load_settings=saved)
    assert explicit['HG_AGENT_API_KEY'] == 'local-no-auth'
    assert launch.build_environment({**form, 'task_source': 'url', 'task_base_url': ''},
                                    load_settings=saved)['HG_AGENT_BASE_URL'] == ''
    assert service_url('http://localhost:8000/') == 'http://localhost:8000/v1'
    assert service_url('http://localhost:8000/custom/') == 'http://localhost:8000/custom'
    with pytest.raises(ServiceError):
        model_ids('http://user:secret@host/v1')


@pytest.mark.skipif(sys.platform != 'linux', reason='managed vLLM uses Linux process groups')
def test_managed_service_pins_process_and_protects_active_run(tmp_path):
    models = tmp_path / 'models'
    for name in ('first', 'second', 'broken'):
        directory = models / name
        directory.mkdir(parents=True)
        (directory / 'config.json').write_text('{}')
    binary = tmp_path / 'vllm'
    binary.write_text('#!' + sys.executable + '\n' + FIXTURE_CLI)
    binary.chmod(0o700)
    env = {**os.environ, 'PATH': str(tmp_path), 'HG_CONSOLE_MODEL_ROOT': str(models),
           'HG_CONSOLE_VLLM_DEVICE': '0'}
    services = ModelServices(tmp_path, env)
    other = ModelServices(tmp_path / 'other', env)
    try:
        assert services.catalogue()['directories'] == ['broken', 'first', 'second']
        with pytest.raises(ServiceError):
            services.start('..')
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(services.start, ['first', 'first']))
        assert results[0]['id'] == results[1]['id']
        current = ready(services, 'ready')
        form = {'task_service_id': current['id'], 'task_base_url': current['url'], 'task_model': 'first'}
        assert services.credentials(form) not in json.dumps(current)
        with pytest.raises(ServiceError):
            services.credentials({**form, 'task_base_url': 'http://elsewhere.test/v1'})
        with pytest.raises(ServiceError):
            services.start('second')
        with pytest.raises(ServiceError):
            other.stop(current['id'])
        services.editor.start("second")
        editor = ready(services.editor, "ready")
        both = dict(form, task_source="vllm", meta_source="vllm", meta_service_id=editor["id"],
                    meta_base_url=editor["url"], improver_model="second", method="sica_ci", rounds=1)
        assert editor["url"] != current["url"]
        assert services.editor.credentials(both) != services.credentials(both)
        with pytest.raises(ServiceError):
            services.editor.credentials(dict(both, meta_service_id=current["id"]))
        with services.spawn_run(both, [sys.executable, '-c', 'import sys; sys.stdin.read()'],
                                stdin=subprocess.PIPE) as proc:
            with pytest.raises(ServiceError):
                services.stop(current['id'])
            with pytest.raises(ServiceError):
                services.editor.stop(editor["id"])
            proc.communicate(timeout=5)
        assert services.editor.stop(editor["id"])["state"] == "idle"
        assert services.status()["state"] == "ready"
        assert services.stop(current['id'])['state'] == 'idle'
        services.start('broken')
        failed = ready(services, 'failed')
        assert Path(failed['log']).exists()
        services.start('second')
        assert ready(services, 'ready')['id'] != current['id']
        with pytest.raises(ServiceError):
            services.credentials(form)
    finally:
        services.close()
        other.close()
