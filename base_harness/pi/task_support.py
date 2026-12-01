"""Shared one-shot execution and trace normalization for Pi-family CLIs."""

import argparse
from contextlib import suppress
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile


def submission_paths(task):
    spec = task.get("submission", {"kind": "text"})
    if spec == {"kind": "text"}:
        return []
    if not isinstance(spec, dict) or set(spec) != {"kind", "paths"} or spec["kind"] != "files":
        raise ValueError("Invalid public submission descriptor")
    paths = spec["paths"]
    if not isinstance(paths, list) or not paths or any(
        not isinstance(name, str) or not name.strip() or "\\" in name or ":" in name
        or any(part in ("", ".", "..") for part in name.split("/")) for name in paths
    ):
        raise ValueError("File submission paths must be nonempty paths relative to the workdir")
    return paths


def task_prompt(task, paths):
    if (public := task.get("cli_task")) is not None:
        if not isinstance(public, str) or not public.strip():
            raise ValueError("Invalid public CLI task")
        return public
    goal = task.get("goal") or task.get("instruction")
    if not isinstance(goal, str) or not goal.strip():
        raise ValueError("Task requires a nonempty goal or instruction")
    if task.get("inputs") is not None:
        goal += "\n\nTask inputs:\n" + json.dumps(task["inputs"], ensure_ascii=False)
    if paths:
        goal += "\n\nLeave these files in the working directory: " + json.dumps(paths, ensure_ascii=False)
    return goal


def _answer_stamp(path):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise ValueError("Unsafe answer.txt")
    if path.is_file():
        return path.stat().st_mtime_ns, path.read_bytes()
    return None


def submit(work, paths, before, final):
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
        raise ValueError("Harness produced no final answer or changed answer.txt")
    answer.write_text(final, encoding="utf-8")
    return {"submitted": True, "answer": final, "answer_source": "final_message"}


def _redact(value, key):
    if not key:
        return value
    if isinstance(value, str):
        return value.replace(key, "<redacted>")
    if isinstance(value, dict):
        return {name: _redact(item, key) for name, item in value.items()}
    if isinstance(value, list):
        return [_redact(item, key) for item in value]
    return value


def _text(content):
    return "".join(block["text"] for block in content
                   if block.get("type") == "text" and isinstance(block.get("text"), str))


def _provider_status(message):
    if message.get("stopReason") != "error":
        return None
    status = message.get("errorStatus")
    if status is None and isinstance(detail := message.get("errorMessage"), str):
        # Pi's OpenAI SDK puts the status at the start of the error message.
        # Oh My Pi emits the numeric status separately.
        match = re.match(r"([45][0-9]{2})(?=[\s:]|$)", detail)
        status = int(match[1]) if match else None
    return status if type(status) is int and 400 <= status <= 599 else None


class Trace:
    def __init__(self, record, model, terminal_event="agent_settled"):
        self.terminal_event = terminal_event
        self.record = record
        self.model = model
        self.calls = 0
        self.tokens = dict.fromkeys(("input", "output", "cacheRead", "cacheWrite"), 0)
        self.pending = {}
        self.final = ""
        self.reason = None
        self.provider_status = None
        self.settled = False

    def feed(self, event):
        kind = event.get("type")
        if kind == "message_end" and (message := event["message"]).get("role") == "assistant":
            if (message.get("provider"), message.get("model")) != ("harnessgrad", self.model):
                raise ValueError("CLI reported a different provider or model")
            self.calls += 1
            self.final = _text(message.get("content", []))
            self.reason = message.get("stopReason")
            self.provider_status = _provider_status(message)
            self.record({"reply": self.final, "stop_reason": self.reason})
            usage = message.get("usage") or {}
            for field, total in self.tokens.items():
                value = usage.get(field)
                self.tokens[field] = (total + value if total is not None and usage.get("totalTokens")
                                      and type(value) is int and value >= 0 else None)
        elif kind == "tool_execution_start":
            self.pending[event["toolCallId"]] = event.get("args") or {}
        elif kind == "tool_execution_end":
            call_id = event["toolCallId"]
            if call_id not in self.pending:
                return
            args = self.pending.pop(call_id)
            tool, result = event["toolName"], event["result"]
            output = _text(result.get("content", []))
            details = result.get("details")
            if not isinstance(details, dict):
                details = {}
            code = details.get("exitCode")
            structured = result.get("structuredContent")
            if type(code) is not int and isinstance(structured, dict):
                code = structured.get("exit_code")
            self.record({"command": (args.get("command") or tool) if tool == "bash"
                                    else tool + " " + json.dumps(args, ensure_ascii=False),
                         "tool": tool, "tool_call_id": call_id, "tool_error": event.get("isError"),
                         "output": output[:8000], "observation": {
                             "kind": "shell" if tool == "bash" else "filesystem",
                             "returncode": code if type(code) is int else None,
                             "output_chars": len(output),
                             "truncated": len(output) > 8000 or bool(
                                 (details.get("truncation") or {}).get("truncated")),
                         }})
        elif kind == self.terminal_event:
            self.settled = not event.get("aborted") and event.get("isTerminal", True)

    def usage(self):
        tokens = self.tokens if self.calls else dict.fromkeys(self.tokens)
        # The CLI reports uncached input separately from cache reads and writes.
        prompt = (tokens["input"], tokens["cacheRead"], tokens["cacheWrite"])
        return {"calls": self.calls,
                "input_tokens": sum(prompt) if all(value is not None for value in prompt) else None,
                "uncached_input_tokens": tokens["input"], "output_tokens": tokens["output"],
                "cached_input_tokens": tokens["cacheRead"], "cache_write_input_tokens": tokens["cacheWrite"]}


def _timeout(env, key):
    limit = float(env.get(key, "780"))
    deadline = float(env.get("HG_AGENT_DEADLINE_S") or (limit + 5))
    if not all(math.isfinite(value) and value > 0 for value in (limit, deadline)):
        raise ValueError("CLI timeout and deadline must be finite and positive")
    return min(limit, deadline - min(5, deadline / 5))


def run(task, work, *, name, harness, resolve, configure, cli_args, timeout_key, terminal_event):
    work = work.resolve()
    work.mkdir(parents=True, exist_ok=True)
    parent = os.environ
    mocked = parent.get("HG_AGENT_BACKEND") == "mock"
    model, endpoint, key = (parent.get(field) for field in
                            ("HG_AGENT_MODEL", "HG_AGENT_BASE_URL", "HG_AGENT_API_KEY"))
    diagnostic_key = None if parent.get("HG_AGENT_PUBLIC_CREDENTIAL") == "1" else key
    with (work / "trace.jsonl").open("w", encoding="utf-8", buffering=1) as trace:
        def record(row):
            trace.write(json.dumps(_redact(row, diagnostic_key), ensure_ascii=False) + "\n")

        stream = Trace(record, model, terminal_event)
        try:
            paths = submission_paths(task)
            prompt = task_prompt(task, paths)
            timeout = _timeout(parent, timeout_key)
            binding = resolve(harness, {})
            if not model or not endpoint or not key:
                raise ValueError("CLI harness needs HG_AGENT_MODEL, HG_AGENT_BASE_URL and HG_AGENT_API_KEY")
            before = None if paths else _answer_stamp(work / "answer.txt")
            with tempfile.TemporaryDirectory(prefix="hg-pi-task-") as directory:
                home = Path(directory)
                configure(home, model, endpoint, parent)
                env = {"PATH": parent.get("PATH", os.defpath), "HOME": str(home), "TMPDIR": str(home),
                       "PI_CODING_AGENT_DIR": str(home), "HG_AGENT_API_KEY": key}
                record({"harness_identity": {"harness": name, "agent_backend": "mock" if mocked else "openai",
                                              "agent_model": model, "agent_base_url": endpoint,
                                              "cli_version": binding["version"]},
                        "task_id": task.get("task_id")})
                argv = [*binding["argv"], *cli_args(model)]
                with subprocess.Popen(argv, cwd=work, env=env, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                      encoding="utf-8", errors="replace", start_new_session=True) as process:
                    timed_out = False
                    try:
                        stdout, stderr = process.communicate(prompt, timeout=timeout)
                    except subprocess.TimeoutExpired:
                        timed_out = True
                        # The CLI handles SIGTERM and its detached shell processes. The
                        # runner's PID namespace covers a forced shutdown as well.
                        process.terminate()
                        try:
                            stdout, stderr = process.communicate(timeout=1)
                        except subprocess.TimeoutExpired:
                            with suppress(ProcessLookupError):
                                os.killpg(process.pid, signal.SIGKILL)
                            stdout, stderr = process.communicate()
                lines = stdout.split("\n")
                for line in (lines[:-1] if timed_out else lines):
                    if line.strip():
                        stream.feed(json.loads(line))
                if stream.provider_status is not None:
                    print(f"Model provider failure: HTTP {stream.provider_status}", file=sys.stderr)
                    record({"error": "CLI model request failed", "http_status": stream.provider_status})
                    return 1
                if timed_out:
                    raise ValueError("CLI exceeded the task deadline")
                if process.returncode:
                    detail = _redact(stderr, diagnostic_key).strip()[-1000:]
                    raise ValueError(f"CLI failed with exit code {process.returncode}: {detail}")
                if not stream.settled or stream.pending or stream.reason != "stop":
                    raise ValueError("CLI did not finish a successful turn")
                record(submit(work, paths, before, stream.final))
                return 0
        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as exc:
            record({"error": str(exc)})
            return 1
        finally:
            record({"usage": stream.usage()})


def main(run_task):
    parser = argparse.ArgumentParser()
    parser.add_argument("--task", required=True, type=Path)
    parser.add_argument("--workdir", required=True, type=Path)
    args = parser.parse_args()
    return run_task(json.loads(args.task.read_text(encoding="utf-8")), args.workdir)
