"""Exercise a real interactive bash PTY (no model or network connection)."""
from email.message import Message
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "prototype"))
from terminal_runtime import HumanTerminals, TerminalError, handle_terminal_post


class Manager:
    def __init__(self, root):
        self.workspace = root
        self.sessions = {str(uuid4()), str(uuid4())}

    def detail(self, sid):
        if sid not in self.sessions:
            raise TerminalError(404, "会话不存在")
        return {"id": sid}


@unittest.skipUnless(os.name == "posix" and Path("/bin/bash").is_file(), "POSIX PTY and Bash required")
class HumanTerminalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.manager = Manager(Path(tmp.name))
        self.hub = HumanTerminals(self.manager, enabled=True)
        self.addCleanup(self.hub.close)
        self.sid, self.other = self.manager.sessions
        self.token = self.hub.request("connect", {"session":self.sid}, self.hub.launch_key)["token"]
        self.offset = 0

    def open(self):
        self.shell = self.hub.request("open", {"session":self.sid}, self.token)
        self.offset = 0
        self.tail = ""
        return self.shell

    def post(self, kind, **kw):
        if kind == "input":
            kw.setdefault("request_id", str(uuid4()))
        return self.hub.request(kind, {"session":self.sid, "id":self.shell["id"], **kw}, self.token)

    def read_until(self, needle):
        out = self.tail
        end = time.monotonic() + 6
        while time.monotonic() < end and needle not in out:
            result = self.post("read", offset=self.offset)
            self.offset = result["offset"]
            out += result["text"]
        self.assertIn(needle, out, repr(out[-500:]))
        self.tail = out.split(needle,1)[1]
        return out

    def test_loopback_origin_and_unique_token_headers(self):
        body = {"session":self.sid}
        class Handle:
            def send_json(s, status, value):
                s.status, s.value = status, value
            def check_origin(s, require_origin):
                s.assert_origin = require_origin
                if s.headers.get_all("Origin") != ["http://localhost:1234"] or s.headers.get_all("Host") != ["localhost:1234"]:
                    raise TerminalError(403, "bad origin")
        def visit(peer, bind, tokens, origin="http://localhost:1234"):
            h = Handle()
            h.server = SimpleNamespace(server_address=(bind,1234), terminals=self.hub)
            h.client_address = (peer,3000)
            h.headers = Message()
            h.headers["Host"] = "localhost:1234"
            h.headers["Origin"] = origin
            for t in tokens:
                h.headers["X-Harness-Terminal"] = t
            handle_terminal_post(h, "/api/terminal/connect", body)
            return h.status
        key = self.hub.launch_key
        self.assertEqual(visit("127.0.0.1","127.0.0.1",[key]), 200)
        self.assertEqual(visit("192.0.2.1","127.0.0.1",[key]), 403)
        self.assertEqual(visit("127.0.0.1","0.0.0.0",[key]), 403)
        self.assertEqual(visit("127.0.0.1","127.0.0.1",[key], "https://example.invalid"), 403)
        self.assertEqual(visit("127.0.0.1","127.0.0.1",[key,key]), 403)
        self.assertEqual(visit("127.0.0.1","127.0.0.1",[]), 403)

    def test_opt_in_tokens_and_wrong_session(self):
        self.assertEqual(len(self.hub.launch_key),43)
        with self.assertRaises(TerminalError):
            HumanTerminals(self.manager).request("connect", {"session":self.sid}, self.hub.launch_key)
        for sid, token in [(self.other,self.token),(self.sid,self.hub.launch_key),(self.sid,None)]:
            with self.assertRaises(TerminalError):
                self.hub.request("open", {"session":sid}, token)
        with self.assertRaises(TerminalError):
            self.hub.request("connect", {"session":str(uuid4())}, self.hub.launch_key)
        self.assertFalse(self.hub.shells)

    def test_bash_state_interruption_reconnect_and_exit(self):
        target = self.manager.workspace / "subdir"
        target.mkdir()
        self.open()
        self.read_until("$ ")
        unique = str(uuid4())
        self.post("input", text="echo line >> count", request_id=unique)
        self.post("input", text="echo line >> count", request_id=unique)
        with self.assertRaises(TerminalError):
            self.post("input", text="pwd", request_id=unique)
        self.post("input", text="cd subdir")
        self.post("input", text="pwd")
        self.read_until(str(target) + "\r\n")
        self.assertEqual((self.manager.workspace / "count").read_text(), "line\n")
        self.post("input", text="read -r sample")
        self.post("input", text="OBS-7")
        self.post("input", text='printf "value=%s\\n" "$sample"')
        self.read_until("value=OBS-7\r\n")
        self.post("input", text="sleep 15")
        self.read_until("sleep 15\r\n")
        time.sleep(.1)
        self.post("interrupt")
        self.read_until("$ ")
        reopened = self.hub.request("connect", {"session":self.sid}, self.hub.launch_key)
        self.assertEqual(reopened["shell"]["id"], self.shell["id"])
        self.assertEqual(self.hub.request("open", {"session":self.sid},self.token)["id"], self.shell["id"])
        original = self.shell["id"]
        self.assertFalse(self.post("exit")["running"])
        self.open()
        self.assertNotEqual(self.shell["id"], original)
        with self.assertRaises(TerminalError):
            self.hub.request("input", {"session":self.sid,"id":original,"text":"pwd"},self.token)

    def test_output_limit_and_input_validation(self):
        self.open()
        for bad in ["pwd\nwhoami", "\x03", "a" * 2049, None]:
            with self.assertRaises(TerminalError):
                self.post("input", text=bad)
        self.post("input", text="printf '%070000d' 0")
        self.read_until("00000")
        self.read_until("$ ")
        result = self.post("read", offset=0)
        self.assertTrue(result["truncated"])
        self.assertLessEqual(len(result["text"]),65536)
        for offset in (-1, 10**12, False):
            with self.assertRaises(TerminalError):
                self.post("read", offset=offset)


if __name__ == "__main__":
    unittest.main()
