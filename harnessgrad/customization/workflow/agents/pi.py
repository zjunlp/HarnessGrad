"""Pi's role-local RPC client for the customization workflow."""
from __future__ import annotations

from contextlib import ExitStack, suppress
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import signal
import subprocess
import tempfile
import threading
import time

from .workspace import AGENT_CONFIGURATION, GATEWAY_URL, SESSIONS, sandbox_command


PI_EXECUTABLE_ENV = "HG_CUSTOMIZATION_PI_BIN"
_SESSION_ID = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?\Z")
# Limit administrative control waits independently of how long a role may work.
_CONTROL_TIMEOUT = 10.0
_SHUTDOWN_GRACE = 2.0
_POLL_INTERVAL = 0.1


class PiError(RuntimeError):
    """Pi was unavailable or could not run the requested session."""


def resolve_executable(env=None) -> Path:
    env = os.environ if env is None else env
    configured = env.get(PI_EXECUTABLE_ENV, "").strip()
    if configured:
        path = Path(configured).expanduser()
        if not path.is_absolute():
            raise PiError(f"{PI_EXECUTABLE_ENV} must be an absolute executable path")
    else:
        found = shutil.which("pi", path=env.get("PATH", os.environ.get("PATH", os.defpath)))
        if found is None:
            raise PiError(f"Install the Pi CLI or set {PI_EXECUTABLE_ENV} to its executable path")
        path = Path(found)
    if not path.is_file() or not os.access(path, os.X_OK):
        raise PiError(f"The configured Pi executable cannot run: {path}")
    return path.resolve(strict=True)


def _write_json(path: Path, value):
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")


def _redact(value, token):
    if isinstance(value, str):
        return value.replace(token, "[redacted]")
    if isinstance(value, dict):
        return {key: _redact(item, token) for key, item in value.items()}
    if isinstance(value, list):
        return [_redact(item, token) for item in value]
    return value


class PiSession:
    """Run a role with one persistent Pi session and a role-scoped host socket.

    Event observers run on the stdout reader thread and must not call the
    blocking RPC methods.
    """

    def __init__(self, workspace: Path, *, session_id: str, endpoint: Path, token: str,
                 model: str, system_prompt: str, api="openai-completions",
                 readonly=None, executable=None, on_event=None, mcp=True,
                 runtime_directory=None, context_window=None, max_tokens=None, tools=None,
                 python_environment=None):
        if not _SESSION_ID.fullmatch(session_id):
            raise ValueError("Invalid Pi session identifier")
        if not token or not model:
            raise ValueError("A Pi role requires its model and a host gateway credential")
        if api not in {"openai-completions", "openai-responses"}:
            raise ValueError(f"Unsupported Pi host model protocol: {api}")
        self.workspace = Path(workspace).resolve()
        self.runtime_directory = Path(
            runtime_directory or (self.workspace.parent / f".{self.workspace.name}.pi")
        ).resolve()
        if self.runtime_directory.is_relative_to(self.workspace):
            raise ValueError("Pi session storage must be outside the writable role workspace")
        self.session_id = session_id
        self.endpoint = Path(endpoint).absolute()
        self.token = token
        self.model = model
        self.system_prompt = system_prompt
        self.api = api
        self.readonly = dict(readonly or {})
        self.executable = resolve_executable(
            {PI_EXECUTABLE_ENV: os.fspath(executable)} if executable is not None else None
        )
        self.on_event = on_event
        self.mcp = mcp
        self.context_window = context_window
        self.max_tokens = max_tokens
        self.tools = tuple(tools) if tools is not None else ("read", "bash", "edit", "write")
        self.python_environment = python_environment
        self._condition = threading.Condition()
        self._write_lock = threading.Lock()
        self._stop_lock = threading.Lock()
        self._process_lock = threading.Lock()
        self._stop_readers = threading.Event()
        self._sequence = 0
        self._responses = {}
        self._pending = set()
        self._settled = None
        self._last_assistant = None
        self._active = False
        self._aborted = False
        self._failure = None
        self._configuration = None
        self._process = None
        self._stderr = bytearray()
        self._readers = []

    def _launch_arguments(self, config):
        entry = {"id": self.model}
        if self.context_window is not None:
            entry["contextWindow"] = self.context_window
        if self.max_tokens is not None:
            entry["maxTokens"] = self.max_tokens
        _write_json(config / "models.json", {"providers": {"harnessgrad": {
            "baseUrl": f"{GATEWAY_URL}/v1",
            "api": self.api,
            "apiKey": self.token,
            "authHeader": True,
            "models": [entry],
        }}})
        _write_json(config / "settings.json", {
            "defaultProvider": "harnessgrad",
            "defaultModel": self.model,
            "cacheWarming": "off",
        })
        (config / "role.md").write_text(self.system_prompt, encoding="utf-8")
        args = [
            "--mode", "rpc", "--agent-dir", AGENT_CONFIGURATION, "--session-dir", SESSIONS,
            "--session-id", self.session_id, "--provider", "harnessgrad", "--model", self.model,
            "--append-system-prompt", f"{AGENT_CONFIGURATION}/role.md",
            "--offline", "--no-approve", "--no-context-files", "--no-extensions",
            "--no-skills", "--no-prompt-templates", "--no-themes",
        ]
        tools = (*self.tools, "mcp__harnessgrad__*") if self.mcp else self.tools
        if tools:
            args.extend(("--tools", ",".join(tools)))
        else:
            args.append("--no-builtin-tools")
        if self.mcp:
            _write_json(config / "mcp.json", {"mcpServers": {"harnessgrad": {
                "type": "streamable-http",
                "url": f"{GATEWAY_URL}/mcp",
                "headers": {"Authorization": f"Bearer {self.token}"},
                "exposure": "direct",
            }}})
            args.extend(("--extension", "builtin:mcp"))
        else:
            args.append("--no-mcp")
        return args

    def start(self):
        if self._process is not None:
            raise PiError("Pi session has already been started")
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.runtime_directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._configuration = tempfile.TemporaryDirectory(prefix="harnessgrad-pi-")
        config = Path(self._configuration.name)
        try:
            argv = sandbox_command(
                executable=self.executable,
                workspace=self.workspace,
                configuration=config,
                sessions=self.runtime_directory,
                endpoint=self.endpoint,
                readonly=self.readonly,
                pi_arguments=self._launch_arguments(config),
                python_environment=self.python_environment,
            )
            self._process = subprocess.Popen(
                argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                start_new_session=True,
            )
            os.set_blocking(self._process.stdin.fileno(), False)
            self._readers = [
                threading.Thread(target=self._read_stdout, name="pi-rpc", daemon=True),
                threading.Thread(target=self._read_stderr, name="pi-diagnostics", daemon=True),
            ]
            for reader in self._readers:
                reader.start()
        except BaseException as exc:
            try:
                self._close(graceful=False)
            except Exception as cleanup_error:
                exc.add_note(f"Could not fully close the Pi session ({type(cleanup_error).__name__})")
            if isinstance(exc, (OSError, RuntimeError, ValueError)):
                raise self._error(f"Could not start an isolated Pi session: {exc}") from exc
            raise
        return self

    def __enter__(self):
        return self.start()

    def __exit__(self, exc_type, exc, traceback):
        try:
            self.close()
        except Exception as cleanup_error:
            if exc is None:
                raise
            exc.add_note(f"Could not fully close the Pi session ({type(cleanup_error).__name__})")

    def _read_chunks(self, stream):
        # These descriptors each have a single reader. The stop event lets
        # close release them even if an external writer has kept a pipe open.
        fd = stream.fileno()
        with selectors.DefaultSelector() as selector:
            selector.register(fd, selectors.EVENT_READ)
            while not self._stop_readers.is_set():
                if selector.select(_POLL_INTERVAL):
                    if self._stop_readers.is_set():
                        break
                    data = os.read(fd, 8192)
                    if not data:
                        break
                    yield data

    def _read_stderr(self):
        try:
            with self._process.stderr as stream:
                for data in self._read_chunks(stream):
                    with self._condition:
                        self._stderr.extend(data)
                        del self._stderr[:-8192]
        except (OSError, ValueError):
            pass

    def _event_line(self, line):
        event = json.loads(line)
        if not isinstance(event, dict):
            raise ValueError("Pi emitted a non-object RPC record")
        self._receive(event)

    def _read_stdout(self):
        try:
            pending = bytearray()
            with self._process.stdout as stream:
                for chunk in self._read_chunks(stream):
                    lines = chunk.split(b"\n")
                    pending.extend(lines[0])
                    if len(lines) > 1:
                        self._event_line(pending)
                        for line in lines[1:-1]:
                            self._event_line(line)
                        pending = bytearray(lines[-1])
            if pending and not self._stop_readers.is_set():
                self._event_line(pending)
        except (OSError, ValueError) as exc:
            with self._condition:
                self._failure = f"Invalid Pi RPC output ({type(exc).__name__})"
        except Exception as exc:
            with self._condition:
                self._failure = f"Could not record Pi activity ({type(exc).__name__})"
        finally:
            with self._condition:
                if not self._failure:
                    self._failure = "Pi closed its RPC connection"
                self._condition.notify_all()

    def _receive(self, event):
        kind = event.get("type")
        if kind == "response":
            request_id = event.get("id")
            with self._condition:
                if request_id in self._pending:
                    self._responses[request_id] = event
                    self._condition.notify_all()
            return
        public_event = _redact(event, self.token)
        if self.on_event:
            self.on_event(public_event)
        with self._condition:
            message = public_event.get("message")
            if kind == "message_end" and isinstance(message, dict) and message.get("role") == "assistant":
                self._last_assistant = message
            if kind == "agent_settled":
                self._settled = public_event
                self._active = False
            self._condition.notify_all()

    def _error(self, message):
        diagnostic = self._stderr.decode("utf-8", errors="replace").strip().replace(self.token, "[redacted]")
        if diagnostic:
            message = f"{message}: {diagnostic}"
        return PiError(message)

    def _send(self, data, end):
        if not self._write_lock.acquire(timeout=max(0, end - time.monotonic())):
            raise self._error("Pi is not accepting RPC requests")
        try:
            fd = self._process.stdin.fileno()
            pending = memoryview(data)
            with selectors.DefaultSelector() as selector:
                selector.register(fd, selectors.EVENT_WRITE)
                while pending:
                    remaining = end - time.monotonic()
                    if remaining <= 0 or not selector.select(remaining):
                        raise OSError("Pi did not read the RPC request")
                    try:
                        pending = pending[os.write(fd, pending):]
                    except BlockingIOError:
                        continue
        except (OSError, ValueError) as exc:
            # An incomplete JSONL frame cannot be followed by another request.
            self._kill()
            raise self._error("Could not send a request to Pi") from exc
        finally:
            self._write_lock.release()

    def _rpc(self, command, *, control_deadline=None, **payload):
        end = time.monotonic() + _CONTROL_TIMEOUT if control_deadline is None else control_deadline
        with self._condition:
            if self._process is None:
                raise PiError("Pi session is not running")
            if self._failure:
                raise self._error(self._failure)
            self._sequence += 1
            request = str(self._sequence)
            self._pending.add(request)
        try:
            data = json.dumps({"id": request, "type": command, **payload}, ensure_ascii=False).encode()
            self._send(data + b"\n", end)
            with self._condition:
                while request not in self._responses:
                    if self._failure:
                        raise self._error(self._failure)
                    remaining = end - time.monotonic()
                    if remaining <= 0:
                        raise self._error(f"Pi did not acknowledge {command}")
                    self._condition.wait(remaining)
                response = self._responses.pop(request)
            if response.get("success") is not True:
                detail = str(response.get("error") or "request rejected").replace(self.token, "[redacted]")
                raise self._error(f"Pi {command} failed: {detail}")
            return response.get("data")
        finally:
            with self._condition:
                self._pending.discard(request)
                self._responses.pop(request, None)

    def prompt(self, text):
        with self._condition:
            if self._active:
                raise PiError("Pi already has an active request")
            self._active = True
            self._aborted = False
            self._last_assistant = self._settled = None
        try:
            result = self._rpc("prompt", message=text)
        except BaseException:
            with self._condition:
                self._active = False
            raise
        if isinstance(result, dict) and result.get("disposition") == "handled":
            with self._condition:
                self._active = False
                self._settled = {"type": "agent_settled", "disposition": "handled"}
                self._condition.notify_all()

    def wait(self, cancelled=None):
        is_cancelled = cancelled if callable(cancelled) else getattr(cancelled, "is_set", None)
        while True:
            if is_cancelled and is_cancelled():
                self.abort()
                return None
            with self._condition:
                if self._aborted:
                    return None
                if self._settled is not None:
                    assistant = self._last_assistant or {}
                    if assistant.get("stopReason") == "error":
                        detail = assistant.get("errorMessage") or "provider or tool request failed"
                        raise self._error(f"Pi session failed: {detail}")
                    return self._settled
                if self._failure:
                    raise self._error(self._failure)
                if not self._active:
                    raise PiError("Pi has no active request to wait for")
                self._condition.wait(_POLL_INTERVAL if is_cancelled else None)

    def abort(self):
        with self._stop_lock:
            with self._condition:
                if self._aborted:
                    return
                self._aborted = True
                self._condition.notify_all()
            deadline = time.monotonic() + _SHUTDOWN_GRACE
            try:
                self._rpc("clear_queue", control_deadline=deadline)
                self._rpc("abort", control_deadline=deadline)
            except PiError:
                self._kill()

    def _kill(self, *, graceful=False):
        with self._process_lock:
            process = self._process
            if process is None or process.returncode is not None:
                return
            deadline = time.monotonic() + _SHUTDOWN_GRACE
            try:
                while True:
                    # Keep the group leader's PID reserved until the group is
                    # signalled, even if the leader exited ahead of its children.
                    exited = os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)
                    remaining = deadline - time.monotonic()
                    if not graceful or exited is not None or remaining <= 0:
                        break
                    time.sleep(min(_POLL_INTERVAL, remaining))
            except ChildProcessError:
                # Another reaper already took this child. Its PID is no
                # longer a safe identifier for signalling.
                return
            try:
                with suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=_SHUTDOWN_GRACE)
            except (PermissionError, subprocess.TimeoutExpired) as exc:
                raise self._error("Could not terminate the Pi process group") from exc

    def _finish_readers(self):
        process = self._process
        if process is None:
            return
        current = threading.current_thread()
        readers = [reader for reader in self._readers if reader.ident is not None and reader is not current]
        with ExitStack() as pipes:
            pipes.callback(process.stdout.close)
            pipes.callback(process.stderr.close)
            try:
                if process.returncode is not None:
                    deadline = time.monotonic() + _SHUTDOWN_GRACE
                    for reader in readers:
                        reader.join(max(0.0, deadline - time.monotonic()))
            finally:
                self._stop_readers.set()
                deadline = time.monotonic() + _SHUTDOWN_GRACE
                for reader in readers:
                    reader.join(max(0.0, deadline - time.monotonic()))

    def _close(self, *, graceful):
        with ExitStack() as cleanup:
            if self._configuration is not None:
                configuration, self._configuration = self._configuration, None
                cleanup.callback(configuration.cleanup)
            if self._process is None:
                return
            cleanup.callback(self._finish_readers)
            cleanup.callback(self._kill, graceful=graceful)
            cleanup.callback(self._close_stdin)
            if graceful and self._active:
                self.abort()

    def _close_stdin(self):
        with self._write_lock:
            self._process.stdin.close()

    def close(self):
        self._close(graceful=True)
