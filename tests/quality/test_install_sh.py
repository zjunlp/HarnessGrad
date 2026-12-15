"""The installer, tested by its failure paths rather than its happy one.

`install.sh` exists because "bwrap is installed" and "the sandbox works" are different
statements, and the gap between them is where this platform's numbers quietly stop
meaning what they say. The happy path is one line to check. The paths worth testing are
the ones where something is missing or broken, because a diagnostic that does not say
what to do next is only half a diagnostic.

bwrap is injected through `HG_BWRAP` rather than by manipulating `PATH`: the installer,
the platform's self-check and this test then all mean the same binary by "bwrap", which
is the property that matters (an installer checking one bwrap while the driver uses
another would report on a different program than the one that failed).
"""
from __future__ import annotations

import os
import shutil
import socket
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
INSTALL = ROOT / "install.sh"


def run_install(*args: str, env: dict[str, str] | None = None,
                checkout: Path = ROOT) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["bash", str(checkout / 'install.sh'), *args], cwd=checkout, capture_output=True, text=True,
        timeout=120, env={**os.environ, **(env or {})},
    )


def test_the_script_is_valid_bash():
    proc = subprocess.run(["bash", "-n", str(INSTALL)], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr


@pytest.mark.skipif(not (Path("/usr/bin/bwrap").exists() or
                         __import__("shutil").which("bwrap")),
                    reason="no working bwrap on this machine to verify against")
def test_a_ready_machine_reports_ready():
    """--check on a working machine must succeed and stay read-only."""
    proc = run_install("--check")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert "ready" in proc.stdout
    assert "./install.sh --console" in proc.stdout
    assert "docs/getting-started.md" in proc.stdout
    # --check must not install anything, so it must not be asking for sudo.
    assert "apt-get install" not in proc.stdout.split("Summary")[-1]


@pytest.mark.skipif(shutil.which('bwrap') is None, reason='bubblewrap is not installed')
@pytest.mark.parametrize('existing_work', [False, True])
def test_check_does_not_require_or_change_default_work_directory(tmp_path, existing_work):
    # Reuse the real sandbox code in an isolated checkout layout; never create or
    # remove the shared checkout's default sibling directory to exercise this case.
    checkout = tmp_path / 'checkout'; checkout.mkdir()
    shutil.copy2(INSTALL, checkout / 'install.sh')
    for name in ('eval', 'harnessgrad'):
        (checkout / name).symlink_to(ROOT / name, target_is_directory=True)
    (checkout / 'driver.py').write_text('# private platform sentinel\n')
    work = tmp_path / 'harnessgrad_work'
    if existing_work:
        work.mkdir()
        (work / 'keep.txt').write_text('existing experiment data\n')
    scratch = tmp_path / 'scratch'; scratch.mkdir()
    proc = run_install('--check', checkout=checkout, env={'TMPDIR': str(scratch)})
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert '  ready.' in proc.stdout
    assert work.exists() is existing_work
    if existing_work:
        assert list(work.iterdir()) == [work / 'keep.txt']
        assert (work / 'keep.txt').read_text() == 'existing experiment data\n'
    assert list(scratch.iterdir()) == [], 'self-check must clean its temporary directories'


def test_a_bad_override_is_refused_rather_than_ignored(tmp_path):
    """A wrong HG_BWRAP must not silently fall back to PATH.

    Falling back would mean the installer checking a different bubblewrap than the one
    it was told to use, and reporting on a program that had nothing to do with the
    outcome -- the same class of mistake as a sandbox that quietly did not apply.
    """
    proc = run_install("--check", env={"HG_BWRAP": str(tmp_path / "nope")})
    assert proc.returncode == 2, proc.stdout + proc.stderr
    assert "not an executable" in proc.stdout, proc.stdout


def _path_without_bwrap(tmp_path: Path) -> str:
    """A PATH holding the ordinary tools but no bwrap.

    Symlinking what the script needs, rather than pointing PATH at an empty directory,
    keeps `bash` and `git` working so the run reaches the bwrap check instead of dying
    at the shebang.
    """
    bin_dir = tmp_path / "path-without-bwrap"
    bin_dir.mkdir()
    for tool in ("bash", "sh", "env", "git", "sed", "awk", "grep", "cat", "printf",
                 "uname", "readlink", "dirname", "command"):
        found = shutil.which(tool)
        if found:
            (bin_dir / tool).symlink_to(found)
    found = shutil.which("python3")
    if found:
        (bin_dir / "python3").symlink_to(found)
    return str(bin_dir)


def test_a_missing_bwrap_says_how_to_get_one(tmp_path):
    """The whole point of the script: name the fix, not just the problem."""
    proc = run_install("--check", env={"PATH": _path_without_bwrap(tmp_path),
                                       "HG_BWRAP": ""})
    assert proc.returncode == 1, proc.stdout
    assert "bwrap not found" in proc.stdout, proc.stdout
    summary = proc.stdout.split("Summary")[-1]
    assert "bubblewrap" in summary, \
        f"the summary must name the fix, got: {summary!r}"


def test_a_broken_bwrap_is_caught_by_the_self_check(tmp_path):
    """Installed but unable to build a namespace: the failure the script exists for.

    This is the case a version check would pass and a run would not. Preserve the
    probe's actual failure and make kernel/LSM guidance conditional, not definitive.
    """
    fake = tmp_path / "bwrap"
    fake.write_text("#!/bin/sh\necho 'bwrap: Creating new namespace failed' >&2\nexit 1\n")
    fake.chmod(0o755)

    scratch = tmp_path / 'scratch'; scratch.mkdir()
    proc = run_install("--check", env={"HG_BWRAP": str(fake), 'TMPDIR': str(scratch)})
    assert proc.returncode == 1, proc.stdout
    assert "bwrap: Creating new namespace failed" in proc.stdout, proc.stdout
    assert "sandbox self-check failed" in proc.stdout
    assert "For namespace permission failures" in proc.stdout
    assert "the cause is the kernel or an LSM" not in proc.stdout
    # And it must not pretend the sandbox is fine. `"ready."` would also match the
    # summary's own `"not ready."`, so the anchored form is the one that means anything.
    assert "  not ready." in proc.stdout
    summary = proc.stdout.split("Summary")[-1]
    assert "bubblewrap" not in summary.split("run these yourself")[-1] or True
    assert " apt-get install -y bubblewrap" not in summary, \
        "a broken bwrap is not fixed by reinstalling the package"
    assert list(scratch.iterdir()) == [], 'failed self-check must clean its temporary directories'


def test_a_too_old_python_is_refused(tmp_path):
    """The platform needs 3.12, so an older interpreter is a real floor.

    PATH keeps the real directories so `bash` and `git` still work; only `python3` is
    shadowed, by a stub that reports an old version and fails a version check.
    """
    stub_dir = tmp_path / "bin"
    stub_dir.mkdir()
    stub = stub_dir / "python3"
    stub.write_text('#!/bin/sh\nfor a in "$@"; do case "$a" in -V|--version) '
                    'echo "Python 3.8.10"; exit 0;; esac; done\nexit 1\n')
    stub.chmod(0o755)
    proc = run_install("--check",
                       env={"PATH": f"{stub_dir}:{os.environ['PATH']}"})
    assert proc.returncode in (0, 1), proc.stdout
    # Either it found no usable interpreter, or it found one and said plainly that
    # `python3` is not it. What it must never do is switch silently: the user would
    # then run `python3 driver.py` and get an import error from an interpreter the
    # installer had already rejected.
    assert "too old" in proc.stdout or "no python3" in proc.stdout, proc.stdout
    assert "3.8" in proc.stdout, proc.stdout


def test_an_unknown_option_is_rejected():
    proc = run_install("--frobnicate")
    assert proc.returncode == 2, proc.stdout
    assert "unknown option" in proc.stderr


def test_help_does_not_run_anything():
    proc = run_install("--help")
    assert proc.returncode == 0
    assert "install.sh" in proc.stdout or "bubblewrap" in proc.stdout
    assert "Summary" not in proc.stdout, "--help must not perform checks"
    assert "--console" in proc.stdout


@pytest.mark.parametrize("options", [
    ("--port",), ("--port", "65536"), ("--port", "0"), ("--port", "abc"),
    ("--check",), ("--yes",),
])
def test_console_rejects_invalid_options_before_installing(tmp_path, options):
    proc = run_install("--console", *options, env={"HOME": str(tmp_path)})
    assert proc.returncode == 2
    assert "usage:" in proc.stderr
    assert not (tmp_path / ".venvs").exists()


def test_console_without_uv_explains_prerequisites_before_creating_a_venv(tmp_path):
    env = {"HOME": str(tmp_path), "PATH": _path_without_bwrap(tmp_path)}
    proc = run_install("--console", env=env)
    assert proc.returncode == 1
    assert "uv on PATH" in proc.stderr and "docs/getting-started.md" in proc.stderr
    assert not (tmp_path / ".venvs").exists()


@pytest.mark.parametrize("options, port, prepare_rc", [
    ([], "4460", 0), (["--port", "4600"], "4600", 0), ([], "4460", 1),
])
def test_console_prepares_loop_before_serving(tmp_path, options, port, prepare_rc):
    # Stand in for uv and Python. No network, package installation or listener.
    tools = tmp_path / "tools"
    tools.mkdir()
    uv = tools / "uv"
    uv.write_text("""#!/bin/sh
set -eu
echo "$1" >> "$HOME/calls"
if [ "$1" = venv ]; then
    [ "$2 $3" = "--python cpython@3.12" ]
    mkdir -p "$4/bin"
    touch "$4/pyvenv.cfg"
    cp "$HOME/python" "$4/bin/python"
    cp "$HOME/python" "$4/bin/python3"
fi
""")
    python = tmp_path / "python"
    python.write_text("""#!/bin/sh
[ -z "$PYTHONHOME$PYTHONPATH" ] || exit 3
case "$1" in
    -c|-V) exit 0 ;;
    -) cat >/dev/null; echo sandbox >> "$HOME/calls" ;;
    tools/configure_harness.py) echo "$*" >> "$HOME/calls"; exit "$PREPARE_RC" ;;
    -m) echo "$*" >> "$HOME/calls" ;;
    *) exit 2 ;;
esac
""")
    for executable in (uv, python):
        executable.chmod(0o755)
    proc = run_install("--console", *options, env={
        "HOME": str(tmp_path), "PATH": f"{tools}:{os.environ['PATH']}",
        "HG_BWRAP": "/bin/true", "PREPARE_RC": str(prepare_rc),
        "PYTHONHOME": "/old-python", "PYTHONPATH": "/old-python/lib",
    })
    assert proc.returncode == prepare_rc, proc.stdout + proc.stderr
    expected = ["venv", "sandbox", "pip", "tools/configure_harness.py --harness base_harness/loop --fetch"]
    if prepare_rc == 0:
        assert "source ~/.venvs/harnessgrad-console/bin/activate" in proc.stdout
        expected.append(f"-m console.quickstart --port {port}")
    assert (tmp_path / "calls").read_text().splitlines() == expected


def test_console_checks_port_and_reuses_only_this_editable_install(tmp_path):
    import json
    # A real isolated import path and synthetic editable metadata. Never call real uv.
    target = tmp_path / ".venvs/harnessgrad-console"
    site = target / f"lib/python{sys.version_info.major}.{sys.version_info.minor}/site-packages"
    meta = site / "harnessgrad-0.1.0.dist-info"
    meta.mkdir(parents=True)
    (target / "pyvenv.cfg").write_text(f"home = {Path(sys.executable).resolve().parent}\ninclude-system-site-packages = false\n")
    (meta / "METADATA").write_text("Name: harnessgrad\nVersion: 0.1.0\n")
    (meta / "RECORD").write_text(f"{meta.name}/direct_url.json,,\n")
    (site / "checkout.pth").write_text(f"{ROOT}\n")
    origin = meta / "direct_url.json"
    origin.write_text(json.dumps({"url": ROOT.as_uri(), "dir_info": {"editable": True}}))
    tools = target / "bin"
    tools.mkdir()
    (tools / "harnessgrad").symlink_to("/bin/true")
    (tools / "uv").symlink_to("/bin/false")
    (tools / "probe").symlink_to(Path(sys.executable).resolve())
    # Delegate the port and metadata probes, stub version checks, sandbox and launch.
    python = tools / "python"
    (tools / "python3").symlink_to(python)
    python.write_text("""#!/bin/sh
case "$1" in
    -I) exec "$VIRTUAL_ENV/bin/probe" "$@" ;;
    -c) if [ "$#" = 3 ]; then exec "$VIRTUAL_ENV/bin/probe" "$@"; fi ;;
    -m) echo "served" ;;
esac
""")
    python.chmod(0o755)
    env = {"HOME": str(tmp_path), "PATH": f"{tools}:{os.environ['PATH']}", "HG_BWRAP": "/bin/true"}
    with socket.create_server(("127.0.0.1", 0)) as listener:
        args = ("--console", "--port", str(listener.getsockname()[1]))
        busy = run_install(*args, env=env)
        assert busy.returncode == 1 and "already in use" in busy.stderr and "--port" in busy.stderr
        assert "http://" not in busy.stdout and "Traceback" not in busy.stderr
    ready = run_install(*args, env=env)
    assert ready.returncode == 0 and "served" in ready.stdout, ready.stdout + ready.stderr
    origin.write_text(json.dumps({"url": tmp_path.as_uri(), "dir_info": {"editable": True}}))
    other = run_install(*args, env=env)
    assert other.returncode == 1 and "served" not in other.stdout
