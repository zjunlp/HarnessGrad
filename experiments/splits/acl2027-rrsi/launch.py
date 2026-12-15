"""Offline checks or an explicit DGM run. Configuration values are never shell code."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import stat
import subprocess
import sys
import zipfile
from pathlib import Path
from urllib.parse import urlsplit

BASE = Path(__file__).resolve().parents[4]
ROOT = BASE / "HarnessGrad"
TRAIN = ("tb21", "harvey", "engdesign")
EVAL = ("eval-swe", "eval-harvey", "eval-jobbench", "eval-gdpval", "eval-apex", "eval-frontier")
KEYS = {
    line.split("=", 1)[0]
    for line in (ROOT / "experiments/acl2027-api.env.example").read_text().splitlines()
    if line.startswith("HG_")
}
RUNNER = ROOT / "experiments/acl2027-codex.sh"


def settings(path, original):
    env = dict(original)
    if path.exists():
        if path.is_symlink() or not stat.S_ISREG(path.stat().st_mode) or path.stat().st_mode & 0o077:
            raise ValueError(f"Make {path} a private regular file with mode 600")
        seen = set()
        for i, raw in enumerate(path.read_text().splitlines(), 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            key, sep, value = line.partition("=")
            key = key.strip()
            if key not in KEYS or not sep or key in seen:
                raise ValueError(f"Invalid setting at line {i}")
            seen.add(key)
            value = value.strip()
            if value and value[0] in ('"', "'"):
                if len(value) < 2 or value[0] != value[-1]:
                    raise ValueError(f"Unclosed quote at line {i}")
                value = value[1:-1]
            if value:
                env[key] = value
    for k in KEYS:
        if k.endswith("BASE_URL") and env.get(k):
            url = urlsplit(env[k])
            if (
                url.scheme not in ("https", "http")
                or not url.hostname
                or url.username
                or url.password
                or url.query
                or url.fragment
            ):
                raise ValueError(f"{k} must be a URL without credentials, query or fragment")
    if bool(env.get("HG_METHOD_BASE_URL")) != bool(env.get("HG_METHOD_API_KEY")):
        raise ValueError("Set both HG_METHOD_BASE_URL and HG_METHOD_API_KEY or leave both blank")
    if not env.get("HG_METHOD_BASE_URL"):
        for key in ("BASE_URL", "API_KEY"):
            env["HG_METHOD_" + key] = env.get("HG_AGENT_" + key, "")
    env["HG_DATASET_RUNTIME_ROOT"] = str(BASE / "runtimes")
    env["HG_DATA_ROOT"] = str(BASE / "datasets")
    env["HG_JOBBENCH_COLLECTION"] = "main"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def training_status(name):
    cfg = json.loads((ROOT / f"experiments/acl2027-dgm-{name}-codex.json").read_text())
    run = ROOT / "runs" / cfg["run_id"]
    if not run.exists():
        return "run"
    curve = run / "curve.jsonl"
    meta = run / "run_meta.json"
    if not meta.exists():
        return "resume"
    completion = json.loads(meta.read_text()).get("completion", {})
    if (
        completion.get("status") == "complete"
        and completion.get("completed_rounds") == cfg["rounds"]
        and curve.exists()
        and (run / f"state_after_round{cfg['rounds']}").is_dir()
    ):
        for line in curve.read_text().splitlines():
            point = json.loads(line)
            if (
                point["round"] == cfg["rounds"]
                and point.get("n_scored") == {"tb21": 89, "harvey": 120, "engdesign": 61}[name]
            ):
                return "done"
    return "resume"


def coverage(name):
    """Check only external data, never the model output or any result."""
    if name == "eval-frontier":
        from data.datasets import frontier_eng

        def frontier_reason(row):
            if row["medals"] is None:
                return "missing published podium"
            if row["frontier"]["task_rel"] == "Aerodynamics/CarAerodynamicsSensing":
                src = row["src"]
                if not (src / "references/car_surface_points.npy").is_file():
                    return "missing PhySense inputs"
            return ""

        return {r["task_id"]: frontier_reason(r) for r in frontier_eng.records()}
    if name == "eval-gdpval":
        from data.datasets import gdpval

        def unavailable(row):
            for file in row["deliverable_files"]:
                if file.lower().endswith(".zip"):
                    try:
                        with zipfile.ZipFile(gdpval.DATASET_ROOT / file) as archive:
                            if any(
                                Path(i.filename).suffix.lower() in (".wav", ".step")
                                for i in archive.infolist()
                            ):
                                return "archive needs audio or CAD grading"
                    except zipfile.BadZipFile:
                        return "upstream archive missing its central directory"
            return ""

        return {r["task_id"]: unavailable(r) for r in gdpval.records()}
    if name in {"tb21", "eval-jobbench", "eval-apex", "eval-swe"}:
        images = set(
            subprocess.check_output(
                ["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"], text=True
            ).splitlines()
        )
        if name == "tb21":
            from data.datasets import terminal_bench

            return {
                tid: "" if entry["image"] in images else "missing image"
                for tid, entry in terminal_bench.ENV.items()
            }
        if name == "eval-jobbench":
            from data.datasets import jobbench

            return {
                r.task_id: ""
                if all(
                    f"hg-rrsi-job-{kind}:{r.source_sha256}" in images
                    for kind in ("environment", "tests")
                )
                else "missing actor or verifier image"
                for r in jobbench.inventory()
            }
        if name == "eval-apex":
            return {"world": "" if "hg-rrsi-apex:888cfeef-direct" in images else "missing world image"}
        from data.datasets import swe_bench_verified as swe

        return {
            r["task_id"]: "" if swe.environment(r)["image"] in images else "missing image"
            for r in swe.records()
        }
    return {}


def require_coverage(name, env, partial):
    if name == "eval-apex" and env.get("HG_APEX_IMAGE"):
        subprocess.run(
            ["docker", "image", "inspect", "--format", "{{.Id}}", env["HG_APEX_IMAGE"]],
            stdout=subprocess.DEVNULL,
            check=True,
        )
        return
    rows = coverage(name)
    if not rows:
        return
    if name == "eval-swe" and not (BASE / "datasets/harbor-verified/_src/parser.tar.gz").is_file():
        raise ValueError("Missing offline parser. Run ./run.sh prepare eval-swe")
    covered = sorted(tid for tid, reason in rows.items() if not reason)
    if len(covered) != len(rows) and name in ("tb21", "eval-jobbench", "eval-apex"):
        detail = "Restore the pinned TB images" if name == "tb21" else f"Run ./run.sh prepare {name}"
        raise ValueError(f"{name} has images for {len(covered)}/{len(rows)}. {detail}")
    if not covered:
        raise ValueError("No covered tasks")
    if len(covered) == len(rows):
        return
    details = f"{name} has inputs for {len(covered)}/{len(rows)} tasks"
    if not partial:
        raise ValueError(
            details + ". Full evaluation blocked. Use --available-only for a labeled diagnostic."
        )
    digest = hashlib.sha256(json.dumps(covered).encode()).hexdigest()[:12]
    path = BASE / "logs" / f"{name}-subset-{digest}.json"
    path.parent.mkdir(exist_ok=True)
    path.write_text(
        json.dumps({"selected": covered, "excluded": {tid: v for tid, v in rows.items() if v}}, indent=2)
        + "\n"
    )
    env["ACL_DIAGNOSTIC_TASKS"] = ",".join(covered)
    env["ACL_DIAGNOSTIC_ID"] = digest
    print(details + ". Diagnostic only. Selection saved in", path, flush=True)


def admission(name, env):
    if name == "eval-apex" and not env.get("HG_APEX_IMAGE"):
        env["HG_APEX_IMAGE"] = subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{.Id}}", "hg-rrsi-apex:888cfeef-direct"],
            text=True,
        ).strip()
    if name == "eval-jobbench":
        env["HG_NATIVE_HARBOR_ALLOW_PUBLIC"] = (
            "Explicit JobBench evaluation with the upstream public research profile"
        )
        if not env.get("HG_JUDGE_HARBOR_BASE_URL") or not env.get("HG_JUDGE_HARBOR_MODEL"):
            raise ValueError("Configure the JobBench loopback judge in api.env")
        sig = hashlib.sha256(
            json.dumps([env[k] for k in ("HG_JUDGE_HARBOR_BASE_URL", "HG_JUDGE_HARBOR_MODEL")]).encode()
        ).hexdigest()
        p = BASE / "runtimes/jobbench" / sig / "native-runtime.json"
        env["HG_JOBBENCH_RUNTIME"] = str(p)
        if not p.exists():
            subprocess.run(
                [sys.executable, Path(__file__).with_name("images.py"), "bind-jobbench"],
                env=env,
                check=True,
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action", nargs="?", choices=["check", "run", "resume", "prepare", "doctor"], default="check"
    )
    parser.add_argument("target", nargs="?", choices=["train", *TRAIN, *EVAL], default="train")
    parser.add_argument("--round", type=int, help="frozen evaluation checkpoint, including zero")
    parser.add_argument(
        "--available-only", action="store_true", help="explicit non-paper diagnostic subset"
    )
    args = parser.parse_args()
    if args.available_only and args.target not in ("eval-swe", "eval-gdpval", "eval-frontier"):
        parser.error("--available-only applies only to SWE, GDPval and Frontier diagnostics")
    os.environ["HG_DATA_ROOT"] = str(BASE / "datasets")
    os.environ["HG_DATA_TERMINAL_BENCH"] = str(BASE / "datasets/terminal-bench-2-1")
    os.environ["HG_TB_VERIFIER_TOOLS"] = str(BASE / "runtimes/tb-verifier")
    os.environ.pop("HG_TB_TASKS", None)
    os.environ.pop("HG_TB_ORACLE", None)
    os.chdir(ROOT)
    sys.path.insert(0, str(ROOT))
    if args.action in ("prepare", "doctor"):
        if args.action == "doctor" or args.target == "train":
            subprocess.run([sys.executable, Path(__file__).with_name("prepare.py")], check=True)
            if args.action == "doctor":
                for name in (
                    "tb21",
                    "eval-gdpval",
                    "eval-frontier",
                    "eval-swe",
                    "eval-jobbench",
                    "eval-apex",
                ):
                    statuses = coverage(name)
                    print(
                        name, "input coverage", sum(not v for v in statuses.values()), "/", len(statuses)
                    )
                return
        elif args.target == "tb21":
            subprocess.run(
                [sys.executable, Path(__file__).with_name("pack_tb.py"), "--install"], check=True
            )
        elif args.target in ("eval-jobbench", "eval-swe", "eval-apex"):
            key = args.target.removeprefix("eval-")
            if key == "swe":
                subprocess.run(
                    [sys.executable, Path(__file__).with_name("pack_parser.py"), "--install"], check=True
                )
            subprocess.run(
                [sys.executable, Path(__file__).with_name("images.py"), key, "--pull"], check=True
            )
        else:
            subprocess.run([sys.executable, Path(__file__).with_name("prepare.py")], check=True)
        return
    os.environ.pop("HG_TB_VERIFIER_TOOLS", None)
    env = settings(BASE / "api.env", os.environ)
    os.environ["HG_DATA_ROOT"] = env["HG_DATA_ROOT"]
    for key in ("ACL_DIAGNOSTIC_ID", "ACL_DIAGNOSTIC_TASKS", "ACL_EVAL_ROUND"):
        env.pop(key, None)
    if args.round is not None:
        if args.target not in EVAL or args.round < 0:
            parser.error("--round requires an evaluation and a nonnegative checkpoint")
        env["ACL_EVAL_ROUND"] = str(args.round)
    selected = TRAIN if args.target == "train" else (args.target,)
    plan = []
    for name in selected:
        action = args.action
        if name in TRAIN and action != "check":
            status = training_status(name)
            if status == "done":
                print(name, "already complete", flush=True)
                continue
            if status == "resume" and action == "run":
                raise ValueError(f"Existing {name} run. Use ./run.sh resume {args.target} to continue.")
            action = status
        if not env.get("HG_AGENT_MODEL"):
            raise ValueError("Set HG_AGENT_MODEL in api.env")
        require_coverage(name, env, args.available_only)
        admission(name, env)
        print("Checking", name, flush=True)
        subprocess.run([RUNNER, name, "check"], env=env, check=True)
        if action != "check":
            plan.append((name, action))
    for name, action in plan:
        print("Starting", name, action, flush=True)
        subprocess.run([RUNNER, name, action], env=env, check=True)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError) as exc:
        sys.exit(str(exc))
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.returncode)
