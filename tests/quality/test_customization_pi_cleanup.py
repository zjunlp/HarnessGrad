"""Exercise Pi's local process lifecycle without a model or a real session."""

import ctypes
from io import BytesIO
import multiprocessing
import os
import signal
import sys
import threading
from types import SimpleNamespace

import pytest

from harnessgrad.customization.workflow.agents import pi as adapter


def _session(tmp_path, monkeypatch, program="import time; time.sleep(30)", **settings):
    configs = []

    def command(**options):
        configs.append(options["configuration"])
        assert "fixture-role-token" in (configs[-1] / "models.json").read_text()
        return [sys.executable, "-u", "-c", program]

    monkeypatch.setattr(adapter, "sandbox_command", command)
    monkeypatch.setattr(adapter, "_SHUTDOWN_GRACE", 0.25)
    session = adapter.PiSession(
        tmp_path / "workspace", session_id="fixture", endpoint=tmp_path / "fixture.sock",
        token="fixture-role-token", model="offline-model", system_prompt="Offline cleanup fixture.",
        executable=sys.executable, **settings,
    )
    return session, configs


def _assert_released(session, configs):
    assert configs and not configs[0].exists()
    assert session._configuration is None
    process = session._process
    assert process.stdin.closed and process.stdout.closed and process.stderr.closed
    assert all(not thread.is_alive() for thread in session._readers)


@pytest.mark.parametrize("failure", ["pipe_setup", "reader_start", "interrupt"])
def test_startup_failure_removes_credentials_and_partial_process(tmp_path, monkeypatch, failure):
    session, configs = _session(tmp_path, monkeypatch)
    if failure == "reader_start":
        start_thread = threading.Thread.start

        def fail_second_reader(thread):
            if thread.name == "pi-diagnostics":
                raise RuntimeError("fixture reader failure")
            start_thread(thread)

        monkeypatch.setattr(threading.Thread, "start", fail_second_reader)
    else:
        def fail_pipe_setup(_fd, _blocking):
            if failure == "interrupt":
                raise KeyboardInterrupt
            raise OSError("fixture pipe failure")

        monkeypatch.setattr(adapter.os, "set_blocking", fail_pipe_setup)

    try:
        expected = KeyboardInterrupt if failure == "interrupt" else adapter.PiError
        with pytest.raises(expected):
            session.start()
        _assert_released(session, configs)
        assert session._process.returncode is not None
    finally:
        session.close()


@pytest.mark.parametrize("already_reaped", [False, True], ids=["leader-exited", "leader-reaped"])
def test_process_group_is_signalled_once_before_reaping(tmp_path, monkeypatch, already_reaped):
    session, _ = _session(tmp_path, monkeypatch)
    actions = []
    process = SimpleNamespace(pid=1234, returncode=0 if already_reaped else None,
                              stdin=BytesIO(), stdout=BytesIO(), stderr=BytesIO())

    def waitid(idtype, pid, options):
        actions.append("observe")
        assert (idtype, pid) == (adapter.os.P_PID, process.pid)
        assert options & adapter.os.WNOWAIT
        return SimpleNamespace(si_pid=pid)

    def killpg(group, sig):
        assert (group, sig) == (process.pid, signal.SIGKILL)
        assert process.returncode is None
        actions.append("signal group")

    def reap(*, timeout):
        actions.append("reap")
        process.returncode = 0
        return process.returncode

    process.wait = reap
    session._process = process
    monkeypatch.setattr(adapter.os, "waitid", waitid)
    monkeypatch.setattr(adapter.os, "killpg", killpg)
    session.close()
    session._kill()
    session.close()
    assert actions == ([] if already_reaped else ["observe", "signal group", "reap"])


def _close_exited_group_leader(tmp_path):
    # Isolate the subreaper flag to this driver so orphaned fixture children
    # become its children and can be explicitly reaped.
    set_child_subreaper = 36
    assert ctypes.CDLL(None, use_errno=True).prctl(set_child_subreaper, 1, 0, 0, 0) == 0
    program = """import json, os, time
if os.fork():
    os._exit(0)
print(json.dumps({"type": "fixture_child", "pid": os.getpid()}))
time.sleep(4)
"""
    child_ready = threading.Event()
    children = []

    def observe(event):
        if event.get("type") == "fixture_child":
            children.append(event["pid"])
            child_ready.set()

    with pytest.MonkeyPatch.context() as patch:
        session, configs = _session(tmp_path, patch, program=program, on_event=observe)
        try:
            with session:
                assert child_ready.wait(2)
                leader = session._process.pid
                exited = os.waitid(os.P_PID, leader, os.WEXITED | os.WNOWAIT)
                assert exited.si_pid == leader and exited.si_status == 0
            _assert_released(session, configs)
            child_pid, = children
            _pid, status = os.waitpid(child_pid, 0)
            assert os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
        finally:
            while True:
                try:
                    os.waitpid(-1, 0)
                except ChildProcessError:
                    break


@pytest.mark.skipif(sys.platform != "linux", reason="requires a Linux child subreaper")
def test_close_ends_descendant_that_keeps_pipes_open_after_leader_exits(tmp_path):
    driver = multiprocessing.get_context("fork").Process(target=_close_exited_group_leader, args=(tmp_path,))
    driver.start()
    try:
        driver.join(10)
        assert driver.exitcode == 0
    finally:
        if driver.is_alive():
            driver.kill()
            driver.join()
        driver.close()


def test_close_releases_credentials_and_threads_when_signal_is_denied(tmp_path, monkeypatch):
    session, configs = _session(tmp_path, monkeypatch)
    try:
        with monkeypatch.context() as denied:
            def no_signal(_group, _signal):
                raise PermissionError("fixture signal denial")

            denied.setattr(adapter.os, "killpg", no_signal)
            with pytest.raises(ValueError, match="fixture workload failure") as workload_error:
                with session:
                    raise ValueError("fixture workload failure")
        assert "Could not fully close the Pi session (PiError)" in workload_error.value.__notes__
        _assert_released(session, configs)
    finally:
        # Restore real signalling for the synthetic process we own.
        session.close()


def test_reader_preserves_large_rpc_lines_and_drains_on_close(tmp_path, monkeypatch):
    program = """import json, sys
for request in sys.stdin:
    request = json.loads(request)
    print(json.dumps({"id": request["id"], "type": "response", "success": True}))
    print(json.dumps({"type": "fixture_event", "detail": "x" * 20000}))
    print(json.dumps({"type": "agent_settled"}))
print(json.dumps({"type": "fixture_tail"}), end="")
print("fixture diagnostics", file=sys.stderr)
"""
    events = []
    session, configs = _session(tmp_path, monkeypatch, program=program, on_event=events.append)
    with session:
        session.prompt("test")
        assert session.wait() == {"type": "agent_settled"}
    _assert_released(session, configs)
    assert events[0] == {"type": "fixture_event", "detail": "x" * 20000}
    assert events[-1] == {"type": "fixture_tail"}
    assert session._stderr == b"fixture diagnostics\n"
