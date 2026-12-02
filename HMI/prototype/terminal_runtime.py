"""Local user's opt-in line terminal. No agent transport or MCP method can start it."""
import codecs
import errno
import hashlib
import hmac
import ipaddress
import os
from pathlib import Path
import secrets
import select
import signal
import subprocess
import sys
import threading
from uuid import UUID, uuid4

LIMIT = 65536
SHELL_LIMIT = 4


class TerminalError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


# Capture the tiny launcher with the running service. Re-reading a Python module
# inside a writable project would let a later project edit replace the launcher.
PTY_CHILD = """
import fcntl, os, sys, termios
slave = int(sys.argv[1])
fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
for target in (0, 1, 2):
    os.dup2(slave, target)
if slave > 2:
    os.close(slave)
os.execv("/bin/bash", ["bash", "--noprofile", "--norc", "--noediting", "-i"])
"""


class Terminal:
    def __init__(self, workspace):
        import pty
        self.id = str(uuid4())
        self.changed = threading.Condition()
        self.buffer, self.start = "", 0
        self.receipts = {}
        self.closed = False
        master, slave = pty.openpty()
        self.master = master
        os.set_blocking(master, False)
        # Avoid propagating provider tokens, tool injection hooks or shell startup
        # files. The shell otherwise has the authority of the local service user.
        env = {key: os.environ[key] for key in ("HOME", "PATH", "USER", "LOGNAME", "LANG") if key in os.environ}
        env.update(TERM="dumb", HISTFILE="/dev/null", PS1=r"\w $ ", PS2="> ", CLICOLOR="0", NO_COLOR="1")
        try:
            self.process = subprocess.Popen(
                [sys.executable, "-I", "-S", "-B", "-c", PTY_CHILD, str(slave)],
                cwd=workspace, env=env, pass_fds=(slave,), start_new_session=True,
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except BaseException:
            os.close(master)
            raise
        finally:
            os.close(slave)
        self.reader = threading.Thread(target=self._read, name="hmi-human-terminal", daemon=True)
        self.reader.start()

    def _append(self, text):
        with self.changed:
            self.buffer += text
            dropped = max(0, len(self.buffer) - LIMIT)
            if dropped:
                self.buffer = self.buffer[dropped:]
                self.start += dropped
            self.changed.notify_all()

    def _read(self):
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        try:
            while True:
                if not select.select([self.master], [], [], .2)[0]:
                    if self.process.poll() is not None:
                        break
                    continue
                try:
                    data = os.read(self.master, 16384)
                except BlockingIOError:
                    continue
                except OSError as exc:
                    if exc.errno in {errno.EIO, errno.EBADF}:
                        break
                    raise
                if not data:
                    break
                self._append(decoder.decode(data))
        finally:
            self._append(decoder.decode(b"", final=True))
            with self.changed:
                self.closed = True
                os.close(self.master)
                self.master = -1
                self.changed.notify_all()

    def status(self):
        return {"id": self.id, "running": not self.closed,
                "exit_code": self.process.poll()}

    def read(self, offset):
        if type(offset) is not int or not 0 <= offset <= 2**53 - 1:
            raise TerminalError(400, "输出位置无效。")
        with self.changed:
            end = self.start + len(self.buffer)
            if offset > end:
                raise TerminalError(409, "输出位置已经改变，请重新连接终端。")
            if offset == end and not self.closed:
                self.changed.wait(timeout=.8)
                end = self.start + len(self.buffer)
            index = max(offset, self.start) - self.start
            return {**self.status(), "text": self.buffer[index:], "offset": end, "truncated": offset < self.start}

    def write(self, data, request_id=None):
        fingerprint = hashlib.sha256(data).digest() if request_id else None
        with self.changed:
            if request_id in self.receipts:
                if self.receipts[request_id] != fingerprint:
                    raise TerminalError(409, "该输入编号已用于另一条命令。")
                return self.status()
            if self.closed or self.master < 0 or self.process.poll() is not None:
                raise TerminalError(409, "终端已退出。")
            try:
                written = os.write(self.master, data)
            except BlockingIOError as exc:
                raise TerminalError(409, "终端输入缓冲区已满。") from exc
            # Remember delivery before responding. A retry after an interrupted
            # HTTP response must never submit a mutating command twice.
            if request_id:
                self.receipts[request_id] = fingerprint
                if len(self.receipts) > 256:
                    self.receipts.pop(next(iter(self.receipts)))
            if written != len(data):
                raise TerminalError(409, "输入未完整提交，请检查终端内容。")
            return self.status()

    def close(self):
        with self.changed:
            if self.master >= 0:
                try:
                    foreground = os.tcgetpgrp(self.master)
                    if foreground > 0 and os.getsid(foreground) == self.process.pid:
                        os.killpg(foreground, signal.SIGHUP)
                except (OSError, ProcessLookupError):
                    pass
            if self.process.poll() is None:
                try:
                    os.killpg(self.process.pid, signal.SIGHUP)
                except ProcessLookupError:
                    pass
        try:
            self.process.wait(timeout=.75)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=2)
        self.reader.join(timeout=2)


class HumanTerminals:
    def __init__(self, manager, enabled=False):
        if enabled and (os.name != "posix" or not Path("/bin/bash").is_file() or not hasattr(os, "openpty")):
            raise ValueError("当前系统没有可用的 POSIX PTY 和 /bin/bash。")
        self.manager, self.enabled = manager, enabled
        self.launch_key = secrets.token_urlsafe(32) if enabled else None
        self.lock = threading.Lock()
        self.shells = {}
        self.closed = False

    def close(self):
        with self.lock:
            self.closed = True
            shells = list(self.shells.values())
            self.shells.clear()
        for shell in shells:
            shell.close()

    def request(self, method, payload, token):
        if not self.enabled or self.closed:
            raise TerminalError(403, "服务未开启人用终端。启动时可加 --terminal。")
        if not isinstance(payload, dict):
            raise TerminalError(400, "请求需要 JSON 对象。")
        sid = payload.get("session")
        try:
            if not isinstance(sid, str) or str(UUID(sid)) != sid:
                raise ValueError
        except ValueError:
            raise TerminalError(400, "请选择有效的工作会话。") from None
        methods = {"connect": set(), "open": set(), "read": {"id", "offset"},
                   "input": {"id", "text", "request_id"}, "interrupt": {"id"}, "exit": {"id"}}
        if method not in methods:
            raise TerminalError(404, "未知终端操作。")
        expected = self.launch_key if method == "connect" else self._token(sid)
        if not isinstance(token, str) or not token.isascii() or not hmac.compare_digest(token, expected):
            raise TerminalError(403, "终端密钥无效。请打开本次启动时显示的完整地址。")
        if set(payload) != {"session"} | methods[method]:
            raise TerminalError(400, "终端请求参数无效。")
        if method == "connect":
            # No transcript or file content travels through this check.
            self.manager.detail(sid)
            with self.lock:
                shell = self.shells.get(sid)
                return {"token": self._token(sid), "shell": shell.status() if shell else None}
        with self.lock:
            if self.closed:
                raise TerminalError(409, "服务正在关闭。")
            shell = self.shells.get(sid)
            if method == "open":
                if shell and shell.status()["running"]:
                    return shell.status()
                if sum(item.status()["running"] for item in self.shells.values()) >= SHELL_LIMIT:
                    raise TerminalError(409, "请先关闭一个已有终端。")
                if shell:
                    shell.close()
                shell = self.shells[sid] = Terminal(self.manager.workspace)
                # Finished sessions have no operating process. Keep bounded scrollback.
                if len(self.shells) > 32:
                    retired = next((k for k, item in self.shells.items() if k != sid and not item.status()["running"]), None)
                    if retired:
                        self.shells.pop(retired)
                return shell.status()
            if not shell or shell.id != payload["id"]:
                raise TerminalError(409, "该终端已关闭或已被重新打开。")
        if method == "read":
            return shell.read(payload["offset"])
        if method == "exit":
            shell.close()
            return shell.status()
        if method == "interrupt":
            return shell.write(b"\x03")
        line = payload["text"]
        if (not isinstance(line, str) or len(line.encode("utf-8")) > 2048
                or any(ord(c) < 32 or ord(c) == 127 for c in line)):
            raise TerminalError(400, "请输入单行文本，每行限 2048 字节。")
        request_id = payload["request_id"]
        try:
            if not isinstance(request_id, str) or str(UUID(request_id)) != request_id:
                raise ValueError
        except ValueError:
            raise TerminalError(400, "终端输入编号无效。") from None
        return shell.write(line.encode() + b"\n", request_id)

    def _token(self, sid):
        return hmac.new(self.launch_key.encode(), ("human-terminal:" + sid).encode(), hashlib.sha256).hexdigest()


def handle_terminal_post(handler, path, data):
    try:
        server = handler.server
        try:
            peer = ipaddress.ip_address(handler.client_address[0])
            bound = ipaddress.ip_address(server.server_address[0])
        except (ValueError, IndexError):
            raise TerminalError(403, "终端只接受本机连接。") from None
        if not peer.is_loopback or not bound.is_loopback:
            raise TerminalError(403, "终端只接受本机连接。")
        # Apply Host/Origin and duplicate-header rules even if called by a different router.
        handler.check_origin(require_origin=True)
        values = handler.headers.get_all("X-Harness-Terminal", [])
        token = values[0] if len(values) == 1 else None
        result = server.terminals.request(path.removeprefix("/api/terminal/"), data, token)
        handler.send_json(200, result)
    except TerminalError as exc:
        handler.send_json(exc.status, {"error": str(exc)})
    except OSError:
        handler.send_json(503, {"error": "操作系统未能打开或写入终端。"})
