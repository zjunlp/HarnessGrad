"""Live-actor readiness against a fake Codex binary and a loopback-only provider."""
from __future__ import annotations

import json
import os
from pathlib import Path
import sys

import pytest

from harnessgrad.customization.workflow.actor_preflight import _outcome, probe_harness
from test_codex_runtime_paths import SOURCE, installed, needs_bwrap, prepare
from test_console_credential_binding import model_endpoint


def test_direct_codex_failure_uses_only_terminal_status():
    trace = '\n'.join(json.dumps(row) for row in (
        {'codex_event': {'type': 'error', 'message': 'unexpected status 401: earlier retry'}},
        {'codex_event': {'type': 'turn.failed', 'error': {'message': 'unexpected status 404: private provider body'}}},
    ))
    reply = _outcome({'exit_code': 1, 'answer': '', 'trace': trace})
    assert reply == {'ok': False, 'protocol': 'responses', 'code': 'model_unavailable', 'status': 404}


@needs_bwrap
@pytest.mark.parametrize(('http_status', 'code'), [(200, None), (401, 'authentication'), (404, 'model_unavailable')])
def test_actor_preflight_runs_the_codex_adapter_and_sandbox_route(installed, model_endpoint, http_status, code):
    harness, program, _ = installed
    endpoint, calls, mock_reply = model_endpoint
    mock_reply.update(status=http_status, body=b'private synthetic response body')
    program.write_text(f'''#!{Path(sys.executable).resolve()}
import json
import os
from pathlib import Path
import sys
import tomllib
from urllib.error import HTTPError
from urllib.request import Request, urlopen

if '--version' in sys.argv:
    print('codex-cli fixture-preflight')
    raise SystemExit(0)
assert 'Reply with one word: OK.' in sys.stdin.read()
config = tomllib.loads((Path(os.environ['CODEX_HOME']) / 'config.toml').read_text())
provider = config['model_providers'][config['model_provider']]
assert provider['wire_api'] == 'responses'
request = Request(provider['base_url'].rstrip('/') + '/responses',
                  data=json.dumps({{'model': config['model'], 'stream': True, 'input': 'Synthetic canary'}}).encode(),
                  headers={{'Authorization': 'Bearer ' + os.environ[provider['env_key']],
                           'Content-Type': 'application/json', 'Accept': 'text/event-stream'}}, method='POST')
try:
    with urlopen(request, timeout=3) as response:
        response.read()
except HTTPError as error:
    # Deliberately omit the code from the CLI's output. Only trusted HTTP observation can classify it.
    print(json.dumps({{'type': 'turn.failed', 'error': {{'message': 'synthetic rejection'}}}}))
    raise SystemExit(1)
Path(sys.argv[sys.argv.index('-o') + 1]).write_text('OK')
print(json.dumps({{'type': 'turn.completed', 'usage': {{'input_tokens': 1, 'output_tokens': 1}}}}))
''')
    prepare(harness, program)
    env = {key: value for key, value in os.environ.items() if not key.startswith(('HG_', 'HARNESSGRAD_'))}
    env.update(HG_AGENT_BACKEND='openai', HG_AGENT_MODEL='fixture-model', HG_AGENT_BASE_URL=endpoint,
               HG_AGENT_API_KEY='private-fixture-key', HG_REVIEWED_ENVIRONMENT_ONLY='1', PYTHONDONTWRITEBYTECODE='1')

    response = probe_harness(harness, env, platform=SOURCE.parents[1], timeout=12)

    if code:
        assert response == {'ok': False, 'protocol': 'responses', 'code': code, 'status': http_status}
    else:
        assert response == {'ok': True, 'protocol': 'responses'}
    assert len(calls) == 1
    path, auth, accept, body = calls[0]
    assert (path, auth, accept, body['model']) == (
        '/v1/responses', 'Bearer private-fixture-key', 'text/event-stream', 'fixture-model',
    )
    assert 'private' not in repr(response)
