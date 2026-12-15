"""Utilities for pinned, file-based command verifiers."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

from data.scaffolds.declarations import TaskDeclarations, once


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))


def inside(root, relative):
    """Resolve only ordinary files and directories below a trusted data root."""
    rel = Path(relative)
    if rel.is_absolute() or ".." in rel.parts:
        raise ValueError("invalid benchmark-relative path")
    path = root / rel
    if path.resolve(strict=True) != path or not path.resolve().is_relative_to(root):
        raise ValueError(f"unexpected link in input: {rel}")
    return path


def checked(path, expected):
    with path.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != expected:
            raise ValueError(f"source digest mismatch: {path.name}")
    return path


def public_file(root, name, path=None):
    return {"path": path or str(name), "from": str(inside(root, name))}


def public_tasks(rows, metric):
    tasks = [
        {
            "task_id": r["task_id"],
            "goal": r["goal"],
            **({"submission": {"kind": "files", "paths": r["outputs"]}} if r.get("outputs") else {}),
        }
        for r in rows
    ]
    scores = {r["task_id"]: metric for r in tasks}
    if not tasks or len(tasks) != len(scores):
        raise ValueError("empty or duplicate task IDs")
    return tasks, scores


def declarations(name, records, setup, verify, env=None):
    if name not in ("SETUP", "VERIFY", "ENV"):
        raise AttributeError(name)
    build = {
        "SETUP": setup,
        "VERIFY": verify,
        "ENV": env or (lambda row: {"kind": "files", "network": "none"}),
    }
    return TaskDeclarations(records(), build[name])


def inventory(key, root, build):
    return once(("command_verifier", key, str(root)), build)


def archive(repo, revision, name, *, sha256, size):
    return {
        "kind": "http",
        "name": name,
        "version": revision,
        "url": f"https://codeload.github.com/{repo}/tar.gz/{revision}",
        "dst": "_src/" + repo.rsplit("/", 1)[1] + "-" + revision + ".tar.gz",
        "size": f"{size:,} byte archive",
        "sha256": sha256,
        "note": "Prepare the pinned checkout outside the platform. Follow the dataset README before execution.",
    }


def snapshot(repo, revision, name, filename, *, sha256):
    return {
        "kind": "hf-dataset",
        "name": name,
        "version": revision,
        "repo": repo,
        "dst": ".",
        "files": [filename],
        "sha256": {filename: sha256},
        "size": "metadata only",
        "note": "See the dataset README for the complete snapshot and required assets.",
    }


def private_input(name, path):
    return {"path": name, "from": str(path), **({"immutable": True} if path.is_dir() else {})}


def command(case, sources=(), *, grader, judge=None, runtime=None, timeout=600):
    """The platform adds these files only after the task agent exits."""
    raw = json.dumps(case, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(raw.encode()).hexdigest()
    here = Path(__file__).parent
    inputs = [
        private_input("_verifier_check.py", here / "check.py"),
        private_input("_grader.py", grader),
        {"path": "_verifier_case.json", "content": raw},
        *sources,
    ]
    spec = {
        "kind": "command",
        "inputs": inputs,
        "timeout_s": timeout,
        "reward_file": "/verifier/reward.txt",
        "evidence_file": "/verifier/evidence.json",
        "result_contract": {"version": 1, "require_exit_zero": True, "score_range": [0, 1]},
    }
    if judge:
        inputs.append(private_input("_verifier_transport", here.parents[2] / "eval/service"))
        spec["judge"] = judge
    executable = "python3"
    if runtime:
        executable = str(runtime / "bin/python")
        spec["runtime_paths"] = [str(runtime), str(Path(executable).resolve().parents[1])]
    spec["argv"] = [executable, "-I", "-B", "_verifier_check.py", digest]
    return spec
