"""Private, one-world APEX bridge. Only the trusted process owns Docker and grading."""

from __future__ import annotations

import argparse
import asyncio
import importlib.util
import json
import os
import re
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zipfile
from contextlib import contextmanager
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from eval.service.tool_transport import Relay


def result(task, grades):
    ids = [item["verifier_id"] for item in task["rubric"]]
    rows = grades["verifier_results"]
    if (
        grades["grading_run_status"] != "completed"
        or not ids
        or len(set(ids)) != len(ids)
        or sorted(ids) != sorted(r["verifier_id"] for r in rows)
        or any(r["status"] != "ok" or r["score"] not in (0, 1) for r in rows)
    ):
        raise ValueError("invalid or incomplete Archipelago grading")
    return {
        "task_id": task["task_id"],
        "score": int(all(r["score"] == 1 for r in rows)),
        "criteria": len(ids),
        "submitted": True,
    }


@contextmanager
def world(config, task, out):
    import httpx

    arch = Path(config["arch"])
    if (
        subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=arch, text=True).strip()
        != config["revision"]
    ):
        raise ValueError("unexpected Archipelago version")
    if not re.fullmatch("sha256:[0-9a-f]{64}", config["image"]):
        raise ValueError("HG_APEX_IMAGE must pin the local environment image ID")
    example = arch / "examples/hugging_face_task"
    spec = importlib.util.spec_from_file_location("apex_example", example / "main.py")
    api = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(api)
    root = Path(config["root"])
    initial = root / "world_files_zipped" / (task["world_id"] + ".zip")
    container = subprocess.check_output(
        ["docker", "run", "--pull=never", "--rm", "-d", "-p", "127.0.0.1::8080", config["image"]],
        text=True,
    ).strip()
    try:
        port = subprocess.check_output(["docker", "port", container, "8080/tcp"], text=True).strip()
        if not re.fullmatch(r"127\.0\.0\.1:\d+", port):
            raise ValueError("world endpoint is not loopback-only")
        api.ENV_URL = "http://" + port
        os.environ["NO_PROXY"] = os.environ["no_proxy"] = "127.0.0.1,localhost"
        if not api.wait_for_health(api.ENV_URL):
            raise RuntimeError("world failed to start")
        with zipfile.ZipFile(initial) as snapshot:
            snapshot.extractall(out / "initial")
        api.populate_subsystems(out / "initial", out, "world")
        if task["task_input_files"]:
            api.populate_subsystems(root / "task_files" / task["task_id"], out, "task")
        apps = json.loads((example / "mcp_config_all_oss_servers.json").read_text())
        httpx.post(api.ENV_URL + "/apps", json=apps, timeout=600).raise_for_status()
        yield api, initial
    finally:
        subprocess.run(["docker", "stop", "--time", "2", container], check=True, timeout=10)


async def tool(url, op, args):
    from mcp import ClientSession
    from mcp.client.streamable_http import streamablehttp_client

    async with (
        streamablehttp_client(url + "/mcp/") as (rx, tx, _),
        ClientSession(rx, tx) as session,
    ):
        await session.initialize()
        reply = (
            await session.list_tools()
            if op == "list"
            else await session.call_tool(args["name"], args["arguments"])
        )
        return reply.model_dump(mode="json", by_alias=True)


def grade(config, task, api, initial, out, answer, elapsed):
    import httpx

    snapshot = out / "final.tar.gz"
    with (
        httpx.stream("POST", api.ENV_URL + "/data/snapshot", timeout=600) as response,
        snapshot.open("wb") as f,
    ):
        response.raise_for_status()
        for chunk in response.iter_bytes():
            f.write(chunk)
    final = api.tar_gz_to_zip(snapshot)
    trajectory = {
        "messages": [
            {"role": "user", "content": task["prompt"]},
            {"role": "assistant", "content": answer},
        ],
        "output": {"final_answer": answer},
        "status": "completed",
        "time_elapsed": elapsed,
    }
    verifiers = [
        {
            "verifier_id": c["verifier_id"],
            "verifier_version": 1,
            "world_id": task["world_id"],
            "task_id": task["task_id"],
            "eval_config_id": "ec_output_llm",
            "verifier_values": {"criteria": c["criteria"], "is_primary_objective": i == 0},
            "verifier_index": i,
            "verifier_dependencies": None,
        }
        for i, c in enumerate(task["rubric"])
    ]
    (out / "trajectory.json").write_text(json.dumps(trajectory))
    (out / "verifiers.json").write_text(json.dumps(verifiers))
    grading = Path(config["arch"]) / "grading"
    example = grading.parent / "examples/hugging_face_task"
    env = {
        k: v
        for k, v in os.environ.items()
        if k.startswith(("GOOGLE_", "VERTEXAI_")) or k in ("PATH", "HOME", "LANG", "SSL_CERT_FILE")
    }
    settings = example / "grading_settings.json"
    if config.get("judge_model"):
        opts = json.loads(settings.read_text())
        opts["llm_judge_model"] = "openai/" + config["judge_model"].removeprefix("openai/")
        settings = out / "grading_settings.json"
        settings.write_text(json.dumps(opts))
        env.update(
            OPENAI_API_BASE=os.environ["HG_JUDGE_BASE_URL"],
            OPENAI_API_KEY=os.environ["HG_JUDGE_API_KEY"],
        )
    subprocess.run(
        [
            grading / ".venv/bin/python",
            "-m",
            "runner.main",
            "--grading-run-id",
            str(uuid.uuid4()),
            "--trajectory-id",
            str(uuid.uuid4()),
            "--initial-snapshot",
            initial,
            "--final-snapshot",
            final,
            "--trajectory",
            out / "trajectory.json",
            "--grading-settings",
            settings,
            "--verifiers",
            out / "verifiers.json",
            "--eval-configs",
            example / "eval_configs.json",
            "--scoring-config",
            example / "scoring_config.json",
            "--output",
            out / "grades.json",
        ],
        env=env,
        cwd=grading,
        check=True,
        timeout=1200,
    )
    return result(task, json.loads((out / "grades.json").read_text()))


def main():
    parser = argparse.ArgumentParser()
    for name in ("episode", "socket", "receipt"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    config = json.loads(args.episode.read_text())
    tasks = json.loads((Path(config["root"]) / "tasks_and_rubrics.json").read_text())
    task = next(t for t in tasks if t["task_id"] == config["task_id"])
    stopped = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stopped.set())
    with tempfile.TemporaryDirectory() as temp, world(config, task, Path(temp)) as (api, initial):
        started = time.monotonic()
        record = {"task_id": task["task_id"], "submitted": False, "score": 0}

        def handle(op, params):
            if record["submitted"]:
                return {"error": "already submitted"}
            if op in ("list", "call"):
                return asyncio.run(tool(api.ENV_URL, op, params))
            if op != "submit" or not isinstance(params.get("answer"), str):
                return {"error": "invalid request"}
            record.update(
                grade(
                    config, task, api, initial, Path(temp), params["answer"], time.monotonic() - started
                )
            )
            return {"accepted": True}

        with Relay(args.socket, handle, max_calls=None, deadline_s=None, max_line_bytes=None) as relay:
            stopped.wait()
        Path(os.environ["HG_RELAY_RECORD_PATH"]).write_text(json.dumps(record))
        args.receipt.write_text(json.dumps({"task_id": task["task_id"], "transport": relay.receipt}))
        return int(bool(relay.receipt["errors"] or relay.receipt["refused"]))


if __name__ == "__main__":
    raise SystemExit(main())
