#!/usr/bin/env python3
"""Run candidate-owned Python Harnesses with an authored local provider control.

This executes the native Harness loop and tools, with scripted model responses.
It is separate from the editable candidate so the candidate cannot alter its
success predicates. No benchmark tasks or external model calls are used.
"""
from __future__ import annotations
import argparse
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import threading

BASE = 'HG_SURFACE_BASE_20261201'
SOURCE = 'HG_SURFACE_SOURCE_20261201'
PROMPT = 'HG_SURFACE_PROMPT_20261201'


def run(candidate: Path, harness: str, phase: str, receipt: Path, python: str):
    root = receipt.parent
    root.mkdir(parents=True, exist_ok=True)
    work = root / ('task-' + phase)
    work.mkdir(exist_ok=False)
    task = work / 'task.json'
    task.write_text(json.dumps({'task_id': 'authored-python-surface-control',
        'goal': 'Use the available shell tool to write the requested answer.txt file.'}))
    requests = []

    class Provider(BaseHTTPRequestHandler):
        def log_message(self, *_): pass
        def do_GET(self): self.respond({'object': 'list', 'data': []})
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
            requests.append(body)
            history = body.get('messages', [])
            count = len(requests) - 1
            command = "printf '" + BASE + "\\n' > answer.txt"
            if harness == 'loop':
                message = {'role': 'assistant', 'content': json.dumps(
                    {'tool': 'bash', 'command': command} if count == 0 else {'answer': 'control complete'})}
                finish = 'stop'
            else:
                if harness == 'miniswe' and count:
                    command = 'echo COMPLETE_TASK_AND_SUBMIT_FINAL_OUTPUT'
                message = {'role': 'assistant', 'content': '', 'tool_calls': [{
                    'id': f'control_{count}', 'type': 'function', 'function': {
                    'name': 'bash' if harness == 'miniswe' else 'shell',
                    'arguments': json.dumps({'command': command})}}]}
                finish = 'tool_calls'
            self.respond({'id': f'local_control_{count}', 'object': 'chat.completion', 'created': 0,
                'model': body.get('model'), 'choices': [{'index': 0, 'finish_reason': finish, 'message': message}],
                'usage': {'prompt_tokens': 0, 'completion_tokens': 0, 'total_tokens': 0}})
        def respond(self, obj):
            data = json.dumps(obj).encode(); self.send_response(200)
            self.send_header('Content-Type', 'application/json'); self.send_header('Content-Length', str(len(data)))
            self.end_headers(); self.wfile.write(data)

    server = ThreadingHTTPServer(('127.0.0.1', 0), Provider)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = {k:v for k,v in os.environ.items() if not k.startswith(('HG_', 'MSWEA_', 'LITELLM_', 'OPENAI_', 'ANTHROPIC_', 'DEEPSEEK_'))
           and k.lower() not in ('http_proxy', 'https_proxy', 'all_proxy', 'no_proxy')}
    env.update(HG_AGENT_BACKEND='openai', HG_AGENT_MODEL='surface-local-control', HG_AGENT_API_KEY='local',
        HG_AGENT_BASE_URL=f'http://127.0.0.1:{server.server_port}/v1', HG_AGENT_MAX_STEPS='6',
        HG_AGENT_MAX_OUTPUT_TOKENS='1024', HG_AGENT_CONTEXT_WINDOW='65536', HG_AGENT_TIMEOUT_S='15',
        HG_MINISWE_STEP_LIMIT='4', HG_MINISWE_TIMEOUT_S='45', NO_PROXY='127.0.0.1,localhost')
    cmd = [python, str(candidate / 'agent.py'), '--task', str(task), '--workdir', str(work)]
    try:
        result = subprocess.run(cmd, cwd=work, env=env, text=True, encoding='utf-8', errors='replace', capture_output=True, timeout=65)
    finally:
        server.shutdown(); server.server_close()
    (root / (phase + '.stdout.log')).write_text(result.stdout)
    (root / (phase + '.stderr.log')).write_text(result.stderr)
    capture = root / (phase + '.provider-requests.json')
    capture.write_text(json.dumps(requests, indent=2))
    answer = (work / 'answer.txt').read_text().strip() if (work / 'answer.txt').is_file() else None
    prompts = '\n'.join(str(m.get('content', '')) for r in requests for m in r.get('messages', []) if m.get('role') in ('system', 'developer'))
    expected_source = SOURCE if phase == 'candidate' else BASE
    source_ok = answer == expected_source
    prompt_ok = (PROMPT in prompts) == (phase == 'candidate')
    trace = work / 'trace.jsonl'
    trace_rows = [json.loads(line) for line in trace.read_text().splitlines()] if trace.is_file() else []
    native_source = next((row['native_source'] for row in trace_rows if 'native_source' in row), None)
    if harness == 'miniswe':
        expected_package = str(candidate / 'runtime/minisweagent/__init__.py')
        source_ok = source_ok and bool(native_source and native_source.get('package') == expected_package)
    evidence = {'provider_requests': str(capture), 'provider_requests_sha256': hashlib.sha256(capture.read_bytes()).hexdigest(),
        'requests': len(requests), 'answer': answer, 'workdir': str(work), 'exit_code': result.returncode,
        'trace_sha256': hashlib.sha256(trace.read_bytes()).hexdigest() if trace.is_file() else None,
        'native_source': native_source}
    status = lambda ok: ('passed' if phase == 'candidate' else 'absent') if ok and result.returncode == 0 else 'failed'
    data = {'execution_kind': 'native', 'harness': harness, 'phase': phase,
        'runtime': {'executable': str(Path(python).resolve()), 'executable_sha256': hashlib.sha256(Path(python).read_bytes()).hexdigest(),
                    'source': str(candidate), 'entrypoint_sha256': hashlib.sha256((candidate / 'agent.py').read_bytes()).hexdigest(),
                    'provider': 'scripted-local-http; no model calls'},
        'surfaces': {'instructions': {'status': status(prompt_ok), 'evidence': [evidence]},
                     'source': {'status': status(source_ok), 'evidence': [evidence]}}}
    receipt.write_text(json.dumps(data, indent=2))
    return 0 if all(x['status'] != 'failed' for x in data['surfaces'].values()) else 1


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--harness', choices=['loop', 'miniswe'], required=True)
    parser.add_argument('--candidate', type=Path, required=True)
    parser.add_argument('--phase', choices=['baseline', 'candidate'], required=True)
    parser.add_argument('--receipt', type=Path, required=True)
    parser.add_argument('--python', default=sys.executable)
    a = parser.parse_args()
    raise SystemExit(run(a.candidate.resolve(), a.harness, a.phase, a.receipt.resolve(), a.python))
