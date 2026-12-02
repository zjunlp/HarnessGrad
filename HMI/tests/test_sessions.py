"""Offline native protocol + HTTP tests with independent, resumable fake CLIs and real MCP tools."""

import base64
import json
from pathlib import Path
import shlex
import sys
import subprocess
import time
import tempfile
import unittest
from types import SimpleNamespace
from uuid import uuid4

IS_FIXTURE = len(sys.argv) > 1 and sys.argv[1] == "--native-fixture"
if not IS_FIXTURE:
    from test_bridge import CONTEXT, ORIGIN, Wire, bridge
else:
    ORIGIN = None


def send(message):
    print(json.dumps(message), flush=True)


def read():
    return json.loads(sys.stdin.readline())


def fake(provider):
    args = sys.argv[3:]
    if provider == "codex":
        assert args == ["app-server", "--stdio"]
        assert read()["method"] == "initialize"
        send({"id": 1, "result": {}})
        assert read()["method"] == "initialized"
        thread = read()
        if thread["method"] == "thread/read":
            native = thread["params"]["threadId"]
            send({"id": 4, "result": {"thread": {"id": native, "cwd": str(Path.cwd())}}})
            thread = read()
        opts = thread["params"]
        new = thread["method"] == "thread/start"
        native = str(uuid4()) if new else opts["threadId"]
        assert opts["sandbox"] == "workspace-write" and opts["approvalPolicy"] == "on-request"
        config = opts["config"]["mcp_servers"]["ocean"]
        send({"id": 2, "result": {"thread": {"id": native, "cwd": str(Path.cwd())}}})
        req = read()
        assert req["params"]["threadId"] == native
        entries = req["params"]["input"]
        payload = json.loads(entries[0]["text"])
        images = []
        for entry in entries[1:]:
            assert entry["type"] == "image"
            header, data = entry["url"].split(",", 1)
            assert header.startswith("data:") and header.endswith(";base64")
            images.append((header[5:-7], data))
        send({"id": 3, "result": {}})
    else:
        new = "--session-id" in args
        native = args[args.index("--session-id" if new else "--resume") + 1]
        assert args[args.index("--permission-prompt-tool") + 1] == "stdio" and "--include-partial-messages" in args
        config = json.loads(args[args.index("--mcp-config") + 1])["mcpServers"]["ocean"]
        req = read()
        assert req["session_id"] == native
        content = req["message"]["content"]
        if isinstance(content, list):
            payload = json.loads(content[0]["text"])
            images = []
            for entry in content[1:]:
                assert entry["type"] == "image" and entry["source"]["type"] == "base64"
                images.append((entry["source"]["media_type"], entry["source"]["data"]))
        else:
            payload, images = json.loads(content), []
        send({"type": "system", "subtype": "init", "session_id": native})
    descriptions = [d for d in payload["attachments"] if "media_type" in d]
    assert len(descriptions) == len(images)
    for doc, (media, encoded) in zip(descriptions, images):
        assert doc.keys() == {"name", "media_type"} and doc["media_type"] == media
        assert base64.b64decode(encoded, validate=True) and encoded not in json.dumps(payload)
    # A resumption must use exactly the same workspace and the provider's prior ID.
    transcript = Path(native + ".fixture-history")
    assert new == (not transcript.exists())
    previous = transcript.read_text() if transcript.exists() else ""
    transcript.write_text(payload["request"])
    current = Path(config["args"][-1])
    assert json.loads(current.read_text()) == payload["context"]
    frames = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
        {"method": "notifications/initialized"},
        {
            "id": 2,
            "method": "tools/call",
            "params": {"name": "ocean_sample", "arguments": {"pressure_dbar": 10, "variable": "SA"}},
        },
    ]
    result = subprocess.run(
        [config["command"], *config["args"]],
        input="".join(json.dumps({"jsonrpc": "2.0", **x}) + "\n" for x in frames),
        text=True,
        capture_output=True,
        check=True,
    )
    assert "A@10:SA" in result.stdout
    request = payload["request"]
    if request == "fail":
        if provider == "codex":
            send(
                {
                    "method": "turn/completed",
                    "params": {"threadId": native, "turn": {"status": "failed", "error": {"message": "401"}}},
                }
            )
        else:
            send({"type": "result", "subtype": "error", "is_error": True, "result": "unauthorized"})
        return
    if request == "wait":
        time.sleep(20)
        return
    answer = "续聊 " + previous if previous else "首次答复"
    if images:
        answer = f"收到 {len(images)} 张原生图片"
    if provider == "codex":
        if request == "approve":
            send(
                {
                    "id": 100,
                    "method": "item/commandExecution/requestApproval",
                    "params": {"threadId": native, "command": "touch artifact", "cwd": str(Path.cwd())},
                }
            )
            approval = read()
            assert approval["id"] == 100
            answer = approval["result"]["decision"]
        info = {"threadId": native, "turnId": "1"}
        if request == "question":
            question = {
                "id": "mode",
                "question": "使用哪组数据？",
                "header": "数据组",
                "options": [{"label": "A", "description": "第一组"}],
                "isOther": True,
            }
            send(
                {
                    "method": "item/tool/requestUserInput",
                    "id": 101,
                    "params": {**info, "questions": [question], "isBlocking": True},
                }
            )
            response = read()
            answer = response["result"]["answers"]["mode"]["answers"][0]
            send(
                {
                    "method": "turn/plan/updated",
                    "params": {**info, "plan": [{"step": "分析 A", "status": "completed"}]},
                }
            )
            send(
                {
                    "method": "item/commandExecution/outputDelta",
                    "params": {**info, "itemId": "shell", "delta": "result\n"},
                }
            )
            send({"method": "turn/diff/updated", "params": {**info, "diff": "+observed\n"}})
        send(
            {"method": "item/started", "params": {**info, "item": {"type": "mcpToolCall", "tool": "ocean_sample"}}}
        )
        for chunk in (answer[:2], answer[2:]):
            send({"method": "item/agentMessage/delta", "params": {**info, "itemId": "a", "delta": chunk}})
            time.sleep(0.01)
        send(
            {
                "method": "item/completed",
                "params": {**info, "item": {"id": "a", "type": "agentMessage", "text": answer}},
            }
        )
        send({"method": "turn/completed", "params": {**info, "turn": {"status": "completed"}}})
    else:
        if request == "approve":
            send(
                {
                    "type": "control_request",
                    "request_id": "permission",
                    "request": {
                        "subtype": "can_use_tool",
                        "tool_name": "Bash",
                        "input": {"command": "touch artifact"},
                    },
                }
            )
            result = read()["response"]
            assert result["request_id"] == "permission"
            answer = result["response"]["behavior"]
        if request == "question":
            question = {
                "question": "使用哪组数据？",
                "header": "数据组",
                "options": [{"label": "A", "description": "第一组"}],
                "multiSelect": False,
            }
            send(
                {
                    "type": "control_request",
                    "request_id": "info",
                    "request": {
                        "subtype": "can_use_tool",
                        "tool_name": "AskUserQuestion",
                        "input": {"questions": [question]},
                    },
                }
            )
            answer = read()["response"]["response"]["updatedInput"]["answers"]["使用哪组数据？"]
            send(
                {
                    "type": "assistant",
                    "message": {
                        "content": [
                            {
                                "id": "t",
                                "type": "tool_use",
                                "name": "TodoWrite",
                                "input": {"todos": [{"content": "分析 A", "status": "completed"}]},
                            },
                            {
                                "id": "shell",
                                "type": "tool_use",
                                "name": "Bash",
                                "input": {"command": "echo result"},
                            },
                        ]
                    },
                }
            )
            send(
                {
                    "type": "user",
                    "message": {
                        "content": [{"tool_use_id": "shell", "type": "tool_result", "content": "result\n"}]
                    },
                }
            )
        send(
            {
                "type": "assistant",
                "message": {
                    "id": "u",
                    "content": [{"type": "tool_use", "id": "c", "name": "mcp__ocean__ocean_sample"}],
                },
            }
        )
        send({"type": "stream_event", "event": {"type": "message_start", "message": {"id": "a"}}})
        for chunk in (answer[:2], answer[2:]):
            send(
                {
                    "type": "stream_event",
                    "event": {
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": chunk},
                    },
                }
            )
            time.sleep(0.01)
        send({"type": "assistant", "message": {"id": "a", "content": [{"type": "text", "text": answer}]}})
        send({"type": "result", "subtype": "success", "result": answer, "session_id": native})


class SessionsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.work = self.root / "workspace"
        self.work.mkdir()
        for name in ("codex", "claude"):
            args = shlex.join(
                [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--native-fixture", name]
            )
            command = self.root / name
            command.write_text("#!/bin/sh\nexec " + args + ' "$@"\n')
            command.chmod(0o700)
        for name in ("bwrap", "socat", "sandbox-exec"):
            (self.root / name).touch(mode=0o700)
        self.manager = None
        self.addCleanup(self.stop)

    def stop(self):
        if self.manager:
            self.manager.close()
            self.manager = None

    def start(self, provider):
        self.stop()
        self.manager = bridge.SessionManager(
            self.work,
            self.root / "state",
            provider,
            "fixture",
            "workspace-write",
            {"PATH": str(self.root)},
            timeout=8,
        )

    def request(self, method, path, body=None, origin=ORIGIN):
        payload = json.dumps(body if body is not None else {}, ensure_ascii=False).encode()
        headers = [
            f"{method} {path} HTTP/1.1",
            "Host: 127.0.0.1:8765",
            "Content-Type: application/json",
            f"Content-Length: {len(payload)}",
            f"Origin: {origin}",
        ]
        wire = Wire(("\r\n".join(headers) + "\r\n\r\n").encode() + payload)
        server = SimpleNamespace(server_address=("127.0.0.1", 8765), sessions=self.manager, default_domain="ocean")
        bridge.OceanHandler(wire, ("127.0.0.1", 1234), server)
        head, result = wire.response.getvalue().split(b"\r\n\r\n", 1)
        return int(head.split()[1]), result if b"Content-Type: image/" in head else json.loads(result)

    def submit(self, sid, request, **fields):
        return self.request(
            "POST", "/api/sessions/" + sid + "/turns", {"context": CONTEXT, "request": request, **fields}
        )

    def finish(self, sid, tid, target=None):
        url = f"/api/sessions/{sid}/turns/{tid}/events"
        cursor = 0
        for _ in range(30):
            status, view = self.request("GET", url + f"?after={cursor}&wait=1")
            self.assertEqual(status, 200)
            cursor = view["cursor"]
            if view["status"] != "running" or target and target(view):
                return view
        self.fail("fixture did not reach expected status")

    def test_two_native_providers_stream_and_resume_after_restart(self):
        for provider in ("codex", "claude"):
            with self.subTest(provider=provider):
                self.start(provider)
                self.assertEqual(self.request("GET", "/api/runtime")[1]["provider"], provider)
                self.assertEqual(
                    self.request("POST", "/api/sessions", {"domain": "ocean", "provider": "other"})[0], 400
                )
                code, session = self.request("POST", "/api/sessions", {"domain": "ocean"})
                self.assertEqual(code, 201)
                sid = session["id"]
                key = str(uuid4())
                fields = {"client_id": key, "attachments": [{"name": "记录.txt", "text": "现场核对"}]}
                status, turn = self.submit(sid, "问题一", **fields)
                self.assertEqual(status, 202)
                self.assertEqual(self.submit(sid, "问题一", **fields)[1]["id"], turn["id"])
                self.assertEqual(self.submit(sid, "其他问题", **fields)[0], 409)
                view = self.finish(sid, turn["id"])
                self.assertEqual((view["status"], view["text"]), ("completed", "首次答复"), view)
                _, all_events = self.request("GET", f"/api/sessions/{sid}/turns/{turn['id']}/events")
                self.assertGreaterEqual(sum(e["type"] == "text" for e in all_events["events"]), 2)
                self.assertTrue(any(e["type"] == "tool" for e in all_events["events"]))
                self.start(provider)
                self.assertEqual(self.request("GET", "/api/sessions?domain=ocean")[1]["sessions"][0]["id"], sid)
                _, second = self.submit(sid, "继续")
                view = self.finish(sid, second["id"])
                self.assertEqual(view["text"], "续聊 问题一", view)
                code, history = self.request("GET", "/api/sessions/" + sid)
                self.assertEqual(code, 200)
                self.assertEqual(history["turn_count"], 2)
                self.assertEqual(history["turns"][0]["attachments"], fields["attachments"])
                self.assertEqual(history["turns"][0]["context"], CONTEXT)
                self.assertEqual(history["turns"][0]["status"], "completed")

    def test_approvals_cancel_and_failure(self):
        for provider in ("codex", "claude"):
            with self.subTest(provider=provider):
                self.start(provider)
                sid = self.manager.create("ocean")["id"]
                tid = self.submit(sid, "approve")[1]["id"]
                base = f"/api/sessions/{sid}/turns/{tid}"
                view = self.finish(sid, tid, lambda v: v["pending_approval"])
                app = view["pending_approval"]
                self.assertIn("touch artifact", app["detail"])
                self.assertEqual(
                    self.request("POST", base + "/approve", {"approval_id": "stale", "allow": True})[0], 409
                )
                self.assertEqual(
                    self.request("POST", base + "/approve", {"approval_id": app["approval_id"], "allow": False})[
                        0
                    ],
                    200,
                )
                self.assertIn(self.finish(sid, tid)["text"], ("decline", "deny"))
                self.assertEqual(
                    self.request("POST", base + "/approve", {"approval_id": app["approval_id"], "allow": True})[0],
                    409,
                )
                tid = self.submit(sid, "wait")[1]["id"]
                self.assertEqual(self.submit(sid, "busy")[0], 409)
                self.request("POST", f"/api/sessions/{sid}/turns/{tid}/cancel", {})
                self.assertEqual(self.finish(sid, tid)["status"], "cancelled")
                tid = self.submit(sid, "fail")[1]["id"]
                final = self.finish(sid, tid)
                self.assertEqual(final["status"], "failed")
                self.assertIn("认证", final["error"])
                self.assertIsNone(self.manager.detail(sid)["active_turn"])

    def test_binding_scope_and_native_attach(self):
        self.start("codex")
        self.assertEqual(
            self.request("POST", "/api/sessions", {"domain": "ocean"}, origin="http://outside.test")[0], 403
        )
        for env, expected in [
            ({}, "codex"),
            ({"CLAUDECODE": "1"}, "claude"),
            ({"HARNESSGRAD_BASE_AGENT": "claude-code"}, "claude"),
        ]:
            self.assertEqual(bridge.resolve_provider(None, self.work, env), expected)
        (self.work / "harness.json").write_text('{"external_adapter":"claude-code"}')
        self.assertEqual(bridge.resolve_provider(None, self.work, {"CODEX_THREAD_ID": "irrelevant"}), "claude")
        self.assertEqual(bridge.resolve_provider("codex", self.work, {}), "codex")
        launch_dir = self.work / "launcher"
        launch_dir.mkdir()
        (launch_dir / "harness.json").write_text('{"external_adapter":"codex"}')
        self.assertEqual(bridge.resolve_provider(None, self.work, {}, launch_dir), "codex")
        native = str(uuid4())
        sid = self.manager.attach("ocean", native)["id"]
        self.assertEqual(self.manager.attach("ocean", native)["id"], sid)
        with self.assertRaises(bridge.SessionError):
            self.manager.attach("logic", native)
        self.assertEqual(self.submit(sid, "x", attachments=[{"name": "a", "text": "z" * 33000}])[0], 413)
        self.start("claude")
        self.assertEqual(self.request("GET", "/api/sessions/" + sid)[0], 404)

    def test_native_questions_plans_and_outputs(self):
        for provider in ("codex", "claude"):
            with self.subTest(provider=provider):
                self.start(provider)
                sid = self.manager.create("ocean")["id"]
                tid = self.submit(sid, "question")[1]["id"]
                url = f"/api/sessions/{sid}/turns/{tid}"
                form = self.finish(sid, tid, lambda v: v["pending_question"])["pending_question"]
                key = form["questions"][0]["id"]
                self.assertTrue(form["questions"][0]["allow_other"])
                reply = {"question_id": form["question_id"], "answers": {key: ["其他 A"]}}
                self.assertEqual(self.request("POST", url + "/answer", {**reply, "answers": {}})[0], 400)
                self.assertEqual(self.request("POST", url + "/answer", reply)[0], 200)
                self.assertEqual(self.finish(sid, tid)["text"], "其他 A")
                events = self.request("GET", url + "/events")[1]["events"]
                self.assertEqual(next(e for e in events if e["type"] == "plan")["steps"][0]["status"], "completed")
                self.assertIn("result", next(e for e in events if e["type"] == "output")["text"])
                if provider == "codex":
                    self.assertIn("+observed", next(e for e in events if e["type"] == "diff")["text"])
                self.assertEqual(self.request("POST", url + "/answer", reply)[0], 409)

    def test_native_vision_and_private_history(self):
        png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/szAAAAAASUVORK5CYII="
        doc = {"name": "观察.png", "media_type": "image/png", "data": png}
        for provider in ("codex", "claude"):
            with self.subTest(provider=provider):
                self.start(provider)
                sid = self.manager.create("ocean")["id"]
                self.assertEqual(
                    self.submit(sid, "读图", attachments=[{**doc, "media_type": "image/jpeg"}])[0], 400
                )
                self.assertEqual(self.submit(sid, "读图", attachments=[{**doc, "data": "@@@"}])[0], 400)
                self.assertEqual(self.submit(sid, "读图", attachments=[doc] * 3)[0], 413)
                self.assertEqual(
                    self.submit(sid, "读图", attachments=[{**doc, "data": "a" * (3 * 1024 * 1024)}])[0], 413
                )
                status, turn = self.submit(sid, "读图", attachments=[{"name": "notes", "text": "看图"}, doc])
                self.assertEqual(status, 202)
                self.assertEqual(self.finish(sid, turn["id"])["text"], "收到 1 张原生图片")
                self.start(provider)
                history = self.request("GET", f"/api/sessions/{sid}")[1]
                image = history["turns"][0]["attachments"][1]
                self.assertNotIn(png, json.dumps(history))
                self.assertEqual(image["size"], len(base64.b64decode(png)))
                self.assertEqual(self.request("GET", image["url"]), (200, base64.b64decode(png)))
                other = self.manager.create("ocean")["id"]
                self.assertEqual(self.request("GET", image["url"].replace(sid, other))[0], 404)

    def test_terminal_enabled_static_assets_stay_bound_to_launch(self):
        script = self.work / "index.html"
        script.write_text("launch contents")
        (self.root / "outside.js").write_text("outside")
        (self.work / "link.js").symlink_to(self.root / "outside.js")
        server = SimpleNamespace(
            server_address=("127.0.0.1", 8765), static_assets=bridge.static_snapshot(self.work)
        )
        script.write_text("changed after starting")
        for path, expected in [("/", b"launch contents"), ("/link.js", None)]:
            wire = Wire(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:8765\r\n\r\n".encode())
            bridge.OceanHandler(wire, ("127.0.0.1", 1234), server)
            headers, body = wire.response.getvalue().split(b"\r\n\r\n", 1)
            if expected:
                self.assertEqual(body, expected)
            else:
                self.assertEqual(headers.split()[1], b"404")


if __name__ == "__main__":
    if IS_FIXTURE:
        fake(sys.argv[2])
    else:
        unittest.main()
