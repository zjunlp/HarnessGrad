"""Isolated commands for checking an external installation before publication."""
from __future__ import annotations

from collections.abc import Iterable
from pathlib import Path
import sys

from eval.containers import sandbox
from harnessgrad.paths import main_checkout

ROOT = Path(__file__).resolve().parents[2]


def probe_command(argv: list[str], *, work: Path, task: Path, env: dict[str, str],
                  runtime_paths: Iterable[str | Path]) -> list[str]:
    """CLI probes need only the selected runtime, even when launched from a checkout venv."""
    paths = tuple(map(Path, runtime_paths))
    entry = Path(argv[0])
    # A venv executable can reach its declared base via an intermediate alias
    # outside both directories. Let bwrap restore those links, never a new target.
    if entry.is_absolute() and entry.is_symlink() and any(entry.is_relative_to(path) for path in paths):
        target = entry.resolve(strict=True)
        if any(target.is_relative_to(path.resolve()) for path in paths):
            paths += (entry,)
    return sandbox.command(argv, platform=ROOT, work_root=work, repo=work, task_dir=task,
                           env=env, network="none", platform_interpreter=False,
                           runtime_paths=paths)


def stdlib_python() -> tuple[list[str], tuple[Path, ...]]:
    """Run trusted installation checks with the launcher's base Python and standard library."""
    executable = Path(getattr(sys, "_base_executable", None) or sys.executable).resolve(strict=True)
    roots = tuple(dict.fromkeys(Path(path).resolve(strict=True)
                                for path in (sys.base_prefix, sys.base_exec_prefix)))
    if not any(executable.is_relative_to(root) for root in roots):
        raise sandbox.SandboxUnavailable("Base Python executable is outside its interpreter prefixes")
    # The sandbox already supplies system prefixes such as /usr.
    external = tuple(root for root in roots if not any(root.is_relative_to(path) for path in sandbox.RUNTIME))
    protected = (ROOT, main_checkout(ROOT), Path("/tmp"))
    for root in external:
        if (not root.is_dir() or Path.home().resolve().is_relative_to(root)
                or sandbox.shared_temporary_root(root)
                or any(root.is_relative_to(path) or path.is_relative_to(root) for path in protected)):
            raise sandbox.SandboxUnavailable(f"Installation check needs a dedicated external Python prefix: {root}")
    # Skip site initialization and exclude the task directory from module lookup.
    return [str(executable), "-I", "-S", "-B"], external
