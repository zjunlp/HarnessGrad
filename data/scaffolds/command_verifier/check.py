"""Verifier entrypoint staged after actor exit. Run only inside the files sandbox."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import sys
from pathlib import Path


def load_module(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def complete(prompt):
    transport = load_module("_verifier_transport/tool_transport.py", "_verifier_transport_api")
    reply = transport.call(
        os.environ["HG_JUDGE_SOCKET"],
        "complete",
        {"messages": [{"role": "user", "content": prompt}]},
        timeout_s=None,
        max_line_bytes=None,
    )
    if reply.get("finish_reason") != "stop":
        raise ValueError("incomplete judge response")
    text = reply["content"].strip()
    result = json.loads(text.removeprefix("```json").removeprefix("```").removesuffix("```"))
    if not isinstance(result, dict):
        raise TypeError("invalid judge response")
    return result


def regular(root, name):
    path = root / name
    if Path(name).is_absolute() or ".." in Path(name).parts or path.is_symlink():
        raise ValueError("unsafe submission path")
    if not path.is_file():
        return None
    if path.resolve() != path.absolute() or not path.resolve().is_relative_to(root.resolve()):
        raise ValueError("submission outside working directory")
    return path


def output_files():
    directory = Path("output")
    if directory.is_symlink():
        raise ValueError("invalid output directory")
    if not directory.is_dir():
        return []
    return [
        regular(directory, p.relative_to(directory))
        for p in sorted(directory.rglob("*"))
        if p.is_file()
    ]


def office():
    import pypandoc

    os.environ["PATH"] = str(Path(pypandoc.get_pandoc_path()).parent) + os.pathsep + os.defpath
    return load_module("_harvey_scoring.py", "_verifier_lab")


def main(expected):
    raw = Path("_verifier_case.json").read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise ValueError("private case identity mismatch")
    case = json.loads(raw)
    grader = load_module("_grader.py", "_grader")
    score, evidence = grader.check(case, sys.modules[__name__])
    out = Path("verifier")
    out.mkdir(exist_ok=True)
    evidence["task_id"] = case["task_id"]
    (out / "evidence.json").write_text(json.dumps(evidence, allow_nan=False))
    (out / "reward.txt").write_text(str(score))


if __name__ == "__main__":
    main(sys.argv[1])
