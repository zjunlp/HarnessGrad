"""An installer launched in a checkout venv must not expose it to the installed CLI."""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import pytest

from eval.containers import sandbox
from tools.harness_setup import probe


@pytest.fixture
def checkout_venv(tmp_path, monkeypatch):
    checkout = tmp_path / "checkout"
    venv = checkout / ".venv"
    python = venv / "bin/python"
    python.parent.mkdir(parents=True)
    python.symlink_to(Path(sys.executable).resolve())
    (venv / "pyvenv.cfg").touch()
    monkeypatch.setattr(probe, "ROOT", checkout)
    monkeypatch.setattr(sys, "executable", str(python))
    monkeypatch.setattr(sys, "prefix", str(venv))
    return venv


def test_cli_probe_does_not_project_launcher_python(checkout_venv, tmp_path, monkeypatch):
    monkeypatch.setattr(sandbox, "_bwrap", lambda: "/fixture/bwrap")
    work, task = tmp_path / "work", tmp_path / "task"
    work.mkdir()
    task.mkdir()
    cli = Path("/bin/true").resolve()
    command = probe.probe_command([str(cli)], work=work, task=task, env={}, runtime_paths=[str(cli)])
    assert "--unshare-net" in command
    assert not any(str(checkout_venv) in part for part in command)
    mounts = [command[i + 1] for i, arg in enumerate(command) if arg == "--ro-bind"]
    assert str(cli) in mounts
    assert not set(mounts).intersection(map(str, probe.stdlib_python()[1]))


@pytest.mark.skipif(not shutil.which("bwrap"), reason="bubblewrap is not installed")
def test_entry_alias_only_connects_declared_runtimes(tmp_path):
    work, task = tmp_path / "work", tmp_path / "task"
    work.mkdir()
    task.mkdir()
    env = {"PATH": os.defpath, "HOME": str(task)}
    with tempfile.TemporaryDirectory(dir="/var/tmp") as directory:
        root = Path(directory)
        venv, base, aliases = root / "venv", root / "base", root / "aliases"
        for path in (venv, base, aliases):
            path.mkdir()
        (aliases / "private").touch()
        (aliases / "current").symlink_to(base)
        entry = venv / "cli"
        entry.symlink_to(aliases / "current/cli")
        (base / "cli").write_text('#!/bin/sh\ntest ! -e "$1" && echo isolated\n')
        (base / "cli").chmod(0o755)

        def run(*paths):
            command = probe.probe_command([str(entry), str(aliases / "private")], work=work,
                                          task=task, env=env, runtime_paths=paths)
            return subprocess.run(command, cwd=task, env=env, capture_output=True, timeout=15)

        assert run(venv, base).stdout == b"isolated\n"
        assert run(venv).returncode != 0


@pytest.mark.skipif(not shutil.which("bwrap"), reason="bubblewrap is not installed")
def test_trusted_check_runs_without_venv_packages_or_task_imports(checkout_venv, tmp_path):
    work, task = tmp_path / "work", tmp_path / "task"
    work.mkdir()
    task.mkdir()
    (task / "json.py").write_text("raise RuntimeError('imported task code')")
    env = {"PATH": os.defpath, "HOME": str(task)}
    python, roots = probe.stdlib_python()
    code = """
import hashlib, json, pathlib, sys
assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
assert not pathlib.Path(sys.argv[1]).exists()
assert callable(hashlib.file_digest)
"""
    command = probe.probe_command([*python, "-c", code, str(checkout_venv)], work=work,
                                  task=task, env=env, runtime_paths=roots)
    subprocess.run(command, cwd=task, env=env, check=True, timeout=15)


@pytest.mark.parametrize("prefix", ["/", "/tmp", "checkout"])
def test_trusted_check_refuses_unsafe_base_python_prefix(checkout_venv, monkeypatch, prefix):
    root = checkout_venv.parent if prefix == "checkout" else Path(prefix)
    monkeypatch.setattr(sys, "base_exec_prefix", str(root))
    with pytest.raises(sandbox.SandboxUnavailable, match="external Python prefix"):
        probe.stdlib_python()
