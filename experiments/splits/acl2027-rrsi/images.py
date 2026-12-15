"""Cache pinned study environments without starting a task, a model or a grader."""

from __future__ import annotations

import argparse
import concurrent.futures
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from prepare import BASE, REPO, configure

LOGS = BASE / "logs" / "rrsi-images"
RUNTIMES = BASE / "runtimes"


def storage():
    return subprocess.check_output(
        ["docker", "info", "--format", "{{.DockerRootDir}}"], text=True
    ).strip()


DOCKER_ROOT = None


def require_space():
    global DOCKER_ROOT
    DOCKER_ROOT = DOCKER_ROOT or storage()
    if shutil.disk_usage(DOCKER_ROOT).free < 200 * 1024**3:
        raise RuntimeError("Docker volume below 200 GiB reserve. No existing images will be deleted.")


def docker(args, log, timeout=5400, **kw):
    with (LOGS / log).open("ab") as stream:
        subprocess.run(
            ["docker", *args], stdout=stream, stderr=subprocess.STDOUT, timeout=timeout, check=True, **kw
        )


def tags():
    return set(
        subprocess.check_output(
            ["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}"], text=True
        ).splitlines()
    )


def swe(parallel, pull):
    from data.datasets import swe_bench_verified as dataset

    cached = tags()
    rows = dataset.records()

    def cache(row):
        name = row["task_id"]
        tag = dataset.environment(row)["image"]
        if tag in cached:
            return True
        image = dataset.base_image(row)
        if image not in cached and not pull:
            return False
        require_space()
        try:
            if image not in cached:
                docker(["pull", image], name + ".log", timeout=1800)
            docker(["image", "tag", image, tag], name + ".log")
            print("Cached", name, flush=True)
            return True
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            print("Retry needed", name, flush=True)
            return False

    rows.sort(key=lambda r: dataset.base_image(r) not in cached)
    with concurrent.futures.ThreadPoolExecutor(max_workers=parallel) as pool:
        ready = sum(pool.map(cache, rows))
    print(f"SWE-bench Verified image inventory: {ready}/{len(rows)}", flush=True)
    return ready == len(rows)


def jobbench(parallel):
    from data.datasets import jobbench as dataset

    rows = dataset.inventory()

    def build(row):
        task = row.directory
        for mode in ("environment", "tests"):
            require_space()
            folder = task / mode
            recipe = (
                (folder / "Dockerfile")
                .read_text()
                .replace("apt-get update", "apt-get -o Acquire::Retries=3 update")
            )
            tag = "hg-rrsi-job-" + mode + ":" + row.source_sha256
            if tag not in existing:
                docker(
                    ["build", "--network=host", "--progress=plain", "-f", "-", "-t", tag, str(folder)],
                    task.name + "-" + mode + ".log",
                    input=recipe.encode(),
                )
        print("Built", task.name, flush=True)

    existing = tags()
    build(rows[0])
    with concurrent.futures.ThreadPoolExecutor(max_workers=parallel) as pool:
        list(pool.map(build, rows[1:]))
    return True


def bind_jobbench():
    from data.datasets import jobbench as dataset
    from harnessgrad.provenance.native_judge_identity import selection

    selection()
    if not os.environ.get("HG_NATIVE_HARBOR_ALLOW_PUBLIC", "").strip():
        raise ValueError(
            "Set HG_NATIVE_HARBOR_ALLOW_PUBLIC to authorize the native public actor profile."
        )
    root = dataset.DATASET_ROOT
    target = Path(os.environ["HG_JOBBENCH_RUNTIME"])
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as directory:
        output = Path(directory) / "native-runtime.json"
        for row in dataset.inventory():
            actor = "hg-rrsi-job-environment:" + row.source_sha256
            verifier = "hg-rrsi-job-tests:" + row.source_sha256
            subprocess.run(
                [
                    sys.executable,
                    REPO / "data/scaffolds/native_harbor_runtime/prepare_runtime.py",
                    "--dataset",
                    "jobbench",
                    "--data-root",
                    root,
                    "--task-id",
                    row.task_id,
                    "--actor-image",
                    actor,
                    "--replay-actor-image",
                    actor,
                    "--verifier-image",
                    verifier,
                    "--manifest",
                    output,
                    "--workdir",
                    "/workspace",
                    "--workspace-bytes",
                    str(4 << 30),
                    "--workspace-inodes",
                    "262144",
                    "--memory-mb",
                    "8192",
                ],
                check=True,
            )
        output.replace(target)
    if not dataset.provision_status()["execution_ready"]:
        raise RuntimeError("JobBench native admission failed")


def apex():
    from data.datasets import apex_agents as dataset

    path = Path(os.environ["HG_DATA_ARCHIPELAGO"])
    require_space()
    with tempfile.TemporaryDirectory(dir=RUNTIMES) as directory:
        root = Path(directory)
        with subprocess.Popen(
            ["git", "archive", dataset.ARCH, "environment", "mcp_servers", "scripts/security"],
            cwd=path,
            stdout=subprocess.PIPE,
        ) as proc:
            subprocess.run(["tar", "xf", "-", "-C", root], stdin=proc.stdout, check=True)
            if proc.wait():
                raise ValueError("Archipelago source export failed")
        recipe = (
            (root / "environment/Dockerfile")
            .read_text()
            .replace(
                "FROM debian:trixie-slim\n",
                "FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0\n",
            )
            .replace("RUN apt-get update", "RUN apt-get -o Acquire::Retries=3 update")
        )
        (root / "Dockerfile").write_text(recipe)
        docker(
            ["build", "--network=host", "--progress=plain", "-t", "hg-rrsi-apex:888cfeef-direct", "."],
            "apex.log",
            timeout=5400,
            cwd=root,
        )
    return True


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", choices=["swe", "jobbench", "bind-jobbench", "apex"])
    parser.add_argument("--pull", action="store_true")
    parser.add_argument("--jobs", type=int, choices=range(1, 5), default=2)
    opts = parser.parse_args()
    configure()
    LOGS.mkdir(parents=True, exist_ok=True)
    if opts.dataset == "swe":
        sys.exit(0 if swe(opts.jobs, opts.pull) else 1)
    if opts.dataset == "jobbench":
        jobbench(opts.jobs)
    if opts.dataset == "bind-jobbench":
        bind_jobbench()
    if opts.dataset == "apex":
        apex()
