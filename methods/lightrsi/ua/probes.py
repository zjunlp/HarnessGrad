"""Run editor-authored Python checks outside the editor and task harness.

The host's method sandbox contains the editor connection and training channel.
A second, offline sandbox sees just the interpreter, its libraries and an
immutable source tree. An unavailable sandbox is a setup failure.
"""

from __future__ import annotations

import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Fixed worker. Ignore test stdout, return only a bounded status code.
_WORKER = """
import sys, os, resource
def lower(kind, requested):
    prior = resource.getrlimit(kind)
    limit = min([requested] + [n for n in prior if n != resource.RLIM_INFINITY])
    resource.setrlimit(kind, (limit, limit))
lower(resource.RLIMIT_CORE, 0)
lower(resource.RLIMIT_FSIZE, 1 << 20)
lower(resource.RLIMIT_CPU, 120)
if sys.platform == 'linux':
    lower(resource.RLIMIT_AS, 2 << 30)
sys.path.insert(0, os.getcwd())
try:
    exec(compile(sys.stdin.buffer.read(), '<local check>', 'exec'), {'__name__':'__main__'})
except AssertionError:
    sys.exit(41)
except (ImportError, SyntaxError, FileNotFoundError, MemoryError):
    sys.exit(42)
except SystemExit as e:
    sys.exit(43 if e.code not in (None, 0) else 0)
except BaseException:
    sys.exit(43)
"""


def command(tree):
    tool = shutil.which("bwrap")
    if not tool or sys.platform != "linux":
        raise RuntimeError(
            "UA requires Linux bubblewrap for local checks. Run --preflight in the method environment."
        )
    argv = [
        tool,
        "--die-with-parent",
        "--new-session",
        "--unshare-all",
        "--cap-drop",
        "ALL",
        "--clearenv",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "HOME",
        "/tmp",
        "--setenv",
        "LANG",
        "C.UTF-8",
        "--tmpfs",
        "/tmp",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
    ]
    # Include only runtime paths. Never bind the checkout, host HOME or request.
    for path in ["/usr", "/lib", "/lib64", "/bin"]:
        if Path(path).exists():
            argv += ["--ro-bind", path, path]
    executable = Path(sys.executable).resolve()
    if not executable.is_relative_to("/usr"):
        argv += ["--ro-bind", str(executable), str(executable)]
    for prefix in sorted({Path(sys.base_prefix), Path(sys.prefix)}):
        lib = prefix / "lib"
        if lib.is_dir() and not lib.is_relative_to("/usr"):
            argv += ["--ro-bind", str(lib), str(lib)]
    # Preserve the active virtual environment, including site-packages.
    cfg = Path(sys.prefix) / "pyvenv.cfg"
    if sys.prefix != sys.base_prefix and cfg.is_file():
        venv_python = Path(sys.executable).absolute()
        argv += ["--ro-bind", str(cfg), str(cfg)]
        if venv_python != executable:
            argv += ["--ro-bind", str(executable), str(venv_python)]
            executable = venv_python
    return argv + [
        "--ro-bind",
        str(Path(tree).resolve()),
        "/candidate",
        "--chdir",
        "/candidate",
        str(executable),
        "-I",
        "-B",
        "-c",
        _WORKER,
    ]


def run(tree, check, timeout=120):
    started = time.monotonic()
    proc = subprocess.Popen(
        command(tree),
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/bin:/bin"},
        start_new_session=True,
    )
    try:
        proc.communicate(check["code"].encode(), timeout=timeout)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.wait()
        status, why = "test_invalid", "timeout"
    else:
        status, why = {
            0: ("pass", ""),
            41: ("fail", "AssertionError"),
            42: ("test_invalid", "import or syntax"),
            43: ("test_invalid", "runtime exception"),
        }.get(proc.returncode, ("test_invalid", "worker failed"))
    return {
        "status": status,
        "why": why,
        "wall_s": round(time.monotonic() - started, 4),
    }


def preflight():
    with tempfile.TemporaryDirectory() as temp:
        path = Path(temp)
        (path / "ua_fixture.py").write_text("value=7\n")
        checks = [
            ("from ua_fixture import value; assert value == 7", "pass"),
            ("assert False", "fail"),
            ("import absent_ua_fixture", "test_invalid"),
        ]
        for code, expected in checks:
            result = run(path, {"code": code})
            if result["status"] != expected:
                raise RuntimeError(
                    "UA isolated Python preflight failed. Check bwrap, Python runtime mounts and nested namespaces."
                )
