"""Agent identity checks shared by H0 preparation and recipient runs."""
from __future__ import annotations

import json
import os
from pathlib import Path
import re

from eval.containers.external_runtime import records


_LEGACY_CLI_IDENTITY = {
    "codex": ("codex-agent", "codex"),
    "deepseek-harness": ("deepseek-harness", "dsh-headless"),
    "hermes-agent": ("hermes-agent", "hermes-agent"),
    "oh-my-pi": ("oh-my-pi", "oh-my-pi"),
    "opencode": ("opencode-agent", "opencode"),
    "pi": ("pi", "pi"),
}


def agent_problems(run: Path, point: dict, *, model: str | None,
                   backend: str, endpoint: str, env=None) -> list[str]:
    """Unknown donor facts are not evidence that two agents are comparable."""
    if point.get("shared_from") is not None:
        # The consumer's endpoint does not establish where an inherited score was measured.
        return ["donor point reuses an earlier measurement; specify the original donor "
                "to verify its endpoint identity"]
    try:
        metadata = json.loads((run / "run_meta.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ["donor run_meta.json is missing or unreadable; agent identity is unknown"]
    config = metadata.get("config") if isinstance(metadata, dict) else None
    agent = config.get("agent") if isinstance(config, dict) else None
    if not isinstance(agent, dict):
        agent = {}
    problems = []
    expected = {"agent_model": model, "agent_backend": backend, "endpoint": endpoint}
    for key, field in (("agent_model", "model"), ("agent_backend", "backend"),
                       ("endpoint", "base_url")):
        if field not in agent or agent[field] != expected[key]:
            problems.append(f"measured identity {key} differs from requested configuration or is missing")
    if point.get("measured_by_platform") is not True:
        problems.append("curve does not verify a platform measurement")
    measured = point.get("identity")
    if not isinstance(measured, dict):
        measured = {}
    if "agent_model" not in measured or measured["agent_model"] != model:
        problems.append("curve identity agent_model differs from requested configuration or is missing")
    trace = measured.get("harness_identity")
    if not isinstance(trace, dict):
        trace = {}
    if ("agent_backend" not in measured or
            (measured["agent_backend"] != backend
             and not (backend == "openai" and endpoint and _legacy_openai_trace(measured, trace)))):
        problems.append("curve identity agent_backend differs from requested configuration or is missing")
    if backend == "openai":
        opencode = (any(isinstance(entry, dict) and "opencode" in entry for entry in records(point))
                    or _opencode_trace(trace))
        if opencode:
            wire = (os.environ if env is None else env).get("HG_AGENT_OPENCODE_WIRE", "chat")
            if wire not in ("chat", "responses") or trace.get("wire") != wire:
                problems.append("curve identity OpenCode wire differs from requested configuration or is missing")
    return problems


def _opencode_trace(trace: dict) -> bool:
    if trace.get("harness") not in ("opencode", "opencode-agent"):
        return False
    runtime = trace.get("runtime")
    if isinstance(runtime, dict):
        return runtime.get("schema") in (3, 4) or ("schema" not in runtime and runtime.get("editable") is True)
    # Earlier in-candidate installations recorded the source directly.
    source_sha = trace.get("source_sha256")
    return (trace.get("source_in_candidate") is True and isinstance(trace.get("source"), str)
            and isinstance(source_sha, str) and re.fullmatch(r"[0-9a-f]{64}", source_sha) is not None)


def _legacy_openai_trace(measured: dict, trace: dict) -> bool:
    """Recognize legacy CLI labels after the donor config is checked separately."""
    name = measured.get("harness_name")
    if not isinstance(name, str) or name not in _LEGACY_CLI_IDENTITY:
        return False
    trace_name, old_backend = _LEGACY_CLI_IDENTITY[name]
    if (measured.get("agent_backend") != old_backend or trace.get("harness") != trace_name
            or trace.get("agent_backend") != old_backend):
        return False
    if name == "opencode":
        return _opencode_trace(trace)
    if name == "deepseek-harness":
        return all(isinstance(trace.get(key), str) and trace[key] for key in ("model_patch", "agent_base_url"))
    if name == "codex":
        return True
    version = trace.get("cli_version")
    return isinstance(version, str) and bool(version)


def has_content_admission(point: dict) -> bool:
    """Recognize an admitted portable H0 in already-persisted run records."""
    origin = point.get("shared_from")
    pin = origin.get("attestation_sha256") if isinstance(origin, dict) else None
    return (type(point.get("round")) is int and point["round"] == 0 and isinstance(origin, dict)
            and origin.get("comparability") == "content"
            and origin.get("measurement_origin") in ("platform-measurement", "published-measurement")
            and isinstance(pin, str) and re.fullmatch(r"[0-9a-f]{64}", pin) is not None)
