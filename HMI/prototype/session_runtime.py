"""Workspace-bound native agent sessions, with durable turns and resumable event cursors."""

from __future__ import annotations

import base64
import binascii
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import sqlite3
import sys
import threading
import time
from uuid import UUID, uuid4

from case_mcp import SCHEMAS, validate_snapshot
from agent_protocol import run_native


class SessionError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def utc():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def resolve_provider(explicit, workspace, env, launch_dir=None):
    configured = explicit or env.get("HARNESSGRAD_BASE_AGENT")
    for directory in dict.fromkeys((launch_dir or workspace, workspace)):
        path = directory / "harness.json"
        if not configured and path.is_file():
            manifest = json.loads(path.read_text(encoding="utf-8"))
            configured = manifest.get("external_adapter") if isinstance(manifest, dict) else None
    if not configured:
        configured = "claude" if env.get("CLAUDECODE") or env.get("CLAUDE_CODE_ENTRYPOINT") else "codex"
    provider = {"claude-code": "claude", "claude": "claude", "codex": "codex"}.get(configured)
    if not provider:
        raise ValueError(f"当前客户端尚未接入基座 {configured!r}，支持 codex 与 claude-code。")
    return provider


def image_bytes(doc):
    encoded, media = doc["data"], doc["media_type"]
    if media not in ("image/png", "image/jpeg", "image/webp") or not isinstance(encoded, str):
        raise SessionError(400, "图片需要 PNG、JPEG 或 WebP 格式。")
    if len(encoded) > 4 * ((2 * 1024 * 1024 + 2) // 3):
        raise SessionError(413, "每张图片限 2 MiB。")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise SessionError(400, "图片编码无效。") from exc
    if len(raw) > 2 * 1024 * 1024:
        raise SessionError(413, "每张图片限 2 MiB。")
    signatures = {
        "image/png": raw.startswith(b"\x89PNG\r\n\x1a\n") and raw[12:16] == b"IHDR",
        "image/jpeg": raw.startswith(b"\xff\xd8\xff") and raw.endswith(b"\xff\xd9"),
        "image/webp": raw.startswith(b"RIFF")
        and raw[8:12] == b"WEBP"
        and raw[12:16] in (b"VP8 ", b"VP8L", b"VP8X"),
    }
    if not signatures[media]:
        raise SessionError(400, "图片内容与声明的格式不符。")
    return raw


def turn_payload(value, domain):
    if (
        not isinstance(value, dict)
        or not {"request", "context"} <= value.keys()
        or value.keys() - {"request", "context", "attachments", "client_id"}
    ):
        raise SessionError(400, "需要消息和当前领域上下文。")
    prompt = value["request"]
    if not isinstance(prompt, str) or not 0 < len(prompt.strip()) <= 16000:
        raise SessionError(400, "消息须为 1 至 16000 个字符。")
    attachments = value.get("attachments", [])
    total, image_count, image_total = 0, 0, 0
    if not isinstance(attachments, list) or len(attachments) > 4:
        raise SessionError(400, "每轮最多附加四个文件。")
    for doc in attachments:
        if not isinstance(doc, dict) or not isinstance(doc.get("name"), str) or not 0 < len(doc["name"]) <= 200:
            raise SessionError(400, "附件需要名称。")
        if doc.keys() == {"name", "media_type", "data"}:
            image_count += 1
            if image_count > 2:
                raise SessionError(413, "每轮最多附加两张图。")
            image_total += len(image_bytes(doc))
            if image_total > 3 * 1024 * 1024:
                raise SessionError(413, "每轮图片合计限 3 MiB。")
            continue
        if doc.keys() != {"name", "text"} or not isinstance(doc["text"], str):
            raise SessionError(400, "文本附件需要名称与正文。")
        n = len(doc["text"].encode())
        if n > 32768:
            raise SessionError(413, "每份文本限 32 KiB。")
        total += n
    if total > 65536:
        raise SessionError(413, "文本附件合计限 64 KiB。")
    try:
        validate_snapshot(domain, value["context"])
        summary = [{k: v for k, v in doc.items() if k != "data"} for doc in attachments]
        if (
            len(json.dumps({**value, "attachments": summary}, ensure_ascii=False, allow_nan=False).encode())
            > 384 * 1024
        ):
            raise SessionError(413, "消息与领域证据合计限 384 KiB。")
        key = str(UUID(value["client_id"])) if "client_id" in value else str(uuid4())
    except (ValueError, TypeError, KeyError, IndexError, AttributeError, OverflowError, RecursionError) as exc:
        raise SessionError(400, "领域快照或消息标识无效。") from exc
    return {"request": prompt.strip(), "context": value["context"], "attachments": attachments}, key


class LiveTurn:
    """The worker publishes events under the manager condition and waits for explicit approvals."""

    def __init__(self, manager, sid, tid, domain, native_id, payload):
        self.manager = manager
        self.sid, self.tid, self.domain = sid, tid, domain
        self.native_id, self.payload = native_id, payload
        self.process = None
        self.stderr_tail = b""
        self.thread = None
        self.deadline = time.monotonic() + manager.timeout
        self.stopping = False
        self.events = []
        self.text = ""
        self.approval = None
        self.decision = None
        self.question = None
        self.answers = None
        self.output_size = {}
        self.output_limit = 512 * 1024
        self.last_checkpoint = time.monotonic()

    def guard(self):
        if self.stopping:
            raise InterruptedError
        if time.monotonic() >= self.deadline:
            raise TimeoutError("本轮已到达运行时间上限。")

    def start_process(self, args):
        import subprocess

        with self.manager.changed:
            self.guard()
            self.process = subprocess.Popen(
                args,
                cwd=self.manager.workspace,
                env=self.manager.env,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                bufsize=0,
                start_new_session=True,
            )
            return self.process

    def stop_process(self):
        if self.process:
            # The CLI can exit before an MCP child closes its inherited pipes.
            try:
                os.killpg(self.process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def remember(self, native_id):
        if not isinstance(native_id, str) or not native_id:
            raise ValueError("基座没有返回有效的会话编号。")
        with self.manager.changed:
            if self.native_id and self.native_id != native_id:
                raise ValueError("基座返回了另一个会话的编号。")
            self.native_id = native_id
            self.manager.db.execute("UPDATE sessions SET native_id=? WHERE id=?", (native_id, self.sid))

    def event(self, kind, **fields):
        with self.manager.changed:
            self.guard()
            if len(self.events) >= 65536:
                raise ValueError("本轮事件数超过上限。")
            if kind == "text":
                self.text += fields["text"]
                if len(self.text) > 1048576:
                    raise ValueError("本轮回复超过上限。")
            event = {"type": kind, "seq": len(self.events) + 1, **fields}
            self.events.append(event)
            if time.monotonic() - self.last_checkpoint >= 1:
                self.manager.save(self)
                self.last_checkpoint = time.monotonic()
            self.manager.changed.notify_all()

    def ask(self, label, detail):
        with self.manager.changed:
            self.approval = {"approval_id": str(uuid4()), "label": label, "detail": str(detail)[:4000]}
            self.decision = None
            self.event("approval", **self.approval)
            try:
                while self.decision is None:
                    self.guard()
                    self.manager.changed.wait(min(1, max(0, self.deadline - time.monotonic())))
                return self.decision
            finally:
                self.approval = None

    def output(self, key, label, value, kind="output"):
        if not isinstance(value, str) or not value or self.output_limit <= 0:
            return
        available = min(24000 if kind == "diff" else 24000 - self.output_size.get(key, 0), self.output_limit)
        if available <= 0:
            return
        segment = value[:available]
        self.output_size[key] = self.output_size.get(key, 0) + len(segment)
        self.output_limit -= len(segment)
        if len(segment) < len(value):
            segment += "\n…显示长度已达上限"
        self.event(kind, item_id=key, label=label, text=segment)

    def ask_questions(self, questions):
        if not questions:
            return {}
        with self.manager.changed:
            self.question = {"question_id": str(uuid4()), "questions": questions}
            self.answers = None
            self.event("question", label="需要你的回答", **self.question)
            try:
                while self.answers is None:
                    self.guard()
                    self.manager.changed.wait(min(1, max(0, self.deadline - time.monotonic())))
                return self.answers
            finally:
                self.question = None


class SessionManager:
    def __init__(self, workspace, state_dir, provider, version, permission, env, timeout=600):
        self.workspace, self.provider = Path(workspace).resolve(), provider
        self.version, self.permission, self.env, self.timeout = version, permission, env, timeout
        self.binary = shutil.which(provider, path=env.get("PATH", os.defpath))
        self.shell_enabled = provider == "codex"
        self.capability_note = "Codex 原生沙箱与逐次审批。"
        if provider == "claude":
            binaries = ("bwrap", "socat") if sys.platform.startswith("linux") else ("sandbox-exec",)
            missing = [name for name in binaries if not shutil.which(name, path=env.get("PATH", os.defpath))]
            self.shell_enabled = permission == "workspace-write" and not missing
            if permission == "read-only":
                self.capability_note = "Claude Code 可读取文件与调用领域工具。"
            elif missing:
                self.capability_note = (
                    "可对话、读取和编辑文件。Claude Code 的终端沙箱缺少 " + "、".join(missing) + "。"
                )
            else:
                self.capability_note = "Claude Code 工作区文件操作与沙箱终端。"
        namespace = hashlib.sha256((provider + "\0" + str(self.workspace)).encode()).hexdigest()[:24]
        directory = Path(state_dir).expanduser().resolve() / namespace
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.directory = directory
        self.lockfile = (directory / "service.lock").open("a")
        try:
            fcntl.flock(self.lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.lockfile.close()
            raise ValueError("此工作区已有相同基座的会话服务在运行。") from None
        dbfile = directory / "sessions.sqlite3"
        dbfile.touch(mode=0o600, exist_ok=True)
        self.db = sqlite3.connect(dbfile, check_same_thread=False, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
        PRAGMA foreign_keys=ON;
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY, domain TEXT NOT NULL, title TEXT NOT NULL, native_id TEXT,
          created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS turns (
          id TEXT PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), client_id TEXT NOT NULL,
          payload TEXT NOT NULL, status TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
          events TEXT NOT NULL DEFAULT '[]', error TEXT, created_at TEXT NOT NULL,
          UNIQUE(session,client_id));
        UPDATE turns SET status='failed',error='服务重新启动，本轮已中断。' WHERE status='running';
        """)
        self.changed = threading.Condition()
        self.running = {}
        self.closed = False

    def info(self):
        return {
            "provider": self.provider,
            "available": bool(self.binary and self.version),
            "version": self.version,
            "workspace": str(self.workspace),
            "permission": self.permission,
            "shell_available": self.shell_enabled,
            "capability_note": self.capability_note,
        }

    def close(self):
        self.stop()
        self.db.close()
        self.lockfile.close()

    def stop(self):
        with self.changed:
            self.closed = True
            active = list(self.running.values())
            for turn in active:
                turn.stopping = True
                turn.stop_process()
            self.changed.notify_all()
        for turn in active:
            turn.thread.join()

    def entry(self, sid):
        row = self.db.execute("SELECT * FROM sessions WHERE id=?", (sid,)).fetchone()
        if row is None:
            raise SessionError(404, "找不到这个会话。")
        return row

    def summary(self, row):
        sid = row["id"]
        count = self.db.execute("SELECT count(*) FROM turns WHERE session=?", (sid,)).fetchone()[0]
        return {
            **{key: row[key] for key in ("id", "domain", "title", "created_at", "updated_at")},
            "turn_count": count,
            "active_turn": self.running[sid].tid if sid in self.running else None,
        }

    def create(self, domain):
        if not isinstance(domain, str) or domain not in SCHEMAS:
            raise SessionError(400, "未知领域。")
        with self.changed:
            sid, now = str(uuid4()), utc()
            self.db.execute("INSERT INTO sessions VALUES (?,?,?,NULL,?,?)", (sid, domain, "新会话", now, now))
            return self.summary(self.entry(sid))

    def sessions(self, domain):
        if domain is not None and domain not in SCHEMAS:
            raise SessionError(400, "未知领域。")
        with self.changed:
            sql = (
                "SELECT * FROM sessions"
                + (" WHERE domain=?" if domain else "")
                + " ORDER BY updated_at DESC, rowid DESC"
            )
            return {"sessions": [self.summary(r) for r in self.db.execute(sql, (domain,) if domain else ())]}

    def attach(self, domain, native_id):
        with self.changed:
            existing = self.db.execute("SELECT * FROM sessions WHERE native_id=?", (native_id,)).fetchone()
            if existing:
                if existing["domain"] != domain:
                    raise SessionError(409, "该原生会话已绑定到另一领域。")
                return self.summary(existing)
            new = self.create(domain)
            self.db.execute(
                "UPDATE sessions SET native_id=?,title=? WHERE id=?", (native_id, "已连接的原生会话", new["id"])
            )
            return self.summary(self.entry(new["id"]))

    def saved(self, row):
        live = self.running.get(row["session"])
        if live and live.tid == row["id"]:
            return live.text, live.events, live.approval, live.question
        return row["text"], json.loads(row["events"]), None, None

    def detail(self, sid):
        with self.changed:
            result = self.summary(self.entry(sid))
            result["turns"] = []
            for row in self.db.execute("SELECT * FROM turns WHERE session=? ORDER BY rowid", (sid,)):
                text, events, pending, question = self.saved(row)
                payload = json.loads(row["payload"])
                for index, doc in enumerate(payload.get("attachments", [])):
                    if "data" in doc:
                        encoded = doc.pop("data")
                        doc["size"] = (len(encoded) // 4) * 3 - (len(encoded) - len(encoded.rstrip("=")))
                        doc["url"] = f"/api/sessions/{sid}/turns/{row['id']}/attachments/{index}"
                result["turns"].append(
                    {
                        **payload,
                        "id": row["id"],
                        "created_at": row["created_at"],
                        "status": row["status"],
                        "text": text,
                        "events": [e for e in events if e["type"] != "text"],
                        "pending_approval": pending,
                        "pending_question": question,
                        "error": row["error"],
                    }
                )
            return result

    def attachment(self, sid, tid, index):
        with self.changed:
            row = self.db.execute("SELECT payload FROM turns WHERE session=? AND id=?", (sid, tid)).fetchone()
            if row is None:
                raise SessionError(404, "找不到这一轮。")
            docs = json.loads(row["payload"]).get("attachments", [])
            if not 0 <= index < len(docs) or "data" not in docs[index]:
                raise SessionError(404, "找不到此轮的图片附件。")
            doc = docs[index]
            return doc["media_type"], base64.b64decode(doc["data"], validate=True)

    def submit(self, sid, data):
        with self.changed:
            session = self.entry(sid)
            payload, key = turn_payload(data, session["domain"])
            duplicate = self.db.execute(
                "SELECT id,status,payload FROM turns WHERE session=? AND client_id=?", (sid, key)
            ).fetchone()
            if duplicate:
                if json.loads(duplicate["payload"]) != payload:
                    raise SessionError(409, "这个消息编号已用于另一条消息。")
                return {"id": duplicate["id"], "status": duplicate["status"]}
            if self.closed or not self.info()["available"]:
                raise SessionError(503, f"本机 {self.provider} 命令不可用。")
            if sid in self.running:
                raise SessionError(409, "上一轮仍在运行，可以先停止。")
            tid, now = str(uuid4()), utc()
            live = LiveTurn(self, sid, tid, session["domain"], session["native_id"], payload)
            with self.transaction():
                self.db.execute(
                    "INSERT INTO turns (id,session,client_id,payload,status,created_at) VALUES (?,?,?,?,?,?)",
                    (tid, sid, key, json.dumps(payload, ensure_ascii=False), "running", now),
                )
                count = self.db.execute("SELECT count(*) FROM turns WHERE session=?", (sid,)).fetchone()[0]
                title = payload["request"].splitlines()[0][:64] if count == 1 else session["title"]
                self.db.execute("UPDATE sessions SET title=?,updated_at=? WHERE id=?", (title, now, sid))
            self.running[sid] = live
            live.thread = threading.Thread(
                target=self.worker, args=(live,), name="domain-turn-" + tid[:8], daemon=True
            )
            live.thread.start()
            return {"id": tid, "status": "running"}

    def transaction(self):
        # Explicit BEGIN is needed because single-statement checkpoints use autocommit.
        self.db.execute("BEGIN IMMEDIATE")
        return self.db

    def save(self, turn):
        self.db.execute(
            "UPDATE turns SET text=?,events=? WHERE id=?",
            (turn.text, json.dumps(turn.events, ensure_ascii=False), turn.tid),
        )

    def worker(self, turn):
        error, state = None, "completed"
        try:
            turn.event("status", label="正在续接原生会话" if turn.native_id else "正在启动原生会话")
            run_native(turn)
        except (InterruptedError, TimeoutError, ValueError, OSError, RuntimeError) as exc:
            state = "failed"
            error = str(exc)[:600] or "基座进程意外结束。"
        except Exception:
            state, error = "failed", "基座返回了无法处理的消息。"
        finally:
            with self.changed:
                turn.stop_process()
                if turn.stopping:
                    state, error = "cancelled", None
                self.running.pop(turn.sid, None)
                with self.transaction():
                    self.save(turn)
                    self.db.execute("UPDATE turns SET status=?,error=? WHERE id=?", (state, error, turn.tid))
                    self.db.execute("UPDATE sessions SET updated_at=? WHERE id=?", (utc(), turn.sid))
                self.changed.notify_all()

    def turn_row(self, sid, tid):
        # Event polling is frequent. Keep screenshots and other input bytes off this path.
        row = self.db.execute(
            "SELECT id,session,status,text,events,error FROM turns WHERE session=? AND id=?", (sid, tid)
        ).fetchone()
        if row is None:
            raise SessionError(404, "找不到这一轮。")
        return row

    def poll(self, sid, tid, after, wait):
        if after < 0 or not 0 <= wait <= 20:
            raise SessionError(400, "事件游标或等待时间无效。")
        with self.changed:
            end = time.monotonic() + wait
            while True:
                row = self.turn_row(sid, tid)
                text, events, pending, question = self.saved(row)
                if row["status"] != "running" or len(events) > after or time.monotonic() >= end:
                    return {
                        "events": events[after:],
                        "cursor": len(events),
                        "text": text,
                        "status": row["status"],
                        "error": row["error"],
                        "pending_approval": pending,
                        "pending_question": question,
                    }
                self.changed.wait(max(0, end - time.monotonic()))

    def cancel(self, sid, tid):
        with self.changed:
            row = self.turn_row(sid, tid)
            turn = self.running.get(sid)
            if turn and turn.tid == tid:
                turn.stopping = True
                turn.stop_process()
                self.changed.notify_all()
            return {"id": tid, "status": row["status"]}

    def approve(self, sid, tid, payload):
        with self.changed:
            self.turn_row(sid, tid)
            turn = self.running.get(sid)
            if (
                not isinstance(payload, dict)
                or payload.keys() != {"approval_id", "allow"}
                or type(payload["allow"]) is not bool
            ):
                raise SessionError(400, "审批需要操作编号与决定。")
            if (
                not turn
                or turn.tid != tid
                or turn.stopping
                or not turn.approval
                or turn.decision is not None
                or payload["approval_id"] != turn.approval["approval_id"]
            ):
                raise SessionError(409, "此操作已处理、取消或过期。")
            turn.decision = payload["allow"]
            turn.event("status", label="已允许本次操作" if turn.decision else "已拒绝本次操作")
            self.changed.notify_all()
            return {"id": tid, "status": "running"}

    def answer(self, sid, tid, payload):
        if (
            not isinstance(payload, dict)
            or payload.keys() != {"question_id", "answers"}
            or not isinstance(payload["answers"], dict)
        ):
            raise SessionError(400, "回答需要问题编号及对应选项或文本。")
        with self.changed:
            self.turn_row(sid, tid)
            turn = self.running.get(sid)
            if (
                not turn
                or turn.tid != tid
                or turn.stopping
                or not turn.question
                or turn.answers is not None
                or turn.question["question_id"] != payload["question_id"]
            ):
                raise SessionError(409, "问题已回答、取消或过期。")
            questions = turn.question["questions"]
            answers = payload["answers"]
            if answers.keys() != {q["id"] for q in questions}:
                raise SessionError(400, "请回答每个问题。")
            for q in questions:
                items = answers[q["id"]]
                if (
                    not isinstance(items, list)
                    or not 1 <= len(items) <= (32 if q["multiple"] else 1)
                    or not all(isinstance(s, str) and 0 < len(s.strip()) <= 4000 for s in items)
                    or len(set(items)) != len(items)
                ):
                    raise SessionError(400, "回答的数量或文本长度无效。")
                if not q["allow_other"] and set(items) - {option["label"] for option in q["options"]}:
                    raise SessionError(400, "请选择问题提供的选项。")
            turn.answers = answers
            turn.event("status", label="已回答基座的问题", answers=answers, question_id=payload["question_id"])
            self.changed.notify_all()
            return {"id": tid, "status": "running"}
