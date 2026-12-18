"""Run the EngDesign DGM study and score frozen harnesses on Frontier-Eng v1."""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from statistics import mean
from urllib.parse import urlsplit

from data.datasets import frontier_eng
from harnessgrad.experiment.config import load, to_argv
from harnessgrad.improvers.resolver import resolve

ROOT = Path(__file__).resolve().parents[2]
RECIPE = ROOT / "experiments/rsi-engdesign.json"
EXCLUDED = {
    "frontier__StructuralOptimization__PyMOTOSIMPCompliance",
    "frontier__SingleCellAnalysis__predict_modality",
}
FRONTIER_SHA = "794d9cc7071c3c74fb35e10bf79d19881abdac8e82c0f03a4f957ecd104394c0"


def frontier_ids():
    ids = sorted(
        row["task_id"] for row in frontier_eng.ROSTER if row["task_id"] not in EXCLUDED
    )
    if hashlib.sha256(json.dumps(ids).encode()).hexdigest() != FRONTIER_SHA:
        raise ValueError("Frontier-Eng selection changed")
    return ids


def required(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise ValueError(f"Set {name}")
    return value


def executable(path):
    if not path.is_file() or not os.access(path, os.X_OK):
        raise ValueError(f"Missing executable: {path}")


def check_actor(harness):
    name = harness["name"]
    if name == "codex":
        if harness.get("_codex_runtime", {}).get("version") != "codex-cli 0.177.3":
            raise ValueError("Bind the Codex study harness to 0.177.3")
    elif name in {"deepseek-harness", "miniswe"}:
        url = urlsplit(required("HG_AGENT_BASE_URL"))
        if (
            url.scheme != "http"
            or not url.hostname
            or url.username
            or url.password
            or url.query
            or url.fragment
        ):
            raise ValueError(
                "Use a trusted local HTTP model gateway for the native files sandbox"
            )
    else:
        raise ValueError(f"Unsupported engineering harness: {name}")


def resources(stage):
    if stage == "train":
        runtime = Path(required("HG_DATA_ENGDESIGN_RUNTIME"))
        executable(runtime / "bin/python")
        for tool in ("iverilog", "vvp", "ffmpeg", "octave-cli"):
            if not shutil.which(tool, path=f"{runtime}/bin:{os.defpath}"):
                raise ValueError(f"Missing EngDesign dependency: {tool}")
        return
    device = required("HG_VERIFIER_NVIDIA_DEVICE")
    if not device.isdecimal() or not Path(f"/dev/nvidia{device}").is_char_device():
        raise ValueError("Allocate a physical NVIDIA device to the verifier")
    executable(Path(required("HG_DATA_FRONTIER_OCTAVE")) / "bin/octave-cli")
    wasm = Path(required("HG_DATA_FRONTIER_WASM"))
    executable(wasm / "wasi-sdk-34.0-x86_64-linux/bin/clang")
    if not (wasm / "wasmtime-v48.0.2-x86_64-linux-c-api/lib/libwasmtime.so").is_file():
        raise ValueError("Missing Wasmtime C API")
    rows = {r["task_id"]: r for r in frontier_eng.records()}
    for task in frontier_ids():
        row = rows[task]
        if row["medals"] is None:
            raise ValueError(f"Missing medal thresholds: {task}")
        executable(
            frontier_eng.DATASET_ROOT
            / ".venvs"
            / row["frontier"]["env_name"]
            / "bin/python"
        )
        if (
            row["domain"] == "Aerodynamics"
            and not (row["src"] / "references/car_surface_points.npy").is_file()
        ):
            raise ValueError("Missing PhySense assets")


def eval_id(run, i):
    return f"{run}-frontier45-h{i}"


def eval_flags(run, i, model, harness):
    return to_argv(
        {
            "dataset": "frontier_eng",
            "harness": harness,
            "agent_model": model,
            "agent_backend": "openai",
            "side": "eval",
            "sampling": "all",
            "split": "official",
            "rounds": 0,
            "from_run": run,
            "from_round": i,
            "jobs": 1,
            "trials": 1,
            "seed": 42,
            "run_id": eval_id(run, i),
            "fail_on_incomplete": True,
        }
    ) + ["--tasks", ",".join(frontier_ids())]


def train_flags(run, jobs, editor):
    cfg = load(RECIPE)
    cfg.update(run_id=run, improver=editor)
    if jobs is not None:
        cfg["jobs"] = jobs
    return to_argv(cfg) + [
        "--improver-connection",
        "url",
        "--gpu-budget",
        str(cfg["jobs"]),
    ]


def curve(folder):
    return [
        json.loads(line) for line in (folder / "curve.jsonl").read_text().splitlines()
    ]


def checked_scores(row, roster):
    scores = row["per_task"]
    missing = set(row.get("invalid", {}))
    if (
        (set(scores) | missing) != set(roster)
        or set(scores) & missing
        or len(scores) != row["n_scored"]
    ):
        raise ValueError("Unexpected roster or incomplete curve record")
    return scores


def training(folder):
    points = curve(folder)
    if [p["round"] for p in points] != list(range(11)):
        raise ValueError(
            "Expected H0 through H10. Check completion before selecting checkpoints."
        )
    roster = load(ROOT / load(RECIPE)["split"])["split"]["train"]
    for p in points:
        scores = checked_scores(p, roster)
        if p["side"] != "train" or p["run_id"] != folder.name:
            raise ValueError("Unexpected training run")
        for task, score in scores.items():
            values = p["per_task_trials"][task]
            if len(values) != 4 or not set(values) <= {0, 1} or mean(values) != score:
                raise ValueError(f"Expected four binary trials for {task}")
    return points


def paired(rows):
    ids = set.intersection(*(set(row["per_task"]) for row in rows))
    if not ids:
        raise ValueError("No jointly scored tasks")
    return len(ids), [mean(row["per_task"][t] for t in ids) for row in rows]


def show(points, indices, unit):
    n, scores = paired(points)
    print(f"{unit}: {n} jointly scored tasks")
    for i, score in zip(indices, scores):
        print(f"H{i}  {score:.6f}  delta={score - scores[0]:+.6f}")


def report(folder, points, indices):
    show(points, range(11), "EngDesign pass rate")
    if not indices:
        return
    rows = []
    for i in indices:
        name = eval_id(folder.name, i)
        [row] = curve(folder.parent / name)
        if (
            row["evaluated_from"]["run_id"] != folder.name
            or row["evaluated_from"]["round"] != i
            or row["evaluated_from"]["harness_sha"]
            != points[i]["identity"]["harness_sha"]
            or row["side"] != "eval"
            or row["run_id"] != name
            or any(
                row["identity"][k] != points[i]["identity"][k]
                for k in ("harness_sha", "agent_model")
            )
            or row["identity"]["trials"] != 1
        ):
            raise ValueError(f"Checkpoint mismatch: H{i}")
        if not set(checked_scores(row, frontier_ids()).values()) <= {0, 0.33, 0.67, 1}:
            raise ValueError("Unexpected medal score")
        rows.append(row)
    show(rows, indices, "Frontier-Eng medal score")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", choices=["train", "eval", "report"])
    parser.add_argument("run_id", help="Training run ID")
    parser.add_argument(
        "--checkpoints",
        nargs="+",
        type=int,
        choices=range(11),
        help="Frozen versions. Include H0 first when reporting.",
    )
    parser.add_argument("--jobs", type=int, help="Training concurrency override")
    parser.add_argument(
        "--editor", choices=("codex", "dsh"), help="Training only, defaults to codex"
    )
    parser.add_argument(
        "--execute",
        action="store_true",
        help="Run after preflight. May incur API charges.",
    )
    args = parser.parse_args()
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", args.run_id):
        parser.error("Use a simple training ID")
    if args.stage == "train" and (
        args.checkpoints or (args.jobs is not None and args.jobs < 1)
    ):
        parser.error("Training has a fixed round budget and requires positive jobs")
    if args.stage != "train" and (args.editor or args.jobs is not None):
        parser.error("--editor and --jobs only apply to training")
    if args.checkpoints and len(set(args.checkpoints)) != len(args.checkpoints):
        parser.error("Choose distinct checkpoints")
    if args.stage == "report" and args.checkpoints and args.checkpoints[0] != 0:
        parser.error("Start the comparison with H0")
    if args.stage == "eval" and not args.checkpoints:
        parser.error(
            "Choose --checkpoints 0 and the frozen checkpoint(s) before evaluation"
        )
    folder = ROOT / "runs" / args.run_id
    if args.stage != "train":
        points = training(folder)
    if args.stage == "report":
        if args.execute:
            parser.error("Reporting is read-only")
        report(folder, points, args.checkpoints)
        return 0
    model = required("HG_AGENT_MODEL")
    required("HG_DATA_ROOT")
    resources(args.stage)
    env = os.environ.copy()
    env.update(
        HG_DGM_CHILDREN="3",
        HG_DGM_RETAIN="keep_all",
        HG_DGM_TARGET_MODE="trace",
        HG_TASK_VERDICT_JOURNAL="1",
        HG_EXPERIMENTAL_ROUND_JOURNAL="1",
        HG_AGENT_BACKEND="openai",
        HG_CODEX_TASK_RELAY="1",
        HG_CODEX_CONTAINER_PYTHON="platform",
    )
    if args.stage == "train":
        check_actor(load(Path(required("HG_STUDY_HARNESS")) / "harness.json"))
        required("HG_IMPROVER_MODEL")
        if args.editor in (None, "codex"):
            editor = resolve(requested="codex")
            if not editor["ok"] or editor["version"] != "0.177.3":
                raise ValueError(
                    "Select Codex 0.177.3 as editor via HG_IMPROVER_CONFIG or PATH"
                )
        flags = train_flags(args.run_id, args.jobs, args.editor or "codex")
        plans = [(args.run_id, flags)]
        print(
            f"DGM: 10 rounds, 3 children per call, 4 trials, jobs={flags[flags.index('--jobs') + 1]}",
            flush=True,
        )
    else:
        for i in args.checkpoints:
            check_actor(load(folder / f"state_after_round{i}" / "harness.json"))
        if any(p["identity"]["agent_model"] != model for p in points):
            raise ValueError("The solver model must match the training run")
        print(
            "Frontier-Eng: 45 fixed tasks per checkpoint, 1 trial, 0 edits", flush=True
        )
        plans = [
            (
                eval_id(args.run_id, i),
                eval_flags(
                    args.run_id, i, model, points[i]["identity"]["harness_name"]
                ),
            )
            for i in args.checkpoints
        ]
    if args.execute:
        for role in ["AGENT", "METHOD"] if args.stage == "train" else ["AGENT"]:
            required(f"HG_{role}_BASE_URL")
            required(f"HG_{role}_API_KEY")
    driver = [sys.executable, str(ROOT / "driver.py")]
    for name, flags in plans:
        if (folder.parent / name).exists():
            raise ValueError(f"Run already exists: {name}")
        print(f"Checking {name} with {model}", flush=True)
        subprocess.run([*driver, *flags, "--check-only"], env=env, check=True)
    if not args.execute:
        print("Checks only. Supply --execute to start measurements.")
        return 0
    status = 0
    for name, flags in plans:
        code = subprocess.run([*driver, *flags], env=env, check=False).returncode
        if code:
            status = code
            # Only continue past a recorded, incomplete exam. Never retry a paid call.
            meta = folder.parent / name / "run_meta.json"
            if (
                args.stage != "eval"
                or code != 2
                or not meta.is_file()
                or load(meta).get("completion", {}).get("status") != "incomplete"
                or not (meta.parent / "curve.jsonl").is_file()
            ):
                return code
    return status


if __name__ == "__main__":
    os.umask(0o077)
    os.chdir(ROOT)
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
