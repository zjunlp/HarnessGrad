"""Task-local model fixtures for offline runs and smoke tests."""
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from threading import Thread

PROFILE = "chat-completions"
RESPONSES = "responses"
SMOKE_PROFILES = (PROFILE, RESPONSES)
TEST_KEY = "harnessgrad-mock-key"


@contextmanager
def environment(name, env, paths=(), *, profile=PROFILE):
    """Start a loopback server and supply the actor's model configuration."""
    model = env.get("HG_AGENT_MODEL") or f"{name}-mock"
    with serve(model, tuple(paths), profile=profile) as base_url:
        yield {"HG_AGENT_BACKEND": "mock", "HG_AGENT_MODEL": model,
               "HG_AGENT_BASE_URL": base_url, "HG_AGENT_API_KEY": TEST_KEY}


def _responses_stream(model):
    """Return one completed assistant message for the text smoke task."""
    message = {"id": "msg_smoke", "type": "message", "role": "assistant", "status": "completed",
               "content": [{"type": "output_text", "text": "ok", "annotations": []}]}
    response = {"id": "resp_smoke", "object": "response", "model": model, "status": "completed",
                "output": [message], "usage": {"input_tokens": 0, "output_tokens": 0, "total_tokens": 0}}
    events = [
        {"type": "response.created", "response": {"id": response["id"]}},
        {"type": "response.output_item.added", "output_index": 0, "item": message},
        {"type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": "ok"},
        {"type": "response.output_item.done", "output_index": 0, "item": message},
        {"type": "response.completed", "response": response},
    ]
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()


@contextmanager
def serve(model, paths, *, profile=PROFILE):
    route = {PROFILE: "/v1/chat/completions", RESPONSES: "/v1/responses"}[profile]

    class Handler(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, *_args):
            pass

        def do_POST(self):
            if self.path != route:
                self.send_error(404)
                return
            if self.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                self.send_error(401)
                return
            try:
                length = int(self.headers["Content-Length"])
                if length < 0:
                    raise ValueError("negative request length")
                if length > 16 * 1024 * 1024:
                    self.send_error(413)
                    return
                request = json.loads(self.rfile.read(length))
                if request["model"] != model:
                    raise ValueError("unexpected model")
                if profile == RESPONSES:
                    if not isinstance(request["input"], (str, list)):
                        raise ValueError("invalid Responses input")
                    self.reply(_responses_stream(model), "text/event-stream")
                    return
                if not isinstance(request["messages"], list):
                    raise ValueError("unexpected messages")
                tools = request.get("tools", [])
                if not isinstance(tools, list):
                    raise ValueError("unexpected tools")
                completed = {item.get("tool_call_id") for item in request["messages"]
                             if isinstance(item, dict) and item.get("role") == "tool"}
            except (ValueError, KeyError, TypeError):
                self.send_error(400, "Invalid mock model request")
                return
            calls = next((index for index in range(len(paths)) if f"pi_mock_write_{index}" not in completed),
                         len(paths))

            if calls < len(paths):
                functions = [item["function"].get("name") for item in tools
                             if isinstance(item, dict) and isinstance(item.get("function"), dict)]
                name = "write_file" if "write_file" in functions and "write" not in functions else "write"
                tool = {"id": f"pi_mock_write_{calls}", "type": "function",
                        "function": {"name": name, "arguments": json.dumps(
                            {"path": paths[calls], "content": "PI_MOCK_OK"})}}
                reply, reason = {"tool_calls": [tool]}, "tool_calls"
            else:
                reply, reason = {"content": "PI_MOCK_OK"}, "stop"
            header = {"id": f"pi-mock-{calls}", "created": 0, "model": model}
            usage = {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12}

            if request.get("stream") is True:
                header["object"] = "chat.completion.chunk"

                def chunk(delta, finish_reason=None):
                    return {**header, "choices": [{"index": 0, "delta": delta,
                                                   "finish_reason": finish_reason}]}

                delta = reply
                if "tool_calls" in reply:
                    delta = {"tool_calls": [{"index": 0, **reply["tool_calls"][0]}]}
                frames = [chunk({"role": "assistant"}), chunk(delta), chunk({}, reason),
                          {**header, "choices": [], "usage": usage}]
                body = ("".join(f"data: {json.dumps(frame)}\n\n" for frame in frames)
                        + "data: [DONE]\n\n").encode()
                content_type = "text/event-stream"
            else:
                message = {"role": "assistant", "content": None, **reply}
                body = json.dumps({**header, "object": "chat.completion", "usage": usage,
                                   "choices": [{"index": 0, "message": message,
                                                "finish_reason": reason}]}).encode()
                content_type = "application/json"
            self.reply(body, content_type)

        def reply(self, body, content_type):
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1"
        finally:
            server.shutdown()
            worker.join()
