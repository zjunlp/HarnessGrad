"""Offline, socket-free HTTP-to-CLI integration tests for the domain review desks."""
import importlib.util
import io
import json
import os
import shlex
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


TEST_FILE = Path(__file__).resolve()
SERVER_PATH = TEST_FILE.parents[1] / "prototype" / "server.py"
spec = importlib.util.spec_from_file_location("ocean_review_server", SERVER_PATH)
bridge = importlib.util.module_from_spec(spec)
with patch.object(sys, "path", [str(SERVER_PATH.parent), *sys.path]):
    spec.loader.exec_module(bridge)

ORIGIN = "http://127.0.0.1:8765"
VERSIONS = {"codex": "0.172.0", "claude": "2.1.111"}
CONTEXT = {
    "schema": "ocean-profile-review/v1", "profile": {"id": "A"}, "selectedPressureDbar": 10,
    "reviewNote": "标注明确单位", "revision": 3,
    "otherValuesAdoptedByDefault": True, "pressureWindowDbar": [0, 10],
    "units": {"pressureDbar": "dbar", "CT": "°C", "SA": "g/kg",
              "CTGradient": "°C/dbar", "SAGradient": "(g/kg)/dbar"},
    "samples": [
        {"pressureDbar": 0, "CT": 12, "SA": 35, "evidenceIds": {"CT": "A@0:CT", "SA": "A@0:SA"}},
        {"pressureDbar": 10, "CT": 11, "SA": 35.1, "evidenceIds": {"CT": "A@10:CT", "SA": "A@10:SA"}},
    ],
    "decisions": [{"pressureDbar": 10, "variable": "SA", "adopted": False, "note": "标注明确单位"}],
}


def request_body(question="核对缺测"):
    return json.dumps({"request": question, "context": CONTEXT}, ensure_ascii=False).encode()


def call_domain_server(command):
    messages = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
        {"method": "notifications/initialized"},
        {"id": 2, "method": "tools/list"},
        {"id": 3, "method": "tools/call",
         "params": {"name": "ocean_sample", "arguments": {"variable": "SA", "pressure_dbar": 10}}},
        {"id": 4, "method": "tools/call", "params": {"name": "ocean_gradient",
         "arguments": {"variable": "CT", "from_dbar": 0, "to_dbar": 10}}},
    ]
    stream = "".join(json.dumps({"jsonrpc": "2.0", **row}) + "\n" for row in messages)
    proc = subprocess.run(command, input=stream, text=True, capture_output=True, timeout=5, check=True)
    results = {row["id"]: row["result"] for row in map(json.loads, proc.stdout.splitlines())}
    assert [v["name"] for v in results[2]["tools"]] == ["ocean_sample", "ocean_gradient"]
    sample = json.loads(results[3]["content"][0]["text"])
    assert (sample["adopted"], sample["note"], sample["evidence_id"]) == (False, "标注明确单位", "A@10:SA")
    gradient = json.loads(results[4]["content"][0]["text"])
    assert gradient["value"] == -0.1 and gradient["unit"] == "°C/dbar"
    return gradient


def emulate_cli(provider, args):
    """Executed only through test-owned temporary commands created in setUp."""
    if args == ["--version"]:
        print(provider, VERSIONS[provider])
        return 0
    message = json.load(sys.stdin)
    domain = next(key for key, schema in bridge.SCHEMAS.items() if message["context"]["schema"] == schema)
    if domain == "ocean":
        assert message["context"] == CONTEXT
    tools = list(bridge.tool_names(domain))
    assert "TEST_UNRELATED_VAR" not in os.environ
    snapshot = Path.cwd() / "snapshot.json"
    assert list(Path.cwd().iterdir()) == [snapshot] and json.loads(snapshot.read_text()) == message["context"]
    assert snapshot.stat().st_mode & 0o777 == 0o400
    (Path(os.environ["PATH"]) / "snapshot-path").write_text(str(snapshot))
    rules = (SERVER_PATH.parent / ("ocean-brief.md" if domain == "ocean" else f"{domain}/brief.md")).read_text()
    if provider == "codex":
        prefix = "developer_instructions="
        injected = next(arg for arg in args if arg.startswith(prefix))
        assert json.loads(injected[len(prefix):]).startswith(rules)
        assert args[args.index("--sandbox") + 1] == "read-only"
        assert "--ignore-user-config" in args
        assert any(args[i:i + 2] == ["--disable", "shell_tool"] for i in range(len(args) - 1))
        entry = next(s for s in args if s.startswith("mcp_servers={" + domain + "={command="))
        decoder = json.JSONDecoder()
        interpreter = decoder.raw_decode(entry.split("command=", 1)[1])[0]
        cli_args = decoder.raw_decode(entry.split(",args=", 1)[1])[0]
        assert decoder.raw_decode(entry.split(",enabled_tools=", 1)[1])[0] == tools
        assert 'required=true,default_tools_approval_mode="approve"' in entry
    else:
        assert args[args.index("--system-prompt") + 1].startswith(rules)
        assert args[args.index("--tools") + 1] == "" and "--strict-mcp-config" in args
        servers = json.loads(args[args.index("--mcp-config") + 1])["mcpServers"]
        assert set(servers) == {domain} and servers[domain]["type"] == "stdio"
        interpreter, cli_args = servers[domain]["command"], servers[domain]["args"]
        index = args.index("--allowedTools") + 1
        assert args[index:index + len(tools)] == [f"mcp__{domain}__{name}" for name in tools]
    if message["request"] == "认证失败":
        print("unauthorized test_private_diagnostic", file=sys.stderr)
        return 1
    if message["request"] == "超时":
        time.sleep(30)
    assert cli_args[-1] == str(snapshot)
    if domain == "ocean":
        gradient = call_domain_server([interpreter, *cli_args])
        reply = f'按 {gradient["from"]["evidence_id"]} 与 {gradient["to"]["evidence_id"]} 算得 {gradient["value"]} {gradient["unit"]}'
        tool = "ocean_gradient"
    else:
        operation = json.loads(message["request"])
        tool = operation["name"]
        assert tool in tools
        messages = [
            {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-11-25"}},
            {"method": "notifications/initialized"}, {"id": 2, "method": "tools/list"},
            {"id": 3, "method": "tools/call", "params": operation},
            {"id": 4, "method": "tools/call", "params": {"name": "ocean_sample", "arguments": {}}},
        ]
        stream = "".join(json.dumps({"jsonrpc": "2.0", **msg}) + "\n" for msg in messages)
        proc = subprocess.run([interpreter, *cli_args], input=stream, text=True,
                              capture_output=True, timeout=5, check=True)
        frames = {frame["id"]: frame for frame in map(json.loads, proc.stdout.splitlines())}
        assert [row["name"] for row in frames[2]["result"]["tools"]] == tools
        assert frames[4]["error"]["code"] == -32602
        result = frames[3]["result"]
        assert not result["isError"], result
        reply = result["content"][0]["text"]
    if provider == "codex":
        call = {"type": "mcp_tool_call", "server": domain, "tool": tool, "arguments": {"private": "internal_only"}}
        events = [{"type": "thread.started"}, {"type": "turn.started"}, {"type": "item.started", "item": call},
                  {"type": "item.completed", "item": call},
                  {"type": "item.completed", "item": {"type": "agent_message", "text": reply}}, {"type": "turn.completed"}]
    else:
        call = {"type": "tool_use", "id": "call1", "name": f"mcp__{domain}__{tool}", "input": {"private": "internal_only"}}
        result = {"type": "tool_result", "tool_use_id": "call1", "content": "internal_only"}
        events = [{"type": "system", "subtype": "init"}, {"type": "assistant", "message": {"content": [call]}},
                  {"type": "user", "message": {"content": [result]}},
                  {"type": "result", "subtype": "success", "is_error": False, "result": reply}]
    if message["request"] == "不完整的回执":
        events.pop()
    for event in events:
        print(json.dumps(event, ensure_ascii=False))
    return 0


class Wire:
    """The standard HTTP handler reads a raw request and writes a raw response."""
    def __init__(self, data):
        self.request = io.BytesIO(data)
        self.response = io.BytesIO()

    def makefile(self, *args):
        return self.request

    def sendall(self, data):
        self.response.write(data)


def exchange(method, path, body=b"", origin=ORIGIN, host="127.0.0.1:8765", media="application/json"):
    headers = [f"{method} {path} HTTP/1.1", f"Host: {host}", f"Content-Type: {media}",
               f"Content-Length: {len(body)}"]
    if origin:
        headers.append(f"Origin: {origin}")
    wire = Wire(("\r\n".join(headers) + "\r\n\r\n").encode() + body)
    server = SimpleNamespace(server_address=("127.0.0.1", 8765), cli_versions=VERSIONS)
    bridge.OceanHandler(wire, ("127.0.0.1", 4000), server)
    head, result = wire.response.getvalue().split(b"\r\n\r\n", 1)
    return int(head.split()[1]), result


class CliFixtureTestCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory(prefix="ocean-bridge-test-")
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        for provider in VERSIONS:
            binary = self.root / provider
            argv = shlex.join([sys.executable, "-I", "-B", str(TEST_FILE), "--emulate-cli", provider])
            binary.write_text(f'#!/bin/sh\nexec {argv} "$@"\n')
            binary.chmod(0o700)
        # The test child can find only its fixture binaries and starts without model credentials.
        clean_env = patch.dict(os.environ, {"PATH": str(self.root), "TEST_UNRELATED_VAR": "sentinel"}, clear=True)
        clean_env.start()
        self.addCleanup(clean_env.stop)


class BridgeTests(CliFixtureTestCase):
    def test_public_routes_and_status(self):
        for path, status in [("/", 200), ("/index.html", 200), ("/profiles.js", 200), ("/server.py", 404),
                             ("/../outside.json", 404), ("/%2E%2E/other.json", 404)]:
            with self.subTest(path=path):
                self.assertEqual(exchange("GET", path)[0], status)
        status, data = exchange("GET", "/api/status")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(data), {"codex_available": True, "version": VERSIONS["codex"],
                                           "claude_available": True, "claude_version": VERSIONS["claude"]})
        for provider, version in VERSIONS.items():
            with self.subTest(provider=provider):
                self.assertEqual(bridge.cli_version(provider), version)

    def test_reject_invalid_origin_format_and_input(self):
        cases = [(dict(origin="https://example.org"), 403), (dict(origin=None), 403),
                 (dict(host="example.org"), 403), (dict(media="text/plain"), 415),
                 (dict(body=b"{"), 400), (dict(body=b" " * (bridge.MAX_BODY + 1)), 413),
                 (dict(body=b'{"request":"","context":{"pressure":1}}'), 400),
                 (dict(body=b'{"request":"review","context":{"schema":"bad"}}'), 400)]
        for inputs, expected in cases:
            with self.subTest(fields=tuple(inputs), status=expected):
                status, data = exchange("POST", "/api/codex", **({"body": request_body()} | inputs))
                self.assertEqual(status, expected)
                self.assertIn("error", json.loads(data))

    def test_domain_context_and_receipt(self):
        expected_events = {"codex": ["thread.started", "turn.started", "item.started", "item.completed", "item.completed", "turn.completed"],
                           "claude": ["system", "assistant", "user", "result"]}
        for provider in VERSIONS:
            with self.subTest(provider=provider):
                status, data = exchange("POST", "/api/" + provider, request_body())
                self.assertEqual(status, 200, data)
                result = json.loads(data)
                self.assertEqual((result["provider"], result["text"]), (provider, "按 A@0:CT 与 A@10:CT 算得 -0.1 °C/dbar"))
                self.assertEqual([event["type"] for event in result["events"]], expected_events[provider])
                labels = [event["label"] for event in result["events"]]
                self.assertIn("开始调用 ocean_gradient", labels)
                self.assertIn("工具回执 ocean_gradient", labels)
                self.assertNotIn(b"internal_only", data)
                self.assertFalse(Path((self.root / "snapshot-path").read_text()).exists())

    def test_incomplete_and_failed_runs(self):
        for provider in VERSIONS:
            with self.subTest(provider=provider):
                status, data = exchange("POST", "/api/" + provider, request_body("认证失败"))
                self.assertEqual(status, 502)
                self.assertIn("登录", json.loads(data)["error"])
                self.assertNotIn(b"test_private_diagnostic", data)
                self.assertEqual(exchange("POST", "/api/" + provider, request_body("不完整的回执"))[0], 502)

    def test_missing_cli_and_timeout(self):
        for provider in VERSIONS:
            with self.subTest(provider=provider):
                with patch.dict(os.environ, {"PATH": str(self.root / "missing")}):
                    self.assertIsNone(bridge.cli_version(provider))
                    self.assertEqual(exchange("POST", "/api/" + provider, request_body())[0], 503)
                with patch.object(bridge, "TIMEOUT", 0.25):
                    self.assertEqual(exchange("POST", "/api/" + provider, request_body("超时"))[0], 504)
                # After the timed-out process exits, the next request can use the same bridge.
                self.assertEqual(exchange("POST", "/api/" + provider, request_body())[0], 200)

    def test_domain_routes_reject_foreign_snapshots(self):
        for domain in ("embodied", "science", "logic"):
            for provider in VERSIONS:
                with self.subTest(domain=domain, provider=provider):
                    status, result = exchange("POST", f"/api/{domain}/{provider}", request_body())
                    self.assertEqual(status, 400)
                    self.assertIn("领域", json.loads(result)["error"])
        for url in ("/api/other/codex", "/api/science/other"):
            self.assertEqual(exchange("POST", url, request_body())[0], 404)
        self.assertEqual(exchange("POST", "/api/ocean/codex", request_body())[0], 200)

    def test_conflicting_request(self):
        with bridge.ONE_REVIEW:
            self.assertEqual(exchange("POST", "/api/codex", request_body())[0], 409)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--emulate-cli"]:
        sys.exit(emulate_cli(sys.argv[2], sys.argv[3:]))
    unittest.main()
