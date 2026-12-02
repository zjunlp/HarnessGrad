"""Read-only MCP tools for one frozen ocean-profile-review/v1 snapshot."""

import json
import math
from pathlib import Path
import sys


VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
UNITS = {"CT": "°C", "SA": "g/kg"}
GRADIENT_UNITS = {"CT": "°C/dbar", "SA": "(g/kg)/dbar"}


def number(value):
    if type(value) not in (float, int):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


class OceanProfile:
    def __init__(self, snapshot):
        if snapshot["schema"] != "ocean-profile-review/v1" or snapshot["otherValuesAdoptedByDefault"] is not True:
            raise ValueError("Unsupported ocean review schema or adoption policy")
        self.profile_id = snapshot["profile"]["id"]
        self.revision = snapshot["revision"]
        if not isinstance(self.profile_id, str) or not self.profile_id or type(self.revision) is not int or self.revision < 0:
            raise ValueError("Invalid profile identity or revision")
        units = snapshot["units"]
        if units["pressureDbar"] != "dbar" or any(units[v] != u or units[v+"Gradient"] != GRADIENT_UNITS[v] for v, u in UNITS.items()):
            raise ValueError("Snapshot units do not match the ocean review schema")
        self.low, self.high = snapshot["pressureWindowDbar"]
        if not number(self.low) or not number(self.high) or self.low > self.high:
            raise ValueError("Invalid pressure window (dbar)")
        self.samples = {}
        self.order = {}
        evidence_ids = set()
        previous = None
        for index, row in enumerate(snapshot["samples"]):
            p = row["pressureDbar"]
            if not number(p) or (previous is not None and p <= previous):
                raise ValueError("Sample pressures must increase strictly in dbar")
            previous = p
            for v in UNITS:
                key = row["evidenceIds"][v]
                if not isinstance(key, str) or not key or key in evidence_ids or not number(row[v]):
                    raise ValueError(f"Invalid {v} observation or evidence ID at {p} dbar")
                evidence_ids.add(key)
            self.samples[p] = row
            self.order[p] = index
        if not self.samples:
            raise ValueError("The snapshot contains no original samples")
        self.decisions = {}
        for entry in snapshot["decisions"]:
            p, v = entry["pressureDbar"], entry["variable"]
            if (not number(p) or p not in self.samples or v not in ("CT", "SA")
                    or (p, v) in self.decisions or type(entry["adopted"]) is not bool or not isinstance(entry["note"], str)):
                raise ValueError("Invalid or duplicate sample decision")
            self.decisions[p, v] = entry

    def sample(self, pressure, variable):
        if not number(pressure):
            raise ValueError("Pressure must be a finite number in dbar")
        if pressure not in self.samples:
            raise ValueError(f"No original sample at {pressure} dbar")
        row = self.samples[pressure]
        decision = self.decisions.get((pressure, variable), {"adopted": True, "note": ""})
        return {"profile_id": self.profile_id, "revision": self.revision, "variable": variable,
                "pressure_dbar": pressure, "raw_value": row[variable], "unit": UNITS[variable],
                "adopted": decision["adopted"], "note": decision["note"],
                "evidence_id": row["evidenceIds"][variable], "in_pressure_window": self.low <= pressure <= self.high}

    def gradient(self, start, end, variable):
        a, b = self.sample(start, variable), self.sample(end, variable)
        unit = GRADIENT_UNITS[variable]
        if not a["in_pressure_window"] or not b["in_pressure_window"]:
            raise ValueError(f"Both endpoints must be within [{self.low}, {self.high}] dbar for a gradient in {unit}")
        if self.order[end] != self.order[start] + 1:
            raise ValueError(f"Use two adjacent original samples in increasing pressure order (dbar) for {unit}")
        excluded = [point["evidence_id"] for point in (a, b) if not point["adopted"]]
        if excluded:
            raise ValueError(f"Excluded endpoint(s) {', '.join(excluded)}; gradient unavailable in {unit}")
        value = (b["raw_value"] - a["raw_value"]) / (end - start)
        if not number(value):
            raise ValueError(f"Gradient is not finite in {unit}")
        return {"profile_id": self.profile_id, "revision": self.revision, "variable": variable, "value": value,
                "unit": unit, "from": a, "to": b}


def tool_spec(name, description, pressures):
    properties = {key: {"type": "number", "description": "Original sample pressure in dbar"} for key in pressures}
    properties["variable"] = {"type": "string", "enum": list(UNITS)}
    return {"name": name, "description": description, "inputSchema": {"type": "object", "properties": properties,
            "required": list(properties), "additionalProperties": False}}


TOOLS = {
    "ocean_sample": tool_spec("ocean_sample", "Look up an original observation, evidence ID, review decision and human note. "
                              "Can inspect samples outside the selected window.", ["pressure_dbar"]),
    "ocean_gradient": tool_spec("ocean_gradient", "Recompute a signed pressure gradient from adjacent original samples "
                                "within the review window. Both endpoints must be adopted for the variable.", ["from_dbar", "to_dbar"]),
}


class RpcError(Exception):
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


class Session:
    def __init__(self, profile):
        self.profile = profile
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
                    "serverInfo": {"name": "ocean-profile", "version": "1.0.0"}}
        if method == "ping":
            return {}
        if not self.ready:
            raise RpcError(-32002, "MCP initialization has not completed")
        if method == "tools/list":
            return {"tools": list(TOOLS.values())}
        if method != "tools/call":
            raise RpcError(-32601, "Unknown method")
        name, args = params.get("name"), params.get("arguments", {})
        if not isinstance(name, str) or name not in TOOLS:
            raise RpcError(-32602, "Unknown ocean tool")
        if not isinstance(args, dict):
            raise RpcError(-32602, "Tool arguments must be an object")
        try:
            required = TOOLS[name]["inputSchema"]["required"]
            if set(args) != set(required):
                raise ValueError("Expected exactly these arguments: " + ", ".join(required))
            v = args["variable"]
            if v not in ("CT", "SA"):
                raise ValueError("Use CT (°C) or SA (g/kg)")
            if name == "ocean_sample":
                output = self.profile.sample(args["pressure_dbar"], v)
            else:
                output = self.profile.gradient(args["from_dbar"], args["to_dbar"], v)
            return {"content": [{"type": "text", "text": json.dumps(output, ensure_ascii=False, allow_nan=False)}],
                    "isError": False}
        except (ValueError, OverflowError) as exc:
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


def main():
    if len(sys.argv) != 2:
        sys.exit("Usage: ocean_mcp.py <review-snapshot.json>")
    try:
        session = Session(OceanProfile(json.loads(Path(sys.argv[1]).read_bytes())))
    except (OSError, KeyError, TypeError, ValueError, RecursionError) as exc:
        sys.exit(f"Invalid ocean review snapshot: {exc}")
    for line in sys.stdin.buffer:
        reply = session.handle(line)
        if reply is not None:
            print(json.dumps(reply, ensure_ascii=True, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
