#!/usr/bin/env python3
"""Run a file-environment task via Hermes Agent's headless CLI."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import hermes_runtime


def _task_prompt(task):
    spec = task.get("submission", {"kind": "text"})
    paths = []
    if spec != {"kind": "text"}:
        if not isinstance(spec, dict) or set(spec) != {"kind", "paths"} or spec["kind"] != "files":
            raise ValueError("Invalid public submission descriptor")
        paths = spec["paths"]
        if not isinstance(paths, list) or not paths or any(
            not isinstance(name, str) or not name.strip() or "\\" in name or ":" in name
            or any(part in ("", ".", "..") for part in name.split("/")) for name in paths
        ):
            raise ValueError("File submission paths must be relative to the workdir")
    prompt = task.get("cli_task")
    if prompt is None:
        prompt = task.get("goal") or task.get("instruction")
        if isinstance(prompt, str) and prompt.strip():
            if task.get("inputs") is not None:
                prompt += "\n\nTask inputs:\n" + json.dumps(task["inputs"], ensure_ascii=False)
            if paths:
                prompt += "\n\nLeave these files in the working directory: " + json.dumps(paths)
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("Task requires a nonempty public prompt")
    return prompt, paths


def _answer_stamp(path):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError("Unsafe answer.txt")
    return (path.stat().st_mtime_ns, path.read_bytes()) if path.is_file() else None


def _submit(work, paths, before, final):
    if paths:
        for name in paths:
            path = work / name
            if path.resolve() != path or not path.is_file():
                raise ValueError(f"Missing or unsafe submission file: {name}")
        return {"submitted": True, "answer": "", "answer_source": "files", "submitted_files": paths}
    answer = work / "answer.txt"
    current = _answer_stamp(answer)
    if current and current != before and current[1].strip():
        return {"submitted": True, "answer": current[1].decode("utf-8"), "answer_source": "artifact"}
    if not final.strip():
        raise ValueError("Hermes produced no final answer or changed answer.txt")
    answer.write_text(final, encoding="utf-8")
    return {"submitted": True, "answer": final, "answer_source": "final_message"}


def _read_stream(output, model, record, *, partial=False):
    initialized, terminal, pending = False, None, {}
    text_parts = []
    lines = output.split("\n")
    for line in (lines[:-1] if partial else lines):
        if not line.strip():
            continue
        event = json.loads(line)
        kind = event["type"]
        if kind == "system" and event.get("subtype") == "init":
            if initialized or event.get("model") != model:
                raise ValueError("Hermes init did not identify the selected model")
            initialized = True
        elif kind == "text":
            text_parts.append(event["text"])
        elif kind == "tool_use":
            # A tool call closes the preceding commentary. The terminal result
            # supplies the final reply, including any streamed text after the last tool.
            if text_parts:
                text = "".join(text_parts)
                if text.strip():
                    record({"reply": text, "hermes_interim": True})
                text_parts.clear()
            pending[event.get("tool_call_id") or event["name"]] = event.get("input") or {}
        elif kind == "tool_result":
            tool, output = event["name"], event["output"]
            call_id = event.get("tool_call_id")
            args = pending.pop(call_id or tool, {})
            command = args.get("command") if tool == "terminal" else None
            try:
                result = json.loads(output)
            except ValueError:
                result = None
            code = result.get("exit_code") if isinstance(result, dict) else None
            record({"command": command or tool + " " + json.dumps(args, ensure_ascii=False),
                    "tool": tool, "tool_call_id": call_id, "tool_error": event.get("is_error"),
                    "output": output[:8000], "observation": {
                        "kind": "shell" if tool == "terminal" else "filesystem",
                        "returncode": code if type(code) is int else None,
                        "output_chars": len(output), "truncated": len(output) > 8000,
                    }})
        elif kind == "result":
            if terminal is not None:
                raise ValueError("Hermes sent more than one terminal result")
            terminal = event
    if partial:
        return terminal if initialized else None
    if not initialized or terminal is None or pending:
        raise ValueError("Hermes stream did not finish with a complete result")
    return terminal


def _usage(report):
    values = {"calls": "api_calls", "input_tokens": "input_tokens", "output_tokens": "output_tokens",
              "cached_input_tokens": "cache_read_tokens", "cache_write_input_tokens": "cache_write_tokens"}
    return {name: value if type(value := report.get(field)) is int and value >= 0 else None
            for name, field in values.items()}


def _report_provider_error(detail, record):
    if isinstance(detail, str) and (match := re.match(r"HTTP ([45][0-9]{2})(?:[:\s]|$)", detail)):
        status = int(match[1])
        print(f"Model provider failure: HTTP {status}", file=sys.stderr)
        record({"error": "Hermes model request failed", "http_status": status, "stop_reason": "error"})
        return True
    return False


def _timeout():
    limit = float(os.environ.get("HG_AGENT_HERMES_TIMEOUT_S", "780"))
    deadline = float(os.environ.get("HG_AGENT_DEADLINE_S") or (limit + 5))
    if not all(math.isfinite(value) and value > 0 for value in (limit, deadline)):
        raise ValueError("Hermes timeout and deadline must be finite and positive")
    return min(limit, deadline - min(5, deadline / 5))


def _redact(value, key):
    if isinstance(value, dict):
        return {name: _redact(item, key) for name, item in value.items()}
    if isinstance(value, list):
        return [_redact(item, key) for item in value]
    return value.replace(key, "<redacted>") if isinstance(value, str) else value


def run(task, work):
    work = work.resolve()
    work.mkdir(parents=True, exist_ok=True)
    model, endpoint, key = (os.environ.get(f"HG_AGENT_{name}") for name in ("MODEL", "BASE_URL", "API_KEY"))
    diagnostic_key = None if os.environ.get("HG_AGENT_PUBLIC_CREDENTIAL") == "1" else key
    mocked = os.environ.get("HG_AGENT_BACKEND") == "mock"
    report = {}
    with (work / "trace.jsonl").open("w", encoding="utf-8", buffering=1) as trace:
        def record(row):
            if diagnostic_key:
                row = _redact(row, diagnostic_key)
            trace.write(json.dumps(row, ensure_ascii=False) + "\n")

        try:
            prompt, paths = _task_prompt(task)
            launcher, version = hermes_runtime.launch(Path(__file__).resolve().parent, sys.executable)
            if not (model and endpoint and key):
                raise ValueError("Hermes requires HG_AGENT_MODEL, HG_AGENT_BASE_URL and HG_AGENT_API_KEY")
            before = None if paths else _answer_stamp(work / "answer.txt")
            # The gateway can still be closing its home as the task process exits.
            with tempfile.TemporaryDirectory(prefix="hg-hermes-task-", ignore_cleanup_errors=True) as home:
                ledger = Path(home) / "usage.json"
                env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": home,
                       "HERMES_HOME": str(Path(home) / ".hermes"), "TMPDIR": home,
                       "PYTHONDONTWRITEBYTECODE": "1", "TERM": "dumb", "NO_COLOR": "1",
                       "OPENAI_API_KEY": key, "OPENAI_BASE_URL": endpoint}
                record({"harness_identity": {"harness": "hermes-agent",
                                              "agent_backend": "mock" if mocked else "openai",
                                              "agent_model": model, "agent_base_url": endpoint,
                                              "cli_version": version},
                        "task_id": task.get("task_id")})
                argv = [*launcher, "--usage-file", str(ledger), "chat", "--query-file", "-",
                        "--format", "stream-json", "--safe-mode", "--toolsets", "terminal,file",
                        "--max-turns", "8", "--provider", "custom", "--base-url", endpoint, "--model", model]
                try:
                    result = subprocess.run(argv, cwd=work, env=env, input=prompt, capture_output=True,
                                            text=True, encoding="utf-8", errors="replace", timeout=_timeout())
                except subprocess.TimeoutExpired as exc:
                    if ledger.is_file():
                        report = json.loads(ledger.read_text(encoding="utf-8"))
                    output = (exc.stdout or b"").decode("utf-8", "replace")
                    terminal = _read_stream(output, model, record, partial=True) or {}
                    if _report_provider_error(terminal.get("error") or report.get("failure"), record):
                        return 1
                    raise
                if ledger.is_file():
                    report = json.loads(ledger.read_text(encoding="utf-8"))
                terminal = _read_stream(result.stdout, model, record)
                if result.returncode or terminal["exit_code"] != 0 or report.get("failed"):
                    detail = terminal.get("error") or report.get("failure")
                    if _report_provider_error(detail, record):
                        return 1
                    record({"reply": terminal["text"], "stop_reason": "error"})
                    detail = detail or result.stderr.strip()[-1000:]
                    raise ValueError(f"Hermes failed with exit code {result.returncode}: {detail}")
                record({"reply": terminal["text"], "stop_reason": "stop"})
                if _usage(report)["calls"] is None:
                    raise ValueError("Hermes did not report its model call count")
                record(_submit(work, paths, before, terminal["text"]))
                return 0
        except subprocess.TimeoutExpired:
            record({"error": "Hermes exceeded the task deadline"})
        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
            record({"error": str(exc)})
        finally:
            record({"usage": _usage(report)})
    return 1


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--task", required=True, type=Path)
    parser.add_argument("--workdir", required=True, type=Path)
    args = parser.parse_args()
    return run(json.loads(args.task.read_text(encoding="utf-8")), args.workdir)


if __name__ == "__main__":
    raise SystemExit(main())
