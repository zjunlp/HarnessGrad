#!/usr/bin/env bash
# Install what HarnessGrad needs, then prove it works.
#
# The platform itself has no third-party Python dependencies -- everything it uses
# is in the standard library. What it needs from the machine is small, and one item
# is easy to get wrong:
#
#     bubblewrap   so a harness cannot see the platform while it runs
#     git          every checkpoint is a commit in the run's workspace
#     python3      >= 3.12 (the minimum declared by pyproject.toml)
#
# On Linux or WSL 2, --console uses uv to prepare a separate Python 3.12
# environment and Loop's locked dependencies. It can download Python and
# packages. It checks Git and bubblewrap without installing system packages.
# Start an experiment from the printed URL when ready.
#
# Why the last step is a self-check rather than a version check: having bubblewrap
# installed is not the same as the sandbox working. A kernel with unprivileged user
# namespaces disabled, or an AppArmor policy restricting them (the default on newer
# Ubuntu), leaves `bwrap` present and failing at runtime -- and a run that silently
# fell back to no sandbox would produce numbers that mean something other than what
# they say. So this script finishes by asking the platform to build a namespace and
# look for itself inside it.
#
#     ./install.sh            install what is missing, then verify
#     ./install.sh --check    verify only; change nothing
#     ./install.sh --yes      do not ask before installing (for CI)
#     ./install.sh --console [--port 4460]  prepare Loop and serve on localhost
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 1
cd "$ROOT" || exit 1

CONSOLE_PORT=
if [[ ${1:-} == --console ]]; then
    if (( $# == 1 )); then
        CONSOLE_PORT=4460
    elif [[ $# == 3 && $2 == --port && $3 =~ ^[1-9][0-9]{0,4}$ && $3 -le 65535 ]]; then
        CONSOLE_PORT=$3
    else
        echo "usage: ./install.sh --console [--port 1-65535]" >&2
        exit 2
    fi
    if [[ $(uname -s) != Linux ]] || ! command -v uv >/dev/null; then
        echo "Console setup requires Linux (including WSL 2) and uv on PATH. See docs/getting-started.md." >&2
        exit 1
    fi
    # A launched driver can outlive the Console. Keep its interpreter outside
    # the checkout and avoid changing the caller's active environment.
    # Inherited paths can load a different Python's standard library.
    unset PYTHONHOME PYTHONPATH
    VIRTUAL_ENV="$HOME/.venvs/harnessgrad-console"
    if [[ ! -e $VIRTUAL_ENV ]]; then
        uv venv --python cpython@3.12 "$VIRTUAL_ENV" || exit 1
    fi
    if [[ ! -f $VIRTUAL_ENV/pyvenv.cfg ]] ||
       ! "$VIRTUAL_ENV/bin/python" -c 'import sys; sys.exit(sys.implementation.name != "cpython" or sys.version_info[:2] != (3, 12))'; then
        echo "Loop requires a CPython 3.12 virtual environment at $VIRTUAL_ENV. The existing directory was left intact." >&2
        exit 1
    fi
    export VIRTUAL_ENV PATH="$VIRTUAL_ENV/bin:$PATH"
    # Avoid package installs on a busy port. The real bind can still race.
    python -c '
import errno, socket, sys
port = int(sys.argv[1])
try:
    socket.create_server(("127.0.0.1", port)).close()
except OSError as exc:
    if exc.errno == errno.EADDRINUSE:
        sys.exit(f"Port {port} is already in use. Choose a free port with --port.")
    sys.exit(f"Cannot listen on port {port} ({exc.strerror}). Choose a free port with --port.")
' "$CONSOLE_PORT" || exit 1
    set -- --check
fi

CHECK_ONLY=0
ASSUME_YES=0
for arg in "$@"; do
    case "$arg" in
        --check) CHECK_ONLY=1 ;;
        --yes|-y) ASSUME_YES=1 ;;
        -h|--help) sed -n '2,$ { /^#/!q; s/^# \{0,1\}//p; }' "$ROOT/install.sh"; exit 0 ;;
        *) echo "unknown option: $arg (try --help)" >&2; exit 2 ;;
    esac
done

if [ -t 1 ]; then
    BOLD=$'\033[1m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; OFF=$'\033[0m'
else
    BOLD=; RED=; GREEN=; YELLOW=; OFF=
fi

ok()   { printf '  %s✓%s %s\n' "$GREEN" "$OFF" "$1"; }
warn() { printf '  %s!%s %s\n' "$YELLOW" "$OFF" "$1"; }
bad()  { printf '  %s✗%s %s\n' "$RED" "$OFF" "$1"; }
step() { printf '\n%s%s%s\n' "$BOLD" "$1" "$OFF"; }

NEED_SUDO=()      # commands the user will have to run themselves
FAILED=0

# ---------------------------------------------------------------- python ---

step "Python"

PY=""
FIRST_PY3=""
for candidate in python3 python; do
    command -v "$candidate" >/dev/null 2>&1 || continue
    [ -n "$FIRST_PY3" ] || FIRST_PY3="$(command -v "$candidate")"
    if "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)' 2>/dev/null; then
        PY="$(command -v "$candidate")"
        break
    fi
done

if [ -n "$PY" ]; then
    ok "$("$PY" -V 2>&1) at $PY"
    # Say so when the first `python3` on PATH is not the one that passed. Otherwise the
    # check would certify an interpreter the user is not going to run: `python3 driver.py`
    # resolves to the old one, fails on `X | None` annotations, and the installer's
    # "ready" turns out to have been about a different program.
    if [ -n "$FIRST_PY3" ] && [ "$FIRST_PY3" != "$PY" ]; then
        warn "but 'python3' on PATH is $FIRST_PY3 ($("$FIRST_PY3" -V 2>&1)), which is too old"
        warn "put the newer one first, or run the driver as: $PY driver.py"
    fi
else
    bad "no python3 >= 3.12 on PATH -- required by pyproject.toml"
    if [ -n "$FIRST_PY3" ]; then
        warn "'python3' resolves to $FIRST_PY3 ($("$FIRST_PY3" -V 2>&1))"
    fi
    case "$(uname -s)" in
        Linux) NEED_SUDO+=("apt-get install -y python3") ;;
        Darwin) NEED_SUDO+=("brew install python3") ;;
    esac
    FAILED=1
fi

# ------------------------------------------------------------------ git ---

step "git"
if command -v git >/dev/null 2>&1; then
    ok "$(git --version)"
else
    bad "git not found -- every checkpoint is a git commit, so runs cannot record state"
    case "$(uname -s)" in
        Linux) NEED_SUDO+=("apt-get install -y git") ;;
        Darwin) NEED_SUDO+=("brew install git") ;;
    esac
    FAILED=1
fi

# ------------------------------------------------------------ bubblewrap ---

step "bubblewrap (the sandbox)"

# `HG_BWRAP` lets a caller point at a specific binary -- useful when bwrap is installed
# somewhere unusual, and necessary for testing this script's failure paths without
# uninstalling anything.
#
# When it is set it is authoritative: a bad value is an error, not a reason to fall back
# to `PATH`. Falling back would mean the installer quietly checking a *different*
# bubblewrap than the one it was told to use, and then reporting on a program that had
# nothing to do with the failure.
have_bwrap() {
    if [ -n "${HG_BWRAP:-}" ]; then
        [ -x "${HG_BWRAP}" ]
    else
        command -v bwrap >/dev/null 2>&1
    fi
}
bwrap_bin() {
    if [ -n "${HG_BWRAP:-}" ]; then
        printf '%s' "$HG_BWRAP"
    else
        command -v bwrap
    fi
}

if [ -n "${HG_BWRAP:-}" ] && [ ! -x "${HG_BWRAP}" ]; then
    bad "HG_BWRAP=${HG_BWRAP} is not an executable"
    warn "unset it to use PATH, or point it at a real bubblewrap"
    exit 2
fi

# How to install it here, for the report at the end. Kept in one place so every path
# that fails to get bwrap can name the fix -- a diagnostic that does not say what to
# do next is only half a diagnostic.
bwrap_fix() {
    if command -v apt-get >/dev/null 2>&1; then
        NEED_SUDO+=("apt-get install -y bubblewrap")
    elif command -v dnf >/dev/null 2>&1; then
        NEED_SUDO+=("dnf install -y bubblewrap")
    elif command -v pacman >/dev/null 2>&1; then
        NEED_SUDO+=("pacman -S --noconfirm bubblewrap")
    elif command -v brew >/dev/null 2>&1; then
        NEED_SUDO=("brew install bubblewrap")
    else
        NEED_SUDO+=("install bubblewrap from your package manager")
    fi
}

if have_bwrap; then
    ok "bwrap $("$(bwrap_bin)" --version 2>/dev/null | awk '{print $2}') at $(bwrap_bin)"
elif [ "$CHECK_ONLY" = 1 ]; then
    bad "bwrap not found (--check: not installing)"
    warn "without it the driver refuses to start; --no-sandbox would let a harness"
    warn "read the driver and .env"
    bwrap_fix
    FAILED=1
elif command -v apt-get >/dev/null 2>&1; then
    warn "bwrap not found; trying apt-get"
    if [ "$ASSUME_YES" = 0 ] && [ -t 0 ]; then
        printf '  install bubblewrap with apt-get? [y/N] '
        read -r reply || reply=""
        case "$reply" in [yY]*) ;; *) reply="" ;; esac
    elif [ "$ASSUME_YES" = 0 ]; then
        # No terminal to ask on, and `--yes` is how a caller says "go ahead". Guessing
        # would mean a script silently invoking apt-get, so say what to do instead.
        warn "not a terminal, so nothing was installed; re-run with --yes to allow it"
        reply=""
    else
        reply=y
    fi
    if [ -z "${reply:-}" ]; then
        bwrap_fix
        FAILED=1
    elif sudo -n true 2>/dev/null; then
        if sudo apt-get install -y bubblewrap; then
            ok "installed"
        else
            bad "apt-get failed"
            bwrap_fix
            FAILED=1
        fi
    else
        warn "sudo needs a password, which this script will not ask for"
        bwrap_fix
        FAILED=1
    fi
else
    bad "bwrap not found and no apt-get here"
    bwrap_fix
    FAILED=1
fi

# --------------------------------------------------------------- verify ---

step "Sandbox self-check"

if [ -z "$PY" ]; then
    bad "skipped: no usable python3"
    FAILED=1
elif ! have_bwrap; then
    bad "skipped: bwrap is not installed"
else
    # The platform's own check, not a re-implementation of it: this asks bwrap to
    # build the namespace the driver will build, then looks for the platform from
    # inside. Capture its status separately from earlier prerequisite failures.
    probe_failed=0
    detail="$("$PY" - <<'PY' 2>&1
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
sys.path.insert(0, ".")
try:
    import eval.containers.sandbox as sandbox
except Exception as exc:
    print(f"could not import the platform's sandbox module: {exc}")
    raise SystemExit(1)
# A fresh checkout has no experiment work directory yet. Probe the sandbox with
# a disposable directory instead of requiring or creating a permanent work root.
with TemporaryDirectory(prefix="hg-install-check-") as work:
    report = sandbox.self_check(Path(".").resolve(), Path(work).resolve())
print(report["detail"])
raise SystemExit(0 if report["ok"] else 1)
PY
)" || { probe_failed=1; FAILED=1; }

    if [ "$probe_failed" = 0 ]; then
        ok "$detail"
    else
        bad "$detail"
        printf '\n'
        warn "sandbox self-check failed; see the detail above."
        warn "For namespace permission failures, investigate kernel, container, or LSM policy."
        warn "Do not change system security settings without understanding the failure."
        warn "you can still run with --no-sandbox, but the harness can then read"
        warn "the driver and .env, and only the hash check stands in its way."
    fi
fi

# ---------------------------------------------------------------- report ---

step "Summary"

if [ "$FAILED" = 0 ]; then
    if [[ -n $CONSOLE_PORT ]]; then
        # Inspect the venv, not the current directory's importable source tree.
        # Reinstall if the checkout or its packaging configuration changed.
        if [[ -x $VIRTUAL_ENV/bin/harnessgrad ]] && python -I - <<'PY'
import json
import sys
from importlib import metadata, util
from pathlib import Path
try:
    dist = metadata.distribution("harnessgrad")
    record = next(f.locate() for f in dist.files or () if f.name == "direct_url.json")
    source = json.loads(record.read_text())
    driver = util.find_spec("driver")
    current = (source.get("dir_info", {}).get("editable") is True
               and source.get("url") == Path.cwd().as_uri()
               and driver and driver.origin == str(Path.cwd() / "driver.py")
               and record.stat().st_mtime_ns >= Path("pyproject.toml").stat().st_mtime_ns)
except (metadata.PackageNotFoundError, StopIteration, OSError, ValueError, AttributeError):
    current = False
sys.exit(0 if current else 1)
PY
        then
            ok "Reusing HarnessGrad from $ROOT"
        else
            uv pip install --python "$VIRTUAL_ENV/bin/python" -e . || exit 1
        fi
        python tools/configure_harness.py --harness base_harness/loop --fetch || exit 1
        echo 'For Python commands in another terminal, run: source ~/.venvs/harnessgrad-console/bin/activate'
        exec python -m console.quickstart --port "$CONSOLE_PORT"
    fi
    printf '  %sready.%s Platform checks passed. Loop dependencies are prepared separately.\n\n' "$GREEN$BOLD" "$OFF"
    printf '  To prepare Loop and start the local Console with uv (may download dependencies):\n\n'
    printf '      ./install.sh --console\n\n'
    printf '  For a CLI-only mock demo, follow docs/getting-started.md with Python 3.12.\n\n'
    exit 0
fi

printf '  %snot ready.%s\n' "$RED$BOLD" "$OFF"
if [ "${#NEED_SUDO[@]}" -gt 0 ]; then
    printf '\n  run these yourself, then re-run this script:\n\n'
    for cmd in "${NEED_SUDO[@]}"; do
        printf '      sudo %s\n' "$cmd"
    done
fi
printf '\n'
exit 1
