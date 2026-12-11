"""Check a live Codex actor with a disposable task on the evaluation runner."""
from __future__ import annotations

from contextlib import redirect_stdout, suppress
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time


def requires_probe(harness, env):
    """Select the live Codex route using the effective actor environment."""
    if env.get('HG_AGENT_BACKEND') != 'openai':
        return False

    from eval.containers.external_runtime import adapter_name
    from .contracts import read_json

    try:
        source = Path(harness)
        manifest = read_json(source / 'harness.json')
        return isinstance(manifest, dict) and adapter_name(manifest, source) == 'codex'
    except (OSError, ValueError, RecursionError):
        return False  # Normal harness admission diagnoses an invalid manifest.


def _failure(code, *, status=None):
    return {'ok': False, 'protocol': 'responses', 'code': code,
            **({'status': status} if status is not None else {})}


def _http_failure(status):
    if status in (401, 403):
        code = 'authentication'
    elif status == 404:
        code = 'model_unavailable'
    elif status in (400, 405, 415, 422, 501):
        code = 'unsupported_protocol'
    elif status == 429:
        code = 'rate_limited'
    elif 500 <= status <= 599:
        code = 'unreachable'
    else:
        code = 'invalid_response'
    return _failure(code, status=status)


def _codex_http_status(result):
    # The isolated runner can report HTTP status directly. On the direct route,
    # Codex reports a terminal HTTP rejection in its native event stream.
    observed = (result.get('invalid') or {}).get('http_status')
    if type(observed) is int and 400 <= observed <= 599:
        return observed
    for line in reversed(result.get('trace', '').splitlines()):
        try:
            row = json.loads(line)
        except ValueError:
            continue
        event = row.get('codex_event') if isinstance(row, dict) else None
        if not isinstance(event, dict) or event.get('type') != 'turn.failed':
            continue
        error = event.get('error')
        message = error.get('message') if isinstance(error, dict) else None
        match = re.match(r'unexpected status ([45][0-9]{2})\b', message) if isinstance(message, str) else None
        return int(match[1]) if match else None
    return None


def _outcome(result):
    if result.get('exit_code') == 0 and not result.get('invalid') and (result.get('answer') or '').strip():
        return {'ok': True, 'protocol': 'responses'}
    if status := _codex_http_status(result):
        return _http_failure(status)
    if result.get('exit_code') == -1 and (result.get('stderr') or '').startswith('timeout after '):
        return _failure('timeout')
    if result.get('invalid'):
        return _failure('harness_unavailable')
    return _failure('invalid_response')


def _wait(process, payload, deadline, pause_requested):
    while True:
        if pause_requested is not None and pause_requested():
            return 'cancelled', None
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return 'timeout', None
        try:
            output, _ = process.communicate(payload, timeout=min(remaining, 0.05)
                                            if pause_requested is not None else remaining)
            return None, output
        except subprocess.TimeoutExpired:
            # communicate resumes its original pipe state and input offset.
            payload = None


def probe_harness(harness, env, *, platform, network='none', timeout, request_timeout=None, pause_requested=None):
    """Check the configured actor in an isolated helper within the actor timeout."""
    deadline = time.monotonic() + timeout
    if pause_requested is not None and pause_requested():
        return _failure('cancelled')
    try:
        platform = Path(platform).resolve()
        with tempfile.TemporaryDirectory(prefix='hg-actor-probe-') as scratch:
            request = json.dumps({'harness': str(harness), 'network': network, 'deadline': deadline,
                                  'environment': env, 'request_timeout': request_timeout})
            if time.monotonic() >= deadline:
                return _failure('timeout')
            with subprocess.Popen([sys.executable, '-B', '-s', '-m', __name__, scratch],
                                  cwd=platform, env={'PYTHONPATH': str(platform)},
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  start_new_session=True, text=True, encoding='utf-8', errors='strict') as process:
                try:
                    stop, output = _wait(process, request, deadline, pause_requested)
                finally:
                    if process.returncode is None:
                        # Git preparation shares this process group. The actor
                        # sandbox also ties its lifetime to the probe helper.
                        with suppress(ProcessLookupError):
                            os.killpg(process.pid, signal.SIGKILL)
            if stop is not None:
                return _failure(stop)
            result = _failure('harness_unavailable') if process.returncode else json.loads(output)
    except (OSError, ValueError):
        result = _failure('harness_unavailable')
    if pause_requested is not None and pause_requested():
        return _failure('cancelled')
    return _failure('timeout') if time.monotonic() >= deadline else result


def _run(harness, scratch, *, network, deadline, request_timeout):
    from eval.ckpt.git_state import init_repo
    from eval.ckpt.source_tree import copy_harness
    from eval.containers.external_runtime import require_prepared
    from eval.run.runner import run_one
    from harnessgrad.customization.workflow.case_files import compile_case
    from harnessgrad.customization.workflow.model_bridge import actor_model_route

    require_prepared(harness)
    repo = scratch / 'harness'
    copy_harness(harness, repo, symlinks=True)
    init_repo(repo)
    work = scratch / 'work'
    work.mkdir()
    os.environ['HARNESSGRAD_WORK_ROOT'] = str(work)
    recipe = compile_case({'turns': [{'prompt': 'Reply with one word: OK.',
                                      'scoring': {'kind': 'exact', 'answers': ['OK'], 'case_sensitive': False}}]},
                          root=scratch, sources={})
    timeout = deadline - time.monotonic()
    if timeout <= 0:
        raise TimeoutError
    step = recipe['steps'][0]
    env = {**recipe['env'], 'agent_timeout_s': timeout}
    if network == 'none':
        env['network'] = 'none'
        # Enable the identical isolated route with sanitized status observation.
        step['verifier']['model_failure_policy'] = {
            'version': 1, 'invalidate_on_http_status': [400, 401, 403, 404, 405, 415, 422, 429, 501],
        }
    config = {'protocol': {'network': network},
              'execution': {'request_timeout_s': min(timeout, request_timeout) if request_timeout else timeout}}
    with actor_model_route(config):
        return run_one(repo, step['task'], sandbox=True, timeout_s=timeout, setup=recipe['setup'],
                       verifier=step['verifier'], env=env)


if __name__ == '__main__':
    from harnessgrad import config as platform_config
    from harnessgrad.env_file import REVIEWED_ENVIRONMENT_ONLY

    inputs = json.load(sys.stdin)
    os.environ.clear()
    os.environ.update(inputs['environment'])
    os.environ[REVIEWED_ENVIRONMENT_ONLY] = '1'
    platform_config.reset()
    try:
        with redirect_stdout(sys.stderr):
            result = _outcome(_run(Path(inputs['harness']), Path(sys.argv[1]), network=inputs['network'],
                                   deadline=inputs['deadline'], request_timeout=inputs['request_timeout']))
    except TimeoutError:
        result = _failure('timeout')
    except (OSError, ValueError, RuntimeError, SystemExit):
        result = _failure('harness_unavailable')
    print(json.dumps(result))
