"""Read-only, newline-delimited MCP endpoint for a registered review desk."""

from functools import lru_cache
import importlib.util
import json
from pathlib import Path
import re
import sys


ROOT = Path(__file__).resolve().parent
SCHEMAS = {
    "ocean": "ocean-profile-review/v1",
    "embodied": "embodied-review/v1",
    "science": "science-review/v1",
    "logic": "logic-review/v1",
}
VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")


@lru_cache(maxsize=len(SCHEMAS))
def load_adapter(domain):
    """Only server-owned source files in the fixed registry may be imported."""
    if domain not in SCHEMAS:
        raise ValueError("Unknown review domain")
    path = ROOT / ("ocean_mcp.py" if domain == "ocean" else f"{domain}/tools.py")
    spec = importlib.util.spec_from_file_location("review_tools_" + domain, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    names = [tool["name"] for tool in module.TOOLS]
    if (not names or len(set(names)) != len(names)
            or not all(re.fullmatch(domain + r"_[a-z][a-z0-9_]*", name) for name in names)):
        raise ValueError("Invalid registered tool names for " + domain)
    return module


def validate_snapshot(domain, context):
    if not isinstance(context, dict) or context.get("schema") != SCHEMAS[domain]:
        raise ValueError("Snapshot schema does not match domain " + domain)
    if domain != "ocean":
        if type(context.get("revision")) is not int or context["revision"] < 0:
            raise ValueError("Expected a nonnegative revision")
        if not isinstance(context.get("selection"), str) or not isinstance(context.get("evidence"), list):
            raise ValueError("Expected selection and evidence")
        ids = set()
        for item in context["evidence"]:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str) or not item["id"]:
                raise ValueError("Invalid evidence identity")
            if item["id"] in ids or not isinstance(item.get("label"), str):
                raise ValueError("Invalid evidence label or duplicate identity")
            ids.add(item["id"])
    adapter = load_adapter(domain)
    adapter.validate(context)
    return adapter


class RpcError(Exception):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


class Session:
    def __init__(self, domain, adapter, context):
        self.server_name = "ocean-profile" if domain == "ocean" else domain + "-review"
        self.tools = {tool["name"]: tool for tool in adapter.TOOLS}
        self.call = adapter.call
        self.context = context
        self.version = None
        self.ready = False

    def result(self, method, params):
        if method == "initialize":
            version = params.get("protocolVersion")
            if not isinstance(version, str):
                raise RpcError(-32602, "Expected a protocolVersion")
            self.version = version if version in VERSIONS else VERSIONS[0]
            self.ready = False
            return {"protocolVersion": self.version, "capabilities": {"tools": {}},
                    "serverInfo": {"name": self.server_name, "version": "1.0.0"}}
        if method == "ping":
            return {}
        if not self.ready:
            raise RpcError(-32002, "MCP initialization has not completed")
        if method == "tools/list":
            return {"tools": list(self.tools.values())}
        if method != "tools/call":
            raise RpcError(-32601, "Unknown method")
        name, args = params.get("name"), params.get("arguments", {})
        if not isinstance(name, str) or name not in self.tools:
            raise RpcError(-32602, "Unknown tool for this domain")
        if not isinstance(args, dict):
            raise RpcError(-32602, "Tool arguments must be an object")
        try:
            schema = self.tools[name]["inputSchema"]
            missing = set(schema.get("required", ())) - args.keys()
            if missing:
                raise ValueError("Missing required arguments: " + ", ".join(sorted(missing)))
            if schema.get("additionalProperties") is False and args.keys() - schema.get("properties", {}).keys():
                raise ValueError("Unexpected tool arguments")
            output = self.call(self.context, name, args)
            return {"content": [{"type": "text", "text": json.dumps(output, ensure_ascii=False, allow_nan=False)}],
                    "isError": False}
        except (ValueError, TypeError, KeyError, IndexError, OverflowError) as exc:
            return {"content": [{"type": "text", "text": str(exc)}], "isError": True}

    def handle(self, line):
        req_id = None
        try:
            request = json.loads(line)
            if not isinstance(request, dict) or request.get("jsonrpc") != "2.0" or not isinstance(request.get("method"), str):
                raise RpcError(-32600, "Invalid Request")
            if "id" not in request:
                if request["method"] == "notifications/initialized" and self.version:
                    self.ready = True
                return None
            if type(request["id"]) not in (int, str):
                raise RpcError(-32600, "Invalid request ID")
            req_id = request["id"]
            params = request.get("params", {})
            if not isinstance(params, dict):
                raise RpcError(-32602, "Expected an object for params")
            return {"jsonrpc": "2.0", "id": req_id, "result": self.result(request["method"], params)}
        except (ValueError, UnicodeError, RecursionError):
            return {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}
        except RpcError as exc:
            return {"jsonrpc": "2.0", "id": req_id, "error": {"code": exc.code, "message": str(exc)}}


def serve(domain, source):
    try:
        context = json.loads(Path(source).read_bytes())
        adapter = validate_snapshot(domain, context)
        session = Session(domain, adapter, context)
    except (OSError, KeyError, TypeError, ValueError, IndexError, RecursionError) as exc:
        sys.exit(f"Invalid {domain} review snapshot: {exc}")
    for line in sys.stdin.buffer:
        reply = session.handle(line)
        if reply is not None:
            print(json.dumps(reply, ensure_ascii=True, allow_nan=False), flush=True)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] not in SCHEMAS:
        sys.exit("Usage: case_mcp.py <registered-domain> <review-snapshot.json>")
    serve(sys.argv[1], sys.argv[2])
