#!/usr/bin/env python3
"""Run one task through Oh My Pi's headless JSON mode."""
from __future__ import annotations

import json
from pathlib import Path
import sys

if __package__:
    from . import omp_runtime
    from base_harness.pi import task_support
else:
    directory = Path(__file__).resolve().parent
    if not (directory / "task_support.py").is_file():
        raise SystemExit("Prepare a copy with harnessgrad harness install oh-my-pi")
    sys.path.insert(0, str(directory))
    import omp_runtime
    import task_support


def _configure(home, model, endpoint, env):
    context = int(env.get("HG_AGENT_CONTEXT_WINDOW", "32768"))
    output = int(env.get("HG_AGENT_MAX_OUTPUT_TOKENS", env.get("HG_AGENT_MAX_TOKENS", "8192")))
    if not 0 < output <= context:
        raise ValueError("Oh My Pi token budget must satisfy 0 < max output <= context window")
    models = {"providers": {"harnessgrad": {
        "baseUrl": endpoint, "api": "openai-completions", "apiKey": "HG_AGENT_API_KEY",
        "models": [{"id": model, "name": model, "input": ["text"], "reasoning": False,
                    "contextWindow": context, "maxTokens": output}],
    }}}
    settings = {"compaction": {"enabled": False}, "retry": {"enabled": False},
                "providers": {"cacheWarming": "off"}}
    # JSON is a valid YAML subset. The release uses the .yml filenames.
    (home / "models.yml").write_text(json.dumps(models), encoding="utf-8")
    (home / "config.yml").write_text(json.dumps(settings), encoding="utf-8")


def _argv(model):
    return ["-p", "--mode", "json", "--model", "harnessgrad/" + model,
            "--no-session", "--offline", "--no-title", "--no-tools",
            "--tools", "read,bash,edit,write", "--no-context-files", "--no-rules",
            "--no-skills", "--no-lsp", "--no-pty", "--no-prewalk"]


def run(task, work):
    return task_support.run(task, work, name="oh-my-pi", harness=Path(__file__).resolve().parent,
                            resolve=omp_runtime.resolve, configure=_configure, cli_args=_argv,
                            timeout_key="HG_AGENT_OMP_TIMEOUT_S", terminal_event="agent_end")


if __name__ == "__main__":
    raise SystemExit(task_support.main(run))
