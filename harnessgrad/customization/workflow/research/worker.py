"""Run blocking research operations in a cancellable, per-job host process."""
from __future__ import annotations

from contextlib import suppress
import ctypes
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

from .. import network_progress, timeline
from ..contracts import ToolError, WEB_PROXY_ENV, WorkflowPaused, checkpoint_pause, encode
from . import Research
from .config import SEARCH_ENV


def run(operation, arguments, *, run_root, env, timeout, policy=None, cancelled=None, job_id=None):
    """Return the worker's receipt or stop its process group when the run pauses."""
    checkpoint_pause(cancelled)
    root = Path(run_root).resolve()
    archive = root / 'research-sources'
    archive.mkdir(mode=0o700, parents=True, exist_ok=True)
    environment = {name: env[name] for name in (
        'HOME', 'PATH', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
        *(SEARCH_ENV if operation == 'search' else (WEB_PROXY_ENV,)),
    ) if name in env}
    with tempfile.TemporaryDirectory(prefix='.research-job-', dir=archive) as staging:
        request = encode({'operation': operation, 'arguments': arguments, 'policy': policy,
                          'timeout': timeout, 'staging': staging, 'job_id': job_id, 'run_root': str(root),
                          'supervisor': os.getpid()})
        with subprocess.Popen(
            [sys.executable, '-m', __name__], cwd=Path(__file__).resolve().parents[4], env=environment,
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            start_new_session=True, text=True, encoding='utf-8', errors='strict',
        ) as process:
            try:
                received = None
                pending = request
                while received is None:
                    checkpoint_pause(cancelled)
                    try:
                        received, _ = process.communicate(pending, timeout=0.1)
                    except subprocess.TimeoutExpired:
                        pending = None
                if process.returncode != 0:
                    raise ToolError('research worker exited before recording a result')
            finally:
                if process.poll() is None:
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, signal.SIGKILL)
        try:
            receipt = json.loads(received)
        except ValueError:
            raise ToolError('research worker returned an invalid receipt') from None
        if 'error' in receipt:
            raise ToolError(receipt['error'])
        return receipt['output']


def _execute(request):
    root = request['run_root']
    timeout = request['timeout']
    research = Research(root, env=os.environ, policy=request['policy'],
                        timeout=timeout, staging=request['staging'])
    operation = request['operation']
    arguments = request['arguments']
    job_id = request['job_id']
    with (network_progress.observe(root, job_id, operation) as observer,
          timeline.bind(root, job=job_id, operation=operation, on_record=observer)):
        if operation == 'search':
            return research.search(**arguments)
        if operation == 'fetch':
            return research.fetch(**arguments)
        if operation == 'reference':
            from ..data import load_source

            return load_source(arguments['source'], timeout=timeout, web_policy=request['policy'], run_root=root)
    raise ToolError('unsupported research operation')


def main():
    try:
        request = json.load(sys.stdin)
        # Match the evaluator's process ownership even if the controller dies
        # while this worker is stuck in DNS or receiving a response.
        prctl = ctypes.CDLL(None, use_errno=True).prctl
        if prctl(1, signal.SIGKILL, 0, 0, 0) != 0 or os.getppid() != request['supervisor']:
            return 1
        output = _execute(request)
    except WorkflowPaused:
        return 1
    except TimeoutError:
        receipt = {'error': 'research request exceeded its configured deadline'}
    except (ValueError, OSError) as exc:
        receipt = {'error': str(exc) if isinstance(exc, ToolError) else 'research operation failed'}
    else:
        receipt = {'output': output}
    print(encode(receipt), flush=True)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
