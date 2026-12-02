"""Bridge the browser integration test's JSON lines to the existing HTTP wire fixture."""

from concurrent.futures import ThreadPoolExecutor
import base64
import json
from pathlib import Path
import sys
from threading import Lock

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_bridge import CONTEXT
from test_sessions import SessionsTest


def serve(provider):
    fixture = SessionsTest()
    fixture.setUp()
    output = Lock()

    def reply(message):
        try:
            code, data = fixture.request(message["method"], message["path"], message.get("body"))
            if isinstance(data, bytes):
                data = {"base64": base64.b64encode(data).decode("ascii")}
        except Exception as exc:
            code, data = 500, {"error": str(exc)}
        with output:
            print(json.dumps({"id": message["id"], "code": code, "data": data}), flush=True)

    try:
        fixture.start(provider)
        print(json.dumps({"context": {**CONTEXT, "variable": "SA"}}), flush=True)
        # Approval, answer and cancel routes must remain available during long polls.
        with ThreadPoolExecutor(max_workers=6) as pool:
            for line in sys.stdin:
                pool.submit(reply, json.loads(line))
    finally:
        fixture.doCleanups()


if __name__ == "__main__":
    serve(sys.argv[1])
