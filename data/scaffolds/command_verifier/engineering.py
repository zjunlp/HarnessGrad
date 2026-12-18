import json
import math
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def engineering_score(case, metrics):
    if metrics.get("error"):
        raise RuntimeError("upstream evaluator reported an error")
    if case["kind"] == "engdesign":
        if type(metrics.get("passed")) is not bool:
            raise ValueError("missing EngDesign verdict")
        return float(metrics["passed"])
    if metrics.get("valid") not in (0, 1):
        raise ValueError("missing Frontier validity")
    if not metrics["valid"]:
        return 0.0
    score = metrics["combined_score"]
    if type(score) not in (int, float) or not math.isfinite(score):
        raise ValueError("invalid native objective")
    if not case.get("medals") or len(case["medals"]) != 3:
        raise ValueError("missing medal thresholds")
    return next(
        (
            credit
            for mark, credit in zip(case["medals"], [1.0, 0.67, 0.33])
            if mark is not None and score >= mark
        ),
        0.0,
    )


def check(case, tools):
    if case["kind"] == "frontier_eng" and case.get("medals") is None:
        raise ValueError("no published v1 medal thresholds")
    source = tools.regular(Path.cwd(), case["dest"])
    if not source:
        return 0.0, {"no_submission": True}
    with tempfile.TemporaryDirectory() as temp:
        work = Path(temp) / case["task_id"]
        if case["kind"] == "frontier_eng":
            root = Path(temp) / "repo"
            (root / "frontier_eval").mkdir(parents=True)
            for index, rel in enumerate(case["support"]):
                shutil.copytree(f"_verifier_support_{index}", root / rel)
            work = root / "benchmarks" / case["task_rel"]
        shutil.copytree("_verifier_native", work)
        dest = work / case["dest"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, dest)
        metrics = work / "metrics.json"
        metrics.unlink(missing_ok=True)
        if case["kind"] == "engdesign":
            # Call the evaluator directly. The upstream shell wrapper fabricates a zero on crashes.
            cmd = [
                sys.executable,
                "frontier_eval/evaluate_submission.py",
                "--candidate",
                str(dest),
                "--benchmark-dir",
                str(work),
                "--metrics-out",
                str(metrics),
                "--artifacts-out",
                str(work / "artifacts.json"),
                "--task-timeout-s",
                "180",
            ]
        else:
            cmd = [
                part.format(
                    python=sys.executable,
                    benchmark=work,
                    candidate=dest,
                    repo_root=root,
                    benchmark_source=Path("_verifier_native").resolve(),
                )
                for part in shlex.split(case["command"], comments=True)
            ]
        env = {
            "PATH": str(Path(sys.executable).parent) + os.pathsep + os.defpath,
            "HOME": temp,
            "PYTHONNOUSERSITE": "1",
            "OPENBLAS_NUM_THREADS": "1",
        }
        if case["kind"] == "frontier_eng":
            env["FRONTIER_ENGINEERING_ROOT"] = str(root)
            # The Octave validator emits a Chinese completion marker.
            env["LANG"] = env["LC_ALL"] = "C.UTF-8"
            if case.get("octave"):
                env["FRONTIER_EVAL_UNIFIED_OCTAVE_EXECUTABLE"] = str(
                    Path(case["octave"]) / "bin/octave-cli"
                )
            if case.get("malloc_wasm"):
                env["FRONTIER_MALLOC_TOOLCHAIN"] = case["malloc_wasm"]
        subprocess.run(cmd, cwd=work, env=env, check=True, stdout=subprocess.DEVNULL)
        result = json.loads(metrics.read_text())
        return engineering_score(case, result), {
            "valid": result.get("valid"),
            "combined_score": result.get("combined_score"),
        }
