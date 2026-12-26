// The model supplies a pure Python function. The generated file is a complete
// stdio server so the ZIP needs no SDK, package installation or host callback.
export function mcpScript(name: string, description: string, handler: string) {
  if (typeof handler !== 'string' || !/^[ \t]*def\s+handle\s*\(/m.test(handler))
    throw new Error('MCP handler 应是完整的 Python 函数 def handle(text)，返回文本或 JSON 值。')
  return `
${handler.trimEnd()}

import contextlib as _contextlib
import io as _io
import json as _json
import sys as _sys

_SERVER = {"name": ${JSON.stringify(name)}, "version": "1.0.0"}
_TOOL = {
    "name": "run",
    "description": ${JSON.stringify(description.trim())},
    "inputSchema": {
        "type": "object",
        "properties": {"input": {"type": "string"}},
        "required": ["input"],
        "additionalProperties": False,
    },
}


def _request(method, params):
    if not isinstance(params, dict):
        return {"error": {"code": -32602, "message": "Invalid parameters"}}
    if method == "initialize":
        return {"result": {
            "protocolVersion": params.get("protocolVersion", "2024-11-05"),
            "capabilities": {"tools": {}},
            "serverInfo": _SERVER,
        }}
    if method == "ping":
        return {"result": {}}
    if method == "tools/list":
        return {"result": {"tools": [_TOOL]}}
    if method != "tools/call":
        return {"error": {"code": -32601, "message": "Unknown method"}}
    args = params.get("arguments")
    if (params.get("name") != "run" or not isinstance(args, dict)
            or set(args) != {"input"} or not isinstance(args["input"], str)):
        return {"error": {"code": -32602, "message": "Expected run with a single string input"}}
    try:
        with _contextlib.redirect_stdout(_io.StringIO()):
            value = handle(args["input"])
            text = value if isinstance(value, str) else _json.dumps(value, ensure_ascii=False, allow_nan=False)
        failed = False
    except Exception:
        text = "The tool could not process the input."
        failed = True
    return {"result": {"content": [{"type": "text", "text": text}], "isError": failed}}


def _serve():
    for line in _sys.stdin:
        try:
            message = _json.loads(line)
        except ValueError:
            response = {"id": None, "error": {"code": -32700, "message": "Invalid JSON"}}
        else:
            if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
                response = {"id": None, "error": {"code": -32600, "message": "Invalid request"}}
            elif "id" not in message:
                continue
            else:
                response = {"id": message["id"], **_request(message["method"], message.get("params", {}))}
        print(_json.dumps({"jsonrpc": "2.0", **response}), flush=True)


if __name__ == "__main__":
    _serve()
`.trimStart()
}
