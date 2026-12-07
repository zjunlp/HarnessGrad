#!/usr/bin/env python3
"""Run Codex for a HarnessGrad task and record its output and trace.

Prepare a copy with tools/configure_codex_harness.py before sandbox execution.
Runtime overrides must match that prepared installation. The task model uses
HG_AGENT_API_KEY.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import stat
import subprocess
import tempfile


# An improve-harness experiment can set these in the candidate. None uses Codex defaults.
MODEL_OVERRIDES = {
    "model_context_window": None,
    "model_auto_compact_token_limit": None,
    "model_reasoning_effort": None,
}


def _runtime() -> dict:
    """Load the helper from this candidate, including when the platform is hidden."""
    root = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location("_task_codex_runtime", root / "codex_runtime.py")
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper.resolve(root, dict(os.environ))


def _codex_argv() -> list[str]:
    return _runtime()["argv"]


def _resources():
    root = Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location("_task_codex_resources", root / "resources.py")
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper


def command(workdir: Path, answer: Path, *, argv: list[str] | None = None,
            enable_hooks: bool = False) -> list[str]:
    argv = _codex_argv() if argv is None else argv
    return argv + ["exec", "--json", "--ephemeral", "--skip-git-repo-check",
                   *(["--dangerously-bypass-hook-trust"] if enable_hooks else []),
                   "--dangerously-bypass-approvals-and-sandbox", "-C", str(workdir),
                   "-o", str(answer), "-"]


# Name the native patch action in the platform's command field.
PATCH_ACTION = "apply_patch"


class CodexTrace:
    """Preserve native events and emit the turn and action records that HarnessGrad reads.

    The timeout path also collects the events available before termination.
    """

    def __init__(self, record):
        self.record = record
        self.turns = 0
        self.reply = ""
        self.delegated = False
        self.turn_failed = False

    def feed(self, stdout: str) -> None:
        for line in (stdout or "").splitlines():
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except ValueError:
                self.record({"codex_event_raw": line})
                continue
            self.record({"codex_event": event})
            if not isinstance(event, dict):
                continue
            kind, item = event.get("type"), event.get("item") or {}
            if kind in ("turn.failed", "turn.completed"):
                self.turn_failed = kind == "turn.failed"
            if (isinstance(item, dict) and item.get("type") in ("collab_tool_call", "collab_agent_tool_call")
                    and item.get("tool") in ("spawn_agent", "send_input", "resume_agent")):
                # The parent stream cannot establish total usage across child sessions.
                self.delegated = True
            if kind != "item.completed" or not isinstance(item, dict):
                if kind == "turn.completed" and isinstance(event.get("usage"), dict):
                    self.turns += 1
                    # The platform counts one reply as one model turn.
                    self.record({"reply": self.reply})
                    usage = {**event["usage"], "calls": self.turns}
                    if self.delegated:
                        usage = {**{key: None for key in event['usage']},
                                 'calls': self.turns, 'scope': 'subagent_usage_incomplete',
                                 'parent_thread': dict(event['usage'])}
                    self.record({"usage": usage})
                continue
            if item.get("type") == "agent_message":
                self.reply = str(item.get("text") or "")
            elif item.get("type") == "command_execution":
                self.record({
                    "command": str(item.get("command") or ""),
                    "observation": {
                        "kind": "shell",
                        "returncode": item.get("exit_code"),
                        "output_chars": len(str(item.get("aggregated_output") or "")),
                        "truncated": False,
                    },
                })
            elif item.get("type") == "file_change":
                changes = item.get("changes") or []
                self.record({
                    "command": PATCH_ACTION,
                    "observation": {
                        "kind": "filesystem",
                        # The native patch status is available in the preserved event.
                        "returncode": None,
                        "output_chars": len(json.dumps(changes, ensure_ascii=False)),
                        "truncated": False,
                    },
                })


def _answer_stamp(path: Path) -> bytes | None:
    """Read an output artifact and distinguish an absent file from an unreadable one."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError(f"{path.name} must be a regular file with one link")
        with os.fdopen(fd, "rb", closefd=False) as output:
            return output.read()
    finally:
        os.close(fd)


def submission_paths(task: dict) -> list[str] | None:
    """Read public file-delivery requirements. The platform validates their contents."""
    if "submission" not in task:
        return None
    spec = task["submission"]
    if spec == {"kind": "text"}:
        return None
    if not isinstance(spec, dict) or set(spec) != {"kind", "paths"} or spec["kind"] != "files":
        raise ValueError("Invalid public submission descriptor")
    paths = spec["paths"]
    if not isinstance(paths, list) or not paths:
        raise ValueError("File submission paths must be a nonempty list")
    for name in paths:
        if (not isinstance(name, str) or not name.strip() or "\\" in name or ":" in name
                or any(part in ("", ".", "..") for part in name.split("/"))):
            raise ValueError("File submission paths must be relative paths within the workdir")
    return paths


def file_submission(work: Path, task: dict) -> dict | None:
    paths = submission_paths(task)
    if paths is None:
        return None
    root = work.resolve()
    missing = []
    for name in paths:
        path = root / name
        if (not path.resolve().is_relative_to(root) or not path.is_file()
                or any(p.is_symlink() for p in (path, *path.parents) if p != root and root in p.parents)):
            missing.append(name)
    if missing:
        raise ValueError("Missing or unsafe submission files: " + ", ".join(missing))
    return {"submitted": True, "answer": "", "answer_source": "files", "submitted_files": paths}


def task_prompt(task: dict) -> str:
    public = task.get("cli_task")
    if public is None:
        goal = task.get("goal") or task.get("instruction")
        if not isinstance(goal, str) or not goal.strip():
            raise ValueError("task requires a non-empty goal")
        public = goal
        if task.get("inputs") is not None:
            public += "\n\nTask inputs:\n" + json.dumps(task["inputs"], ensure_ascii=False)
        paths = submission_paths(task)
        if paths is not None:
            public += "\n\nTask delivery:\nLeave these files in the working directory: " + json.dumps(paths, ensure_ascii=False)
    return ("Complete the following task in the current working directory. "
            "Use the available tools and follow the task's delivery and environment instructions.\n\n" + public)


def _activation_failed(workdir: Path, code: str, *, plugin: str | None = None) -> int:
    outcome = {"status": "failed", "code": code}
    if plugin is not None:
        outcome["plugin"] = plugin
    (workdir / "trace.jsonl").write_text(json.dumps({"codex_plugin_activation": outcome}) + "\n",
                                        encoding="utf-8")
    return 1


def run(task: dict, workdir: Path) -> int:
    workdir = workdir.resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    probe = task.get("plugin_activation_probe") is True
    try:
        selected = _runtime()
    except (OSError, ValueError, ImportError):
        return _activation_failed(workdir, "runtime_unavailable")
    answer = workdir / "answer.txt"
    paths = None if probe else submission_paths(task)
    # Read the starting contents to distinguish a new answer from a supplied file.
    before = _answer_stamp(answer) if paths is None and not probe else None
    prompt = None if probe else task_prompt(task)
    # Only task settings select the model, provider, and credentials.
    env = {k: v for k, v in os.environ.items()
           if not k.startswith(("HG_METHOD_", "HG_CUSTOMIZATION_", "HG_ENV_", "HG_JUDGE_", "OPENAI_", "CODEX_"))
           and k not in ("ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "NODE_OPTIONS", "NODE_PATH",
                         "LD_PRELOAD", "LD_AUDIT", "LD_LIBRARY_PATH")}
    env["PATH"] = os.pathsep.join(dict.fromkeys([*selected["path"],
                                               *env.get("PATH", os.defpath).split(os.pathsep)]))
    # Leave time to reap the process group and save its trace before the platform deadline.
    deadline = env.get("HG_AGENT_DEADLINE_S")
    if deadline:
        timeout = max(60.0, float(deadline) - float(env.get("HG_AGENT_STOP_MARGIN_S", "90")))
    else:
        timeout = float(env.get("HG_AGENT_CODEX_TIMEOUT_S", "780"))
    model = env.get("HG_AGENT_MODEL", "")
    with tempfile.TemporaryDirectory(prefix="hg-task-codex-") as home:
        # Private per-task config avoids importing the user's rules or conversation.
        env["CODEX_HOME"] = home
        env["HOME"] = home
        env["XDG_CONFIG_HOME"] = str(Path(home, ".config"))
        env["HARNESS_ROOT"] = home
        candidate = Path(__file__).resolve().parent
        native_home = Path(home)
        config = {"approval_policy": "never", "sandbox_mode": "danger-full-access",
                  "suppress_unstable_features_warning": True}
        config.update({key: value for key, value in MODEL_OVERRIDES.items() if value is not None})
        if model:
            config["model"] = model
        if env.get("HG_AGENT_BASE_URL"):
            config["model_provider"] = "task_endpoint"
            config["model_providers"] = {"task_endpoint": {
                "name": "task_endpoint", "base_url": env["HG_AGENT_BASE_URL"],
                "env_key": "HG_AGENT_API_KEY", "wire_api": "responses"}}
        try:
            resources = _resources()
            resource_identity = resources.stage(candidate, native_home)
            installed = resources.installed_plugin_receipts(candidate)
            effective = resources.configuration(
                native_home, config,
                plugin_servers=resources.installed_mcp_servers(candidate, native_home, receipts=installed),
                plugin_receipts=installed)
        except (OSError, ValueError, TypeError, KeyError, ImportError):
            return _activation_failed(workdir, "resource_preparation_failed")
        try:
            plugin_receipts = resources.activate_plugins(native_home, effective, selected['argv'], env)
        except resources.PluginPreparationError as exc:
            return _activation_failed(workdir, exc.code, plugin=exc.plugin)
        except (OSError, ValueError, TypeError, KeyError):
            return _activation_failed(workdir, "plugin_preparation_failed")
        resource_identity['effective_config_sha256'] = hashlib.sha256(Path(home, 'config.toml').read_bytes()).hexdigest()
        resource_identity['native_hook_trust_bypass'] = bool(effective.get('hooks') or plugin_receipts)
        with (workdir / "trace.jsonl").open("w", buffering=1) as trace, \
                (workdir / "codex.stderr.log").open("w") as errors:
            def record(value):
                trace.write(json.dumps(value, ensure_ascii=False) + "\n")
            record({"harness_identity": {"harness": "codex",
                    "agent_backend": "openai", "agent_model": model,
                    "codex_runtime": selected, "candidate_resources": resource_identity},
                    "task_id": task.get("task_id")})
            if plugin_receipts:
                record({'codex_plugin_preparation': plugin_receipts})
            record({'codex_plugin_activation': {'status': 'ready'}})
            if probe:
                answer.write_text("OK\n", encoding="utf-8")
                record({"submitted": True, "answer": "OK", "answer_source": "artifact"})
                return 0
            trace_events = CodexTrace(record)
            # Keep the CLI response separate from a task-written answer file.
            last_message = Path(home, "last-message.txt")
            proc = subprocess.Popen(command(workdir, last_message, argv=selected["argv"],
                                            enable_hooks=bool(effective.get('hooks') or plugin_receipts)), cwd=workdir, env=env,
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                    stderr=errors, text=True, errors="replace", start_new_session=True)
            try:
                stdout, _ = proc.communicate(prompt, timeout=timeout)
            except subprocess.TimeoutExpired:
                # Reap Codex and its extension processes together.
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                stdout, _ = proc.communicate()
                trace_events.feed(stdout)
                record({"error": "codex timed out", "timeout_s": timeout,
                        "deadline_s": float(deadline) if deadline else None})
                return 1
            trace_events.feed(stdout)
            if proc.returncode:
                record({"error": "codex failed", "exit_code": proc.returncode})
                return proc.returncode
            if paths is None and trace_events.turn_failed:
                record({"error": "codex turn failed", "exit_code": proc.returncode})
                return 1
            try:
                record(file_submission(workdir, task) or submitted(answer, before, last_message))
            except (OSError, ValueError) as exc:
                record({"error": str(exc), "exit_code": proc.returncode})
                return 1
    return 0


def submitted(answer: Path, before: bytes | None, last_message: Path) -> dict:
    """Prefer a fresh answer file and use the entire final message as a fallback."""
    current = _answer_stamp(answer)
    answer_text = (current or b"").decode("utf-8", "replace")
    if current != before and answer_text.strip():
        return {"submitted": True, "answer": answer_text, "answer_source": "artifact"}
    text = (_answer_stamp(last_message) or b"").decode("utf-8", "replace")
    if not text.strip():
        if answer_text.strip():
            raise ValueError("codex left the original answer file unchanged and produced no final message")
        return {"submitted": False, "submission_status": "missing"}
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    answer.write_text(text, encoding="utf-8")
    return {"submitted": True, "answer": text, "answer_source": "final_message"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--task", required=True, type=Path)
    parser.add_argument("--workdir", required=True, type=Path)
    args = parser.parse_args()
    return run(json.loads(args.task.read_text()), args.workdir)


if __name__ == "__main__":
    raise SystemExit(main())
