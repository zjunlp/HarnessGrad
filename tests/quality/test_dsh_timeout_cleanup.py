"""Timeout must return even when a native tool inherits the CLI's pipes."""
import json
import os
from pathlib import Path
import shlex
import signal
import subprocess
import sys
import time

import pytest

ROOT = Path(__file__).resolve().parents[2]


@pytest.mark.skipif(os.name != "posix", reason="POSIX process-group control")
@pytest.mark.parametrize("escape", [False, True])
def test_timeout_bounds_inherited_pipe_holder(tmp_path, escape):
    fake = tmp_path / "fake_dsh.py"
    child_file = tmp_path / "child.pid"
    fake.write_text(
        "import os,sys,time\n"
        "if '--dump-config' in sys.argv:\n print('- id: fake'); sys.exit(0)\n"
        "pid=os.fork()\n"
        f"if not pid: {'os.setsid(); ' if escape else ''}time.sleep(30); os._exit(0)\n"
        f"open({str(child_file)!r},'w').write(str(pid))\n"
        "print('native started', flush=True)\n"
        "time.sleep(30)\n"
    )
    task = tmp_path / "task.json"
    task.write_text(json.dumps({"task_id": "timeout", "goal": "Synthetic task"}))
    work = tmp_path / "work"
    env = dict(os.environ, HOME=str(tmp_path / "home"),
               HG_AGENT_DSH_COMMAND=shlex.join([sys.executable, str(fake)]),
               HG_AGENT_DSH_TIMEOUT_S="1")
    env.pop("HG_AGENT_DEADLINE_S", None)
    started = time.monotonic()
    try:
        proc = subprocess.run([sys.executable, str(ROOT / "base_harness/deepseek-harness/agent.py"),
                               "--task", str(task), "--workdir", str(work)],
                              env=env, capture_output=True, text=True, errors="replace", timeout=8)
        assert time.monotonic() - started < 8
        assert proc.returncode == 1
        records = [json.loads(line) for line in (work / "trace.jsonl").read_text().splitlines()]
        error = next(row for row in records if row.get("error") == "dsh timed out")
        assert error["cleanup"] == ("pipe_drain_timed_out" if escape else "process_group_signalled")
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
