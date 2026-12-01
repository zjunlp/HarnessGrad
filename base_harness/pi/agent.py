#!/usr/bin/env python3
"""Run one task through Pi's native headless CLI."""
from __future__ import annotations

import json
from pathlib import Path
import sys

if __package__:
    from . import pi_runtime, task_support
else:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import pi_runtime
    import task_support


def _configure(home, model, endpoint, env):
    context = int(env.get("HG_AGENT_CONTEXT_WINDOW", "32768"))
    output = int(env.get("HG_AGENT_MAX_OUTPUT_TOKENS", env.get("HG_AGENT_MAX_TOKENS", "8192")))
    if not 0 < output <= context:
        raise ValueError("Pi token budget must satisfy 0 < max output <= context window")
    models = {"providers": {"harnessgrad": {
        "baseUrl": endpoint, "api": "openai-completions", "apiKey": "$HG_AGENT_API_KEY",
        "models": [{"id": model, "contextWindow": context, "maxTokens": output}],
    }}}
    settings = {"compaction": {"enabled": False}, "retry": {"enabled": False}, "cacheWarming": "off"}
    (home / "models.json").write_text(json.dumps(models), encoding="utf-8")
    (home / "settings.json").write_text(json.dumps(settings), encoding="utf-8")


def _argv(model):
    return ["--mode", "json", "--provider", "harnessgrad", "--model", model,
            "--no-session", "--offline", "--no-approve", "--no-context-files",
            "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes",
            "--no-mcp", "--tools", "read,bash,edit,write"]


def run(task, work):
    return task_support.run(task, work, name="pi", harness=Path(__file__).resolve().parent,
                            resolve=pi_runtime.resolve, configure=_configure, cli_args=_argv,
                            timeout_key="HG_AGENT_PI_TIMEOUT_S", terminal_event="agent_settled")


def main():
    return task_support.main(run)


if __name__ == "__main__":
    raise SystemExit(main())
