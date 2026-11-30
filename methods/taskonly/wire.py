"""Bounded, signed JSON messages. The job ID, direction and version are authenticated."""
from functools import lru_cache
import hashlib
import hmac
import json
import os
import re
import sys
from pathlib import Path

VERSION = "taskonly-v2"
LIMIT = 32 << 20


def key():
    value = Path(os.environ["HG_TASK_WORKER_TOKEN_FILE"]).read_bytes().strip()
    if len(value) < 32:
        raise ValueError("task worker key must contain at least 32 bytes")
    return value


def job_id(value):
    if not re.fullmatch(r"j[0-9a-f]{32}", value):
        raise ValueError("invalid job ID")
    return value


def signature(payload, secret, kind, identity):
    if kind not in {"trial", "result"} or len(secret) < 32 or len(payload) > LIMIT:
        raise ValueError("invalid task worker envelope")
    prefix = f"{VERSION}/{kind}/{job_id(identity)}/".encode("ascii")
    return hmac.digest(secret, prefix + payload, hashlib.sha256)


def encode(value, secret, kind, identity):
    payload = json.dumps(value, separators=(",", ":"), allow_nan=False).encode()
    return signature(payload, secret, kind, identity) + payload


def decode(raw, secret, kind, identity):
    digest, payload = raw[:32], raw[32:]
    if not hmac.compare_digest(digest, signature(payload, secret, kind, identity)):
        raise ValueError("invalid task worker signature")
    return json.loads(payload)


def model_binding():
    from harnessgrad import config
    agent = config.current().agent
    # The route may contain private URL components. Compare it by digest only.
    return {"backend": agent.backend, "model": agent.model,
            "route_digest": hashlib.sha256(agent.base_url.encode()).hexdigest()}


RESULT_FIELDS = frozenset("""
    task_id answer trace exit_code stderr sandbox sandbox_envelope verdict env_usage
    harness_runtime_identity harness_runtime runtime_services runtime_boundary model_gateway
    web_gateway identity invalid
""".split())


def trial_result(answer, tid, tree, context):
    if (not isinstance(answer, dict) or set(answer) != {"tree", "context", "dispatch", "result"}
            or answer["tree"] != tree or answer["context"] != context
            or answer["dispatch"] not in ("dispatched", "not_dispatched", "unknown")):
        raise ValueError("unexpected worker receipt")
    result = answer["result"]
    if (not isinstance(result, dict) or set(result) - RESULT_FIELDS or result.get("task_id") != tid
            or not isinstance(result.get("trace"), str)
            or not isinstance(result.get("verdict") or result.get("invalid"), dict)):
        raise ValueError("unexpected worker trial result")
    return result


def digest(value):
    payload = json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    return hashlib.sha256(payload).hexdigest()


@lru_cache(maxsize=1)
def executor_digest():
    """Fingerprint the installed execution implementation once per process."""
    root = Path(__file__).resolve().parents[2]
    files = {}
    for name in ("eval", "harnessgrad", "data/scaffolds", "methods/taskonly"):
        for path in sorted((root / name).rglob("*.py")):
            files[str(path.relative_to(root))] = hashlib.sha256(path.read_bytes()).hexdigest()
    return digest([sys.version, files])
