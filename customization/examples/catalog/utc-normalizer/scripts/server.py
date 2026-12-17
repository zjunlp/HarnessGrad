"""Offline MCP stdio service for converting calendar timestamps to UTC."""

import json
import re
import sys
from datetime import datetime, timedelta


STAMP = re.compile(
    r"(?P<local>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}|\d{8}T\d{6})"
    r"(?:[.,](?P<fraction>\d+))?(?P<zone>Z|[+-]\d{2}(?::?\d{2})?)",
    re.ASCII,
)
TOOL = {
    "name": "normalize_time",
    "description": "将含完整日期、时分秒和明确 UTC 偏移的 ISO 8601 时间戳转换为 UTC，保留全部小数秒位数。",
    "inputSchema": {
        "type": "object",
        "properties": {"timestamp": {"type": "string"}},
        "required": ["timestamp"],
        "additionalProperties": False,
    },
}


def normalize_time(timestamp):
    match = STAMP.fullmatch(timestamp)
    if not match:
        raise ValueError
    local, fraction, zone = match.groups()
    fmt = "%Y-%m-%dT%H:%M:%S" if "-" in local else "%Y%m%dT%H%M%S"
    utc = datetime.strptime(local, fmt)
    if zone != "Z":
        hours = int(zone[1:3])
        minutes = int(zone[-2:]) if len(zone) > 3 else 0
        if hours > 23 or minutes > 59 or (zone[0] == "-" and hours == minutes == 0):
            raise ValueError
        offset = timedelta(hours=hours, minutes=minutes)
        utc = utc - offset if zone[0] == "+" else utc + offset
    # Whole-minute offsets leave the fractional digits unchanged. Keep the
    # original string so trailing zeroes and sub-microsecond precision survive.
    return utc.isoformat() + ("." + fraction if fraction else "") + "Z"


def error(code, message):
    return {"error": {"code": code, "message": message}}


def request(method, params):
    if not isinstance(params, dict):
        return error(-32602, "Invalid parameters")
    if method == "initialize":
        return {"result": {
            "protocolVersion": params.get("protocolVersion", "2024-11-05"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "hg_utc_normalizer", "version": "1.0.0"},
        }}
    if method == "ping":
        return {"result": {}}
    if method == "tools/list":
        return {"result": {"tools": [TOOL]}}
    if method != "tools/call":
        return error(-32601, "Unknown method")
    args = params.get("arguments")
    if (params.get("name") != TOOL["name"] or not isinstance(args, dict)
            or set(args) != {"timestamp"} or not isinstance(args["timestamp"], str)):
        return error(-32602, "Expected normalize_time with one string argument timestamp")
    try:
        text = normalize_time(args["timestamp"])
        failed = False
    except (ValueError, OverflowError):
        text = "无法转换。请核对日期、时分秒、时区偏移和换算后的年份范围。"
        failed = True
    return {"result": {"content": [{"type": "text", "text": text}], "isError": failed}}


def serve():
    for line in sys.stdin.buffer:
        try:
            message = json.loads(line.decode("utf-8"))
        except (ValueError, RecursionError):
            response = {"id": None, **error(-32700, "Invalid JSON")}
        else:
            if (not isinstance(message, dict) or message.get("jsonrpc") != "2.0"
                    or not isinstance(message.get("method"), str)):
                response = {"id": None, **error(-32600, "Invalid request")}
            elif "id" not in message:
                continue
            else:
                response = {"id": message["id"], **request(message["method"], message.get("params", {}))}
        print(json.dumps({"jsonrpc": "2.0", **response}), flush=True)


if __name__ == "__main__":
    serve()
