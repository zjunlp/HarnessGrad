"""Start a private local Console from a checkout. No downloads or runs."""
from __future__ import annotations

import os
from pathlib import Path
import sys


def configure() -> None:
    """Use one stable local budget across sessions. Respect operator overrides."""
    state = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    root = state / "harnessgrad"
    platform = Path(os.environ.get("HG_CONSOLE_PLATFORM") or Path(__file__).resolve().parents[1])
    for key, name in (("HG_CONSOLE_STATE_ROOT", "console"),
                      ("HG_CONSOLE_RUNS", "runs"),
                      ("HG_CONSOLE_BUDGET_DIR", "budget")):
        if key in os.environ:
            continue
        path = root / name
        if not path.is_absolute() or path.resolve().is_relative_to(platform.resolve()):
            raise SystemExit(f"Set {key} to an absolute directory outside the checkout.")
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
            raise SystemExit(f"Choose a private directory for {key}. Existing permissions were left intact.")
        os.environ[key] = str(path)
    print("Local Console budget", os.environ["HG_CONSOLE_BUDGET_DIR"],
          "capacity", os.environ.get("HG_CONSOLE_BUDGET_CAPACITY", "1"), flush=True)


def main() -> int:
    if not sys.platform.startswith("linux"):
        raise SystemExit("Run the local Console on Linux with bubblewrap (for example, WSL 2).")
    show_help = bool({"--help", "-h"}.intersection(sys.argv))
    if not show_help:
        configure()
    # The server reads the deployment paths at import time.
    from console import server
    if not show_help:
        code, info = server.loop_runtime_preflight()
        if info.get("warning") == "loop-runtime-unprepared":
            from harnessgrad.execution.python_runtime import python_harness_runtime as runtime
            try:
                runtime.prepare(server.BASE_HARNESS, build=True, allow_downloads=False)
            except runtime.RuntimeUnavailable:
                # Keep imported Harnesses available without admitting a broken Loop.
                server.REQUIRE_PREPARED_LOOP = True
                code = 400
        if code != 200:
            print("Loop needs a prepared runtime. Check uv and Python first. "
                  "For an online install from the checkout, run "
                  "python tools/configure_harness.py --harness base_harness/loop --fetch",
                  file=sys.stderr)
    return server.main()


if __name__ == "__main__":
    raise SystemExit(main())
