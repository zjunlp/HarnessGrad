"""Job-owned background tool calls and their durable receipts."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import os
import shutil
import signal
import subprocess
import sys
from threading import Thread
import time
from urllib.parse import urlsplit
from uuid import uuid4

from . import timeline
from .contracts import ToolError, checkpoint_pause, read_json
from .store import atomic


WEB_ACQUISITION_TOOLS = frozenset({'open_url', 'download_file'})


def _web_target(tool, arguments):
    if tool not in WEB_ACQUISITION_TOOLS or not isinstance(arguments, dict):
        return {}
    url = arguments.get('url')
    use_proxy = arguments.get('use_proxy', False)
    if not isinstance(url, str) or type(use_proxy) is not bool:
        return {}
    try:
        parts = urlsplit(url)
        if parts.scheme != 'https' or not parts.hostname or parts.username is not None:
            return {}
    except ValueError:
        return {}
    return {'host': parts.hostname, 'network_route': 'proxy' if use_proxy else 'direct'}


def read_web_attempts(job_dir):
    """Recover host and route outcomes from existing task receipts."""
    directory = Path(job_dir) / 'tool-tasks'
    if directory.is_symlink():
        return []
    attempts = []
    for request_path in directory.glob('*/request.json'):
        receipt = request_path.with_name('result.json')
        if not receipt.exists():
            receipt = request_path.with_name('progress.json')
        if receipt.parent.is_symlink() or receipt.is_symlink() or request_path.is_symlink():
            continue
        try:
            request = read_json(request_path)
            target = _web_target(request['tool'], request['arguments'])
            if not target:
                continue
            result = read_json(receipt)
            started = request['started']
            phase = result.get('phase', '')
            source_id = result.get('source_id')
            if type(started) not in (int, float) or (not source_id and not phase.startswith('web_')):
                continue
            outcome = 'acquired' if source_id else result.get('status', 'interrupted')
            attempts.append((started, {**target, 'outcome': outcome,
                **{key: result[key] for key in ('phase', 'status_code', 'source_id') if key in result}}))
        except (AttributeError, OSError, ValueError, KeyError, TypeError):
            continue
    return [attempt for _, attempt in sorted(attempts, key=lambda item: item[0])]


@dataclass
class _Task:
    directory: Path
    process: subprocess.Popen | None
    tool: str
    started: float
    deadline: float
    target: dict

    def update(self, status, **fields):
        receipt = {'task_id': self.directory.name, 'tool': self.tool, 'status': status, **self.target,
                   'elapsed_s': time.monotonic() - self.started, **fields}
        atomic(self.directory / 'result.json', receipt)
        timeline.record('tool', status, task_id=self.directory.name, tool=self.tool,
                        elapsed_s=receipt['elapsed_s'], code=fields.get('code'))
        return receipt

    def partial(self):
        path = self.directory / 'progress.json'
        return read_json(path) if path.is_file() else {}

    def progress(self, **fields):
        atomic(self.directory / 'progress.json', {**self.partial(), **fields})

    @property
    def staging(self):
        run = self.directory.parents[3]
        return run / 'research-sources' / '.tool-staging' / self.directory.name

    def terminate(self):
        if self.process.poll() is None:
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def reap(self):
        self.process.wait()
        self.process.stdin.close()
        if self.staging.exists():
            shutil.rmtree(self.staging, ignore_errors=True)


class ToolTasks:
    def __init__(self, job_dir):
        self.root = Path(job_dir) / 'tool-tasks'
        self.active = {}

    def start(self, tool, arguments, *, runtime, deadline):
        task_id = uuid4().hex
        directory = self.root / task_id
        started = time.monotonic()
        target = _web_target(tool, arguments)
        atomic(directory / 'request.json', {'tool': tool, 'arguments': arguments, 'runtime': runtime,
                                             'owner': os.getpid(), 'started': started, 'deadline': deadline})
        timeline.record('tool', 'queued', task_id=task_id, tool=tool, remaining_s=max(0, deadline - started))
        try:
            process = subprocess.Popen(
                [sys.executable, '-m', __name__, str(directory)],
                stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
        except OSError as exc:
            _Task(directory, None, tool, started, deadline, target).update(
                'failed', code='task_launch_failed', error='The background tool could not start.')
            raise ToolError('the background tool could not start') from exc
        self.active[task_id] = _Task(directory, process, tool, started, deadline, target)
        return {'task_id': task_id, 'tool': tool, 'status': 'queued', **target}

    def _task(self, task_id):
        if not isinstance(task_id, str) or task_id not in self.active:
            raise ToolError('background tool task is not assigned to this job')
        return self.active[task_id]

    def status(self, task_id, *, wait_s=None, pause_requested=None):
        task = self._task(task_id)
        if wait_s is not None:
            stop_waiting = min(time.monotonic() + wait_s, task.deadline)
            while task.process.poll() is None:
                checkpoint_pause(pause_requested)
                remaining = stop_waiting - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    # A pause request is a file written by the scheduler, so a
                    # blocking subprocess wait must periodically check it.
                    task.process.wait(timeout=min(remaining, 0.1) if pause_requested else remaining)
                except subprocess.TimeoutExpired:
                    pass
        return self._status(task)

    @staticmethod
    def _status(task):
        path = task.directory / 'result.json'
        if task.process.poll() is not None:
            task.reap()
            if path.is_file():
                return read_json(path)
            status = 'timeout' if time.monotonic() >= task.deadline else 'interrupted'
            return task.update(status, code='task_' + status, **task.partial())
        if time.monotonic() >= task.deadline:
            return ToolTasks._stop(task, 'timeout')
        return {'task_id': task.directory.name, 'tool': task.tool, 'status': 'running',
                'elapsed_s': time.monotonic() - task.started, **task.target, **task.partial()}

    def cancel(self, task_id):
        return self._stop(self._task(task_id), 'cancelled')

    @staticmethod
    def _stop(task, status):
        task.terminate()
        return ToolTasks._stopped(task, status)

    @staticmethod
    def _stopped(task, status):
        task.reap()
        path = task.directory / 'result.json'
        return read_json(path) if path.is_file() else task.update(status, code='task_' + status, **task.partial())

    def close(self):
        for task in self.active.values():
            task.terminate()
        for task in self.active.values():
            self._stopped(task, 'timeout' if time.monotonic() >= task.deadline else 'cancelled')


class _TaskDeadline(BaseException):
    """Unwind tool and sandbox cleanup, including exception-wrapping tool code."""


def _expired(*_signal):
    raise _TaskDeadline()


def _watch_owner():
    # The parent's write end closes on unexpected worker termination too.
    # Every host helper belongs to this background task's process group.
    while os.read(sys.stdin.fileno(), 1):
        pass
    os.killpg(os.getpgrp(), signal.SIGKILL)


def _run(directory):
    from .tool_runtime import ToolRuntime, _DEADLINE_ERROR

    request = read_json(directory / 'request.json')
    if os.getpid() != os.getpgrp() or request['owner'] != os.getppid():
        return 1
    Thread(target=_watch_owner, daemon=True).start()
    job = directory.parent.parent
    task = _Task(directory, None, request['tool'], request['started'], request['deadline'],
                 _web_target(request['tool'], request['arguments']))
    with timeline.bind(job, task_id=directory.name, tool=task.tool, role=request['runtime']['role']):
        timeline.record('tool', 'started', remaining_s=max(0, task.deadline - time.monotonic()))
        signal.signal(signal.SIGALRM, _expired)
        status, details = 'completed', {}
        try:
            remaining = task.deadline - time.monotonic()
            if remaining <= 0:
                raise _TaskDeadline()
            signal.setitimer(signal.ITIMER_REAL, remaining)
            runtime = ToolRuntime(job.parent.parent, job, **request['runtime'])
            runtime._active_task = task
            runtime.sources.staging = task.staging
            runtime.sources.progress = task.progress
            task.progress(phase=task.tool)
            remaining = task.deadline - time.monotonic()
            if remaining <= 0:
                raise _TaskDeadline()
            result = runtime.call(task.tool, request['arguments'], timeout=remaining)
            if task.tool == 'run_shell' and result['exit_code']:
                status = 'failed'
                details['code'] = 'nonzero_exit'
            details['result'] = result
        except (TimeoutError, _TaskDeadline):
            status, details = 'timeout', {'code': 'task_timeout', 'error': _DEADLINE_ERROR}
        except ToolError as exc:
            status = 'timeout' if str(exc) == _DEADLINE_ERROR else 'failed'
            details = {'code': 'task_timeout' if status == 'timeout' else 'tool_error', 'error': str(exc)}
        except Exception:
            status, details = 'failed', {'code': 'tool_failed', 'error': 'The background tool failed.'}
        finally:
            signal.setitimer(signal.ITIMER_REAL, 0)
        task.update(status, **task.partial(), **details)
    return 0


if __name__ == '__main__':
    raise SystemExit(_run(Path(sys.argv[1])))
