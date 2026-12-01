"""Optional native OpenCode control against a scripted local model endpoint."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading

import pytest

ROOT = Path(__file__).resolve().parents[2]


def _reply(handler, request, delta, reason):
    header = {'id': 'test', 'object': 'chat.completion.chunk', 'created': 0,
              'model': request.get('model', 'mock')}
    chunks = [dict(header, choices=[{'index': 0, 'delta': part, 'finish_reason': finish}])
              for part, finish in (({'role': 'assistant'}, None), (delta, None), ({}, reason))]
    chunks.append(dict(header, choices=[],
                       usage={'prompt_tokens': 10, 'completion_tokens': 2, 'total_tokens': 12}))
    payload = (''.join('data: ' + json.dumps(chunk) + '\n\n' for chunk in chunks) + 'data: [DONE]\n\n').encode()
    handler.send_response(200)
    handler.send_header('Content-Type', 'text/event-stream')
    handler.send_header('Content-Length', str(len(payload)))
    handler.end_headers()
    handler.wfile.write(payload)


def test_native_subagent_and_usage(tmp_path):
    source = os.environ.get('HG_OPENCODE_TEST_HARNESS')
    if not source:
        pytest.skip('set HG_OPENCODE_TEST_HARNESS to a prepared OpenCode copy')
    harness = tmp_path / 'harness'
    shutil.copytree(source, harness)
    for name in ('agent.py', 'opencode_runtime.py', 'surface_runtime.py'):
        shutil.copy2(ROOT / 'base_harness/opencode' / name, harness / name)

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
            self.server.requests.append(request)
            messages = request.get('messages') or []
            last = messages[-1] if messages else {}
            tools = [(t.get('function') or {}).get('name') for t in request.get('tools', [])]
            if not tools:
                text = 'SYNTHETIC_TITLE'
            elif 'SYNTHETIC_CHILD' in str(last.get('content', '')):
                text = 'CHILD_COMPLETE'
            elif any('CHILD_COMPLETE' in str(message.get('content', '')).replace(
                         'SYNTHETIC_CHILD: return CHILD_COMPLETE.', '')
                     for message in messages if message.get('role') in ('user', 'tool', 'system')):
                text = 'PARENT_COMPLETE'
            elif any(call.get('id') == 'call_child' for message in messages
                     for call in message.get('tool_calls') or []):
                text = 'WAITING_FOR_CHILD'
            else:
                text = None

            if text is None:
                tool = 'subagent' if 'subagent' in tools else 'task'
                arguments = json.dumps({('agent' if tool == 'subagent' else 'subagent_type'): 'general',
                                        'description': 'Synthetic delegation',
                                        'prompt': 'SYNTHETIC_CHILD: return CHILD_COMPLETE.'})
                _reply(self, request, {'tool_calls': [{'index': 0, 'id': 'call_child', 'type': 'function',
                    'function': {'name': tool, 'arguments': arguments}}]}, 'tool_calls')
            else:
                _reply(self, request, {'content': text}, 'stop')

    server = ThreadingHTTPServer(('127.0.0.1', 0), Model)
    server.requests = []
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    work = tmp_path / 'work'; work.mkdir()
    task = tmp_path / 'task.json'
    task.write_text(json.dumps({'task_id': 'fixture', 'goal': 'Delegate a synthetic subtask.'}))
    env = {'PATH': os.environ.get('PATH', os.defpath), 'HOME': str(tmp_path),
           'HG_AGENT_BACKEND': 'openai', 'HG_AGENT_MODEL': 'synthetic-model',
           'HG_AGENT_BASE_URL': f'http://127.0.0.1:{server.server_port}/v1',
           'HG_AGENT_API_KEY': 'synthetic-key', 'HG_AGENT_OPENCODE_TIMEOUT_S': '60'}
    try:
        result = subprocess.run([sys.executable, str(harness / 'agent.py'), '--task', str(task),
                                 '--workdir', str(work)], cwd=work, env=env, text=True,
                                capture_output=True, timeout=80)
    finally:
        server.shutdown(); server.server_close(); thread.join(timeout=5)
    assert result.returncode == 0, result.stderr[-1200:]
    records = [json.loads(line) for line in (work / 'trace.jsonl').read_text().splitlines()]
    assert any(row.get('tool') in ('subagent', 'task') and row.get('tool_status') == 'completed' for row in records)
    assert any('opencode_subagent_session' in row for row in records)
    usage = next(row['usage'] for row in records if 'usage' in row)
    version = json.loads((harness / 'harness.json').read_text())['_opencode_runtime']['version']
    identity = next(row['harness_identity'] for row in records if 'harness_identity' in row)
    resources = next(row['opencode_resources'] for row in records if 'opencode_resources' in row)
    assert identity['runtime']['version'] == version
    assert resources['profile'] == version.split('.', 1)[0]
    if version.startswith('1.'):
        assert usage['scope'] == 'subagent_usage_incomplete' and usage['input_tokens'] is None
    else:
        assert usage['scope'] == 'session_tree_including_auxiliary'
        assert usage['input_tokens'] == len(server.requests) * 10
    assert usage['subagent_sessions'] == 1
    assert (work / 'answer.txt').read_text() == 'PARENT_COMPLETE'


def test_editable_startup_isolated_from_task_bun_config(tmp_path, monkeypatch):
    source = os.environ.get('HG_OPENCODE_EDITABLE_TEST_HARNESS')
    if not source:
        pytest.skip('set HG_OPENCODE_EDITABLE_TEST_HARNESS to a prepared OpenCode editable seed')
    from eval.ckpt.git_state import stage_workspace
    from eval.run.runner import run_one

    workspace = tmp_path / 'workspace'
    stage_workspace(Path(source), workspace)
    for name in ('agent.py', 'opencode_runtime.py', 'surface_runtime.py'):
        shutil.copy2(ROOT / 'base_harness/opencode' / name, workspace / name)

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            tools = [(tool.get('function') or {}).get('name') for tool in request.get('tools', [])]
            shell = next((name for name in ('shell', 'bash') if name in tools), None)
            prior = any(row.get('role') == 'tool' or row.get('tool_calls') for row in request['messages'])
            if shell and not prior:
                arguments = json.dumps({
                    'command': '''"$HG_HARNESS_BUN" -e 'console.log(Bun.env.BUN_OPTIONS ?? "NESTED_BUN_OK")' ''',
                    'workdir': 'nested',
                    'description': 'Run Bun in a task subdirectory',
                })
                _reply(self, request, {'tool_calls': [{'index': 0, 'id': 'call_fixture', 'type': 'function',
                    'function': {'name': shell, 'arguments': arguments}}]}, 'tool_calls')
            else:
                _reply(self, request, {'content': 'alpha'}, 'stop')

    files = [
        {'path': 'bunfig.toml', 'content': 'preload = ["./root.ts"]\n'},
        {'path': 'root.ts', 'content': 'console.log("ROOT_TASK_PRELOAD");\n'},
        {'path': 'nested/bunfig.toml', 'content': 'preload = ["./nested.ts"]\n'},
        {'path': 'nested/nested.ts', 'content': 'console.log("NESTED_TASK_PRELOAD");\n'},
    ]
    with ThreadingHTTPServer(('127.0.0.1', 0), Model) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        for key, value in {
            'HARNESSGRAD_WORK_ROOT': str(tmp_path), 'HG_AGENT_BACKEND': 'openai',
            'HG_AGENT_MODEL': 'synthetic-model', 'HG_AGENT_API_KEY': 'synthetic-key',
            'HG_AGENT_BASE_URL': f'http://127.0.0.1:{server.server_port}/v1',
            'HG_AGENT_OPENCODE_WIRE': 'chat', 'HG_AGENT_OPENCODE_TIMEOUT_S': '90',
        }.items():
            monkeypatch.setenv(key, value)
        try:
            result = run_one(workspace, {'task_id': 'bun-isolation', 'goal': 'Run the project command and answer alpha.'},
                             env={'kind': 'files', 'network': 'none'}, setup={'files': files},
                             verifier={'kind': 'answer', 'expected': 'alpha'}, timeout_s=120)
        finally:
            server.shutdown()
            thread.join(timeout=5)

    assert result.get('exit_code') == 0, (result.get('invalid'), result.get('stderr'), result.get('trace'))
    assert result['verdict']['passed']
    rows = [json.loads(line) for line in result['trace'].splitlines()]
    assert not any('opencode_event_raw' in row for row in rows)
    assert any('opencode_session' in row for row in rows)
    shell = next(row for row in rows if row.get('tool') in ('shell', 'bash'))
    assert shell['observation']['returncode'] == 0
    events = [row['opencode_event']['part'] for row in rows
              if row.get('opencode_event', {}).get('type') == 'tool_use']
    tool = next(part for part in events if part.get('tool') in ('shell', 'bash')
                and part.get('state', {}).get('status') == 'completed')
    assert tool['state']['output'].splitlines()[:2] == ['NESTED_TASK_PRELOAD', 'NESTED_BUN_OK']
