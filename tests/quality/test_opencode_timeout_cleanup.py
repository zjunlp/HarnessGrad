"""Bound cleanup when native tools keep OpenCode's output pipes open."""
import importlib.util
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.skipif(os.name != 'posix', reason='POSIX process-group control')
@pytest.mark.parametrize('escape,leader_exits', [(False, False), (False, True), (True, False)])
def test_timeout_drain_is_bounded_for_pipe_holders(tmp_path, escape, leader_exits):
    spec = importlib.util.spec_from_file_location('opencode_timeout', ROOT / 'base_harness/opencode/agent.py')
    agent = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(agent)
    child_file = tmp_path / 'child.pid'
    code = ("import os,time\n"
            "pid=os.fork()\n"
            f"if not pid: {'os.setsid(); ' if escape else ''}time.sleep(30); os._exit(0)\n"
            f"open({str(child_file)!r},'w').write(str(pid))\n"
            "print('partial output', flush=True)\n"
            f"{'os._exit(0)' if leader_exits else 'time.sleep(30)'}\n")
    proc = subprocess.Popen([sys.executable, '-c', code], stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, text=True, start_new_session=True)
    try:
        with pytest.raises(subprocess.TimeoutExpired) as info:
            proc.communicate(timeout=0.5)
        if leader_exits:
            assert proc.poll() == 0
        started = time.monotonic()
        out, _, cleanup = agent.drain_after_timeout(proc, info.value)
        assert time.monotonic() - started < 4
        assert 'partial output' in out
        assert cleanup == ('pipe_drain_timed_out' if escape else 'process_group_signalled')
        assert child_file.is_file()
        status = Path('/proc') / child_file.read_text() / 'stat'
        if not escape:
            try:
                state = status.read_text().rsplit(')', 1)[1].split()[0]
            except (FileNotFoundError, ProcessLookupError):
                state = None  # The reaper may remove /proc between observations.
            assert state in (None, 'Z')
    finally:
        if child_file.is_file():
            try:
                os.kill(int(child_file.read_text()), signal.SIGKILL)
            except ProcessLookupError:
                pass
        if proc.poll() is None:
            proc.kill()
        proc.wait(timeout=3)
