"""Offline customization CLI tests with a local scripted endpoint."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture
def endpoint():
    requests, replies = [], []
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_POST(self):
            requests.append(json.loads(self.rfile.read(int(self.headers['Content-Length']))))
            status, payload = replies.pop(0)
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.end_headers()
            self.wfile.write(body)
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}/v1', requests, replies
    finally:
        server.shutdown(); server.server_close(); thread.join(timeout=5)
        assert not thread.is_alive()


def model_reply(value, *, usage=None):
    return {'choices': [{'message': {'content': value}}], 'model': 'fixture', 'usage': usage}


def run_cli(request, endpoint, tmp_path, *options, stage='text-edit-v1'):
    url, _, _ = endpoint
    request_path = tmp_path / 'request.json'
    request_path.write_text(request if isinstance(request, str) else json.dumps(request), encoding='utf-8')
    env = {k: v for k, v in os.environ.items() if not k.startswith(('HG_METHOD_', 'PYTHONPATH'))}
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
        env.pop(name, None)
    env.update(PYTHONDONTWRITEBYTECODE='1', HG_METHOD_BASE_URL=url,
               HG_METHOD_API_KEY='fixture-secret-key', HG_METHOD_MODEL='fixture')
    before = request_path.read_bytes()
    proc = subprocess.run([sys.executable, '-m', 'harnessgrad.cli', 'customize', 'propose',
                           '--request', str(request_path), *(['--stage',stage] if stage else []), *options], cwd=ROOT, env=env,
                          capture_output=True, text=True, timeout=30)
    assert request_path.read_bytes() == before
    assert 'fixture-secret-key' not in proc.stdout + proc.stderr
    return proc


def example():
    return {'feedback': [{'id': 'one', 'kind': 'failure', 'text': 'Tests were skipped.'}],
            'skills': {'skills/main.md': 'Original\n'},
            'instruction': {'path': 'prompt.md', 'text': 'Baseline\n'}}


def test_generic_proposal_uses_explicit_feedback_without_writing_a_harness(endpoint, tmp_path):
    _,requests,replies=endpoint
    replies.append((200,model_reply(json.dumps({'edits':[
        {'path':'skills/main.md','old':'Original','new':'Run tests.'},
        {'path':'prompt.md','old':'Baseline','new':'Verify results.'}]}),
        usage={'prompt_tokens':10,'completion_tokens':4})))
    proc=run_cli(example(),endpoint,tmp_path)
    assert proc.returncode==0,proc.stderr
    output=json.loads(proc.stdout)
    assert output['status']=='unevaluated' and len(output['input_sha256'])==64
    assert output['proposal']['files']=={'skills/main.md':'Run tests.\n','prompt.md':'Verify results.\n'}
    assert output['proposal']['stages']==['text-edit-v1']
    assert output['model_usage']['logical_calls']==1 and len(requests)==1
    assert 'Tests were skipped.' in json.dumps(requests[0])
    assert sorted(p.name for p in tmp_path.iterdir())==['request.json']


def test_invalid_call_limit_never_contacts_provider(endpoint,tmp_path):
    proc=run_cli(example(),endpoint,tmp_path,'--max-calls','0')
    assert proc.returncode==1 and not proc.stdout and endpoint[1]==[]


@pytest.mark.parametrize('payload', [
    '{"feedback":[],"feedback":[]}',
    {'feedback': [], 'skills': {'skills/main.md': 'x'}, 'extra': 'forbidden'},
    {'feedback': [{'id': 'a', 'kind': 'unknown', 'text': 'x'}], 'skills': {'skills/main.md': 'x'}},
    {'feedback': [{'id': 'a', 'kind': 'failure', 'text': 'x'}], 'instruction': {'path': '../x', 'text': 'x'}},
    {'feedback': [{'id': 'a', 'kind': 'failure', 'text': 'x'}], 'skills': {'skills/main.md': 'x'},
     'instruction': {'path': './skills/main.md', 'text': 'other'}},
])
def test_invalid_request_never_calls_endpoint(payload, endpoint, tmp_path):
    _, requests, _ = endpoint
    proc = run_cli(payload, endpoint, tmp_path)
    assert proc.returncode == 1 and not proc.stdout
    assert requests == []


def test_unparseable_model_reply_is_not_echoed_as_a_candidate(endpoint, tmp_path):
    _, requests, replies = endpoint
    replies.append((200, model_reply('PRIVATE MODEL OUTPUT: not JSON')))
    proc = run_cli(example(), endpoint, tmp_path)
    assert proc.returncode == 1 and not proc.stdout
    assert 'model reply must be one JSON object' in proc.stderr
    assert 'PRIVATE MODEL OUTPUT' not in proc.stderr
    assert len(requests) == 1


def test_transport_retries_are_reported_separately_from_logical_calls(endpoint, tmp_path):
    _, requests, replies = endpoint
    replies.extend([(503, {'error': 'transient'}), (200, model_reply(json.dumps({
        'edits': [{'path': 'skills/main.md', 'old': '', 'new': 'Check.'}]})))])
    payload = example()
    payload.pop('instruction')
    proc = run_cli(payload, endpoint, tmp_path)
    assert proc.returncode == 0, proc.stderr
    usage = json.loads(proc.stdout)['model_usage']
    assert usage['logical_calls'] == 1 and usage['transport_attempts'] == 2
    assert usage['calls'][0]['unknown_transport_attempts'] == 1
    assert usage['calls'][0]['prompt_tokens'] is None
    assert len(requests) == 2


def test_model_json_with_duplicate_keys_is_rejected_without_echo(endpoint, tmp_path):
    _, requests, replies = endpoint
    replies.append((200, model_reply('{"edits":[],"edits":["PRIVATE"]}')))
    proc = run_cli(example(), endpoint, tmp_path)
    assert proc.returncode == 1 and not proc.stdout
    assert 'model reply must be one JSON object' in proc.stderr
    assert 'PRIVATE' not in proc.stderr and len(requests) == 1


def test_collect_then_propose_uses_selected_source_with_local_endpoint(endpoint, tmp_path):
    _, requests, replies = endpoint
    root = tmp_path / 'harness'
    (root / 'skills').mkdir(parents=True)
    (root / 'skills/main.md').write_text('Original skill.\n')
    (root / 'secret.txt').write_text('UNSELECTED PRIVATE VALUE')
    feedback = tmp_path / 'feedback.json'
    feedback.write_text('[{"id":"one","kind":"failure","text":"Tests were skipped."}]')
    env = {k: v for k, v in os.environ.items() if not k.startswith(('HG_METHOD_', 'PYTHONPATH'))}
    env['PYTHONDONTWRITEBYTECODE'] = '1'
    collect = subprocess.run([sys.executable, '-m', 'harnessgrad.cli', 'customize', 'collect',
        '--root', str(root), '--skill', 'skills/main.md', '--feedback', str(feedback)],
        cwd=ROOT, env=env, capture_output=True, text=True, timeout=20)
    assert collect.returncode == 0, collect.stderr
    replies.append((200, model_reply(json.dumps({'edits': [
        {'path': 'skills/main.md', 'old': '', 'new': 'Run tests.'}]}))))
    result = run_cli(collect.stdout, endpoint, tmp_path)
    assert result.returncode == 0, result.stderr
    candidate = json.loads(result.stdout)
    proposal_path = tmp_path / 'proposal.json'
    proposal_path.write_text(result.stdout, encoding='utf-8')
    review = subprocess.run([sys.executable, '-m', 'harnessgrad.cli', 'customize', 'review',
        '--request', str(tmp_path / 'request.json'), '--proposal', str(proposal_path),
        '--root', str(root)], cwd=ROOT, env=env, capture_output=True, text=True, timeout=20)
    assert review.returncode == 0, review.stderr
    assert json.loads(review.stdout)['source_check'] == 'selected_files_match'
    assert 'Run tests.' in candidate['proposal']['files']['skills/main.md']
    assert (root / 'skills/main.md').read_text() == 'Original skill.\n'
    assert len(requests) == 1
    assert 'Original skill.' in json.dumps(requests[0])
    assert 'UNSELECTED PRIVATE VALUE' not in json.dumps(requests)




@pytest.mark.parametrize('options',[(),('--with-memory',),('--refine-instruction',)])
def test_retired_implicit_composition_fails_before_provider(endpoint,tmp_path,options):
    proc=run_cli(example(),endpoint,tmp_path,*options,stage=None)
    assert proc.returncode==1 and not proc.stdout
    assert 'retired' in proc.stderr and endpoint[1]==[]
