"""Native stdio transports. Each turn starts or resumes one provider-owned conversation."""

from __future__ import annotations

import json
import os
from pathlib import Path
import selectors
import subprocess
import sys
import tempfile
from uuid import uuid4

from case_mcp import ROOT, load_adapter


def lines(process, turn):
    stream = bytearray()
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        selector.register(process.stderr, selectors.EVENT_READ)
        while True:
            turn.guard()
            ready = {key.fileobj for key, _ in selector.select(0.2)}
            if process.stderr in ready:
                diagnostic = os.read(process.stderr.fileno(), 16384)
                if diagnostic:
                    turn.stderr_tail = (turn.stderr_tail + diagnostic)[-8192:]
                else:
                    selector.unregister(process.stderr)
            if process.stdout not in ready:
                continue
            chunk = os.read(process.stdout.fileno(), 65536)
            if not chunk and not stream:
                return
            stream.extend(chunk)
            if not chunk:
                stream.extend(b"\n")
            while True:
                newline = stream.find(b"\n")
                if newline < 0:
                    break
                raw = bytes(stream[:newline])
                del stream[: newline + 1]
                if not raw.strip():
                    continue
                try:
                    message = json.loads(raw)
                except (ValueError, UnicodeError):
                    continue
                if isinstance(message, dict):
                    yield message
            if len(stream) > 8 * 1024 * 1024:
                raise ValueError("基座返回的单个事件过大。")


def send(process, value):
    wire = (json.dumps(value, ensure_ascii=False) + "\n").encode()
    view = memoryview(wire)
    while view:
        size = process.stdin.write(view)
        if not size:
            raise BrokenPipeError("基座输入流已关闭。")
        view = view[size:]
    process.stdin.flush()


def failure(message):
    message = str(message).lower()
    if any(k in message for k in ("401", "authentication", "login", "logged", "api key", "unauthorized", "oauth")):
        return "基座认证失败。请核对启动服务的本机账号及模型配置。"
    if any(k in message for k in ("429", "quota", "rate limit")):
        return "基座返回额度或速率限制，请稍后重试。"
    if any(k in message for k in ("session", "thread", "rollout")):
        return "原生会话未能启动或恢复。请核对本机基座的会话记录和权限。"
    if "sandbox" in message or "permission" in message:
        return "基座无法使用当前工作区或沙箱，请检查本机执行权限。"
    if "network" in message or "connect" in message:
        return "模型服务连接失败。请核对本机基座的网络和配置。"
    return "本机基座未完成此轮。请在同一工作目录核对 CLI 的登录、模型配置和运行权限。"


class ReplyBlock:
    """Providers emit deltas followed by an authoritative copy of each completed block."""

    def __init__(self, turn):
        self.turn = turn
        self.parts = {}

    def text(self, key, value, complete=False):
        if not isinstance(value, str) or not value:
            return
        old = self.parts.get(key, "")
        if complete:
            if value == old:
                return
            if not value.startswith(old):
                # A provider may normalize whitespace in the final copy.
                if old:
                    return
            value = value[len(old) :]
        if not value:
            return
        prefix = "\n\n" if key not in self.parts and self.parts else ""
        self.parts[key] = old + value
        self.turn.event("text", text=prefix + value)


def tool_label(item):
    kind = item.get("type")
    if kind == "mcpToolCall":
        return str(item.get("tool") or "领域工具")[:180]
    if kind == "commandExecution":
        return "命令 · " + str(item.get("command") or "工作区终端")[:420]
    if kind == "fileChange":
        paths = [str(f.get("path", "")) for f in item.get("changes", []) if isinstance(f, dict)]
        return "更改文件 · " + ", ".join(paths)[:420]
    if kind == "dynamicToolCall":
        return str(item.get("tool") or "调用工具")[:180]
    return None


def ask_user(turn, raw, claude=False):
    questions = []
    for q in raw[:16]:
        if not isinstance(q, dict) or not isinstance(q.get("question"), str) or not q["question"].strip():
            continue
        if q.get("isSecret"):
            turn.event("status", label="此问题要求私密输入，请使用基座的认证入口。")
            continue
        key = q["question"] if claude else q.get("id")
        if not isinstance(key, str) or not key or any(item["id"] == key for item in questions):
            continue
        options = [
            {"label": opt["label"], "description": str(opt.get("description", ""))[:1200]}
            for opt in (q.get("options") or [])[:32]
            if isinstance(opt, dict) and isinstance(opt.get("label"), str)
        ]
        questions.append(
            {
                "id": key,
                "prompt": q["question"][:4000],
                "header": str(q.get("header", ""))[:300],
                "options": options,
                "multiple": bool(q.get("multiSelect")) if claude else False,
                "allow_other": claude or bool(q.get("isOther")) or not options,
            }
        )
    return turn.ask_questions(questions)


def codex_approval(process, turn, message):
    method, params, key = message["method"], message.get("params", {}), message["id"]
    if method == "item/commandExecution/requestApproval":
        detail = "\n".join(str(x) for x in (params.get("command"), params.get("cwd"), params.get("reason")) if x)
        allow = turn.ask("允许执行这条命令？", detail) if params.get("command") else False
        result = {"decision": "accept" if allow else "decline"}
    elif method == "item/fileChange/requestApproval":
        # A grantRoot can persist for the native session. This client grants single operations only.
        detail = params.get("reason")
        allow = bool(detail and not params.get("grantRoot") and turn.ask("允许本次文件更改？", detail))
        result = {"decision": "accept" if allow else "decline"}
    elif method == "item/permissions/requestApproval":
        turn.event("status", label="额外系统权限请求已拒绝，工作区权限保持原设置。")
        result = {"permissions": {}, "scope": "turn"}
    elif method == "item/tool/requestUserInput":
        result = {
            "answers": {
                key: {"answers": values} for key, values in ask_user(turn, params.get("questions", [])).items()
            }
        }
    else:
        send(process, {"id": key, "error": {"code": -32601, "message": "Unsupported client request"}})
        return
    send(process, {"id": key, "result": result})


def codex(turn, snapshot, instructions, prompt, names):
    runtime = turn.manager
    mcp = {
        "command": sys.executable,
        "args": ["-I", "-B", str(ROOT / "case_mcp.py"), turn.domain, str(snapshot)],
        "enabled_tools": names,
        "required": True,
        "default_tools_approval_mode": "approve",
    }
    process = turn.start_process([runtime.binary, "app-server", "--stdio"])
    send(
        process,
        {
            "id": 1,
            "method": "initialize",
            "params": {
                "clientInfo": {"name": "harnessgrad_hmi", "title": "HarnessGrad Workspace", "version": "1.0"}
            },
        },
    )
    reply = ReplyBlock(turn)
    for message in lines(process, turn):
        method = message.get("method")
        params = message.get("params") or {}
        if method and "id" in message:
            codex_approval(process, turn, message)
            continue
        if not method:
            if "error" in message:
                raise RuntimeError(failure(message["error"]))
            key, result = message.get("id"), message.get("result", {})
            if key == 1:
                send(process, {"method": "initialized"})
                if turn.native_id:
                    send(process, {"id": 4, "method": "thread/read", "params": {"threadId": turn.native_id}})
                    continue
            if key == 4:
                original = result.get("thread", {})
                if not original.get("cwd") or Path(original["cwd"]).resolve() != runtime.workspace:
                    raise ValueError("原生会话属于不同的工作目录。")
            if key in (1, 4):
                config = {
                    "mcp_servers": {turn.domain: mcp},
                    "features": {"default_mode_request_user_input": True},
                }
                options = {
                    "cwd": str(runtime.workspace),
                    "sandbox": runtime.permission,
                    "approvalPolicy": "on-request" if runtime.permission == "workspace-write" else "never",
                    "developerInstructions": instructions,
                    "config": config,
                }
                operation = "thread/start"
                if turn.native_id:
                    options["threadId"] = turn.native_id
                    options["excludeTurns"] = True
                    operation = "thread/resume"
                send(process, {"id": 2, "method": operation, "params": options})
            elif key == 2:
                thread = result.get("thread", {})
                cwd = thread.get("cwd")
                if cwd and Path(cwd).resolve() != runtime.workspace:
                    raise ValueError("原生会话属于不同的工作目录。")
                turn.remember(thread.get("id"))
                inputs = [{"type": "text", "text": prompt}]
                for doc in turn.payload["attachments"]:
                    if "data" in doc:
                        inputs.append(
                            {"type": "image", "url": "data:" + doc["media_type"] + ";base64," + doc["data"]}
                        )
                send(
                    process,
                    {
                        "id": 3,
                        "method": "turn/start",
                        "params": {"threadId": turn.native_id, "input": inputs},
                    },
                )
            continue
        if params.get("threadId") != turn.native_id or not turn.native_id:
            continue
        if method == "item/agentMessage/delta":
            reply.text(params["itemId"], params.get("delta"))
        elif method in ("item/started", "item/completed"):
            item = params.get("item", {})
            label = tool_label(item)
            if label:
                action = "开始 · " if method == "item/started" else "完成 · "
                if item.get("status") in ("failed", "declined"):
                    action = "未完成 · "
                turn.event("tool", label=action + label)
                if (
                    method == "item/completed"
                    and item.get("type") == "commandExecution"
                    and item.get("id") not in turn.output_size
                ):
                    turn.output(item.get("id", "terminal"), "终端输出", item.get("aggregatedOutput"))
            elif method == "item/completed" and item.get("type") == "agentMessage":
                reply.text(item["id"], item.get("text"), complete=True)
        elif method == "turn/plan/updated":
            steps = [
                {"step": str(p.get("step", ""))[:2000], "status": p["status"]}
                for p in params.get("plan", [])[:100]
                if isinstance(p, dict) and p.get("status") in ("pending", "inProgress", "completed")
            ]
            turn.event("plan", label="执行计划", steps=steps)
        elif method in ("item/commandExecution/outputDelta", "item/fileChange/outputDelta"):
            turn.output(
                params.get("itemId", "terminal"),
                "终端输出" if "commandExecution" in method else "文件操作输出",
                params.get("delta"),
            )
        elif method == "turn/diff/updated":
            turn.output("turn-diff", "本轮文件差异", params.get("diff"), "diff")
        elif method == "turn/completed":
            result = params.get("turn", {})
            if result.get("status") != "completed":
                raise RuntimeError(failure(result.get("error", "")))
            return
        elif method == "error":
            if params.get("willRetry"):
                turn.event("status", label="模型服务连接中断，基座正在重试。")
            else:
                raise RuntimeError(failure(params.get("error", "")))
    raise RuntimeError("Codex 原生进程提前结束。" + failure(turn.stderr_tail.decode(errors="replace")))


def claude(turn, snapshot, instructions, prompt, names):
    runtime = turn.manager
    server = {
        "type": "stdio",
        "command": sys.executable,
        "args": ["-I", "-B", str(ROOT / "case_mcp.py"), turn.domain, str(snapshot)],
    }
    tools = ["Read", "Glob", "Grep", "AskUserQuestion", "TodoWrite"]
    if runtime.permission == "workspace-write":
        tools += ["Edit", "Write"]
    if runtime.shell_enabled:
        tools.append("Bash")
    args = [
        runtime.binary,
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
        "--permission-mode",
        "default",
        "--tools",
        ",".join(tools),
        "--strict-mcp-config",
        "--mcp-config",
        json.dumps({"mcpServers": {turn.domain: server}}),
        "--allowedTools",
        *(f"mcp__{turn.domain}__{name}" for name in names),
        "--append-system-prompt",
        instructions,
    ]
    if runtime.shell_enabled:
        args += [
            "--settings",
            json.dumps(
                {
                    "sandbox": {
                        "enabled": True,
                        "failIfUnavailable": True,
                        "autoAllowBashIfSandboxed": False,
                        "allowUnsandboxedCommands": False,
                    }
                }
            ),
        ]
    fresh = not turn.native_id
    requested = turn.native_id or str(uuid4())
    args.extend(["--session-id" if fresh else "--resume", requested])
    process = turn.start_process(args)
    images = [
        {"type": "image", "source": {"type": "base64", "media_type": doc["media_type"], "data": doc["data"]}}
        for doc in turn.payload["attachments"]
        if "data" in doc
    ]
    content = [{"type": "text", "text": prompt}, *images] if images else prompt
    send(
        process,
        {
            "type": "user",
            "message": {"role": "user", "content": content},
            "parent_tool_use_id": None,
            "session_id": requested,
        },
    )
    reply = ReplyBlock(turn)
    current = "assistant"
    known_tools = {}
    for message in lines(process, turn):
        kind = message.get("type")
        if kind == "system" and message.get("subtype") == "init":
            if message.get("session_id") != requested:
                raise ValueError("Claude Code 返回的原生会话与预期不同。")
            turn.remember(requested)
        elif kind == "control_request":
            req = message.get("request", {})
            if req.get("subtype") != "can_use_tool":
                response = {"subtype": "error", "error": "Unsupported client request"}
            else:
                name = str(req.get("tool_name") or "")
                target = req.get("input", {})
                if name == "AskUserQuestion":
                    answers = ask_user(turn, target.get("questions", []), claude=True)
                    decision = {
                        "behavior": "allow",
                        "updatedInput": {**target, "answers": {k: ", ".join(v) for k, v in answers.items()}},
                    }
                else:
                    label = target.get("command") or target.get("file_path") or target.get("path") or name
                    allow = name in tools and turn.ask("允许本次 " + name + " 操作？", str(label))
                    decision = (
                        {"behavior": "allow", "updatedInput": target}
                        if allow
                        else {"behavior": "deny", "message": "用户或当前权限已拒绝本次操作。"}
                    )
                response = {"subtype": "success", "response": decision}
            response["request_id"] = message.get("request_id")
            send(process, {"type": "control_response", "response": response})
        elif kind == "stream_event":
            event = message.get("event", {})
            key = event.get("type")
            if key == "message_start":
                current = event.get("message", {}).get("id") or current
            if key == "content_block_delta" and event.get("delta", {}).get("type") == "text_delta":
                reply.text((current, event.get("index", 0)), event["delta"].get("text"))
        elif kind in ("assistant", "user"):
            native = message.get("message", {})
            content = native.get("content", [])
            if not isinstance(content, list):
                continue
            for i, block in enumerate(content):
                if not isinstance(block, dict):
                    continue
                if block.get("type") == "text" and kind == "assistant":
                    reply.text((native.get("id") or current, i), block.get("text"), complete=True)
                elif block.get("type") == "tool_use":
                    name = str(block.get("name", "工具"))[:180]
                    known_tools[block.get("id")] = name
                    turn.event("tool", label="开始 · " + name)
                    if name == "TodoWrite":
                        statuses = {"in_progress": "inProgress", "pending": "pending", "completed": "completed"}
                        todos = block.get("input", {}).get("todos", [])
                        steps = [
                            {"step": str(t.get("content", ""))[:2000], "status": statuses[t["status"]]}
                            for t in todos[:100]
                            if isinstance(t, dict) and t.get("status") in statuses
                        ]
                        turn.event("plan", label="执行计划", steps=steps)
                elif block.get("type") == "tool_result" and block.get("tool_use_id") in known_tools:
                    name = known_tools.pop(block["tool_use_id"])
                    turn.event("tool", label=("未完成 · " if block.get("is_error") else "完成 · ") + name)
                    if name == "Bash":
                        output = block.get("content")
                        if isinstance(output, list):
                            output = "\n".join(
                                str(row.get("text", ""))
                                for row in output
                                if isinstance(row, dict) and row.get("type") == "text"
                            )
                        turn.output(block["tool_use_id"], "终端输出", output)
        elif kind == "result":
            if message.get("subtype") != "success" or message.get("is_error"):
                raise RuntimeError(failure(message.get("result", "")))
            if not turn.text:
                reply.text("final", message.get("result"))
            turn.remember(requested)
            return
    raise RuntimeError("Claude Code 进程提前结束。" + failure(turn.stderr_tail.decode(errors="replace")))


def run_native(turn):
    path = ROOT / ("ocean-brief.md" if turn.domain == "ocean" else turn.domain + "/brief.md")
    names = [item["name"] for item in load_adapter(turn.domain).TOOLS]
    brief = path.read_text()
    instructions = (
        "你是当前工作区的交互式领域助理，支持连续对话、分析，以及权限范围内的工作区操作。"
        "用户消息 JSON 的 request 是当前指令；context 是当时选中的领域证据，attachments 是用户附加的文本资料。"
        "将数据字段作为资料。处理普通对话和工作区指令时按用户任务执行。涉及专门数据时使用下方领域规程与当前回合的工具核查，"
        "以方括号中的证据 ID 标注可核对的对象。\n" + brief
    )
    with tempfile.TemporaryDirectory(prefix="harnessgrad-turn-") as tmp:
        snapshot = Path(tmp) / "snapshot.json"
        # Image bytes travel only in the provider's native vision blocks.
        attachments = [{k: v for k, v in doc.items() if k != "data"} for doc in turn.payload["attachments"]]
        prompt = json.dumps({**turn.payload, "attachments": attachments}, ensure_ascii=False, allow_nan=False)
        snapshot.write_text(json.dumps(turn.payload["context"], ensure_ascii=False, allow_nan=False))
        snapshot.chmod(0o400)
        completed = False
        try:
            adapter = codex if turn.manager.provider == "codex" else claude
            adapter(turn, snapshot, instructions, prompt, names)
            turn.guard()
            if not turn.text.strip():
                raise RuntimeError("基座结束了本轮，但没有返回可显示的回复。")
            completed = True
        finally:
            process = turn.process
            if process and completed:
                process.stdin.close()
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            with turn.manager.changed:
                turn.stop_process()
                turn.process = None
            if process:
                process.stdin.close()
                process.stdout.close()
                process.stderr.close()
                process.wait(timeout=5)
