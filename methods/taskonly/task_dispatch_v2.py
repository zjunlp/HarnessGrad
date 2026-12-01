"""Submit task evaluation to trusted workers using the Jupyter Contents API."""
from __future__ import annotations

import base64
from copy import deepcopy
from functools import lru_cache, partial
import json
import os
from pathlib import Path
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib

from eval.observe import trial_dispatch
from eval.run.runner import run_one
from harnessgrad.provenance import verification_context
from methods.taskonly import source, wire

JOB_DIR = "taskworker/v2/inbox"
RESULT_DIR = "taskworker/v2/outbox"
TOTAL_TIMEOUT = float(os.environ.get("HG_TASK_DISPATCH_TIMEOUT_S", "5400"))
CALL_TIMEOUT = float(os.environ.get("HG_TASK_HTTP_TIMEOUT_S", "120"))


def _workers() -> list[str]:
    workers = [w.strip().rstrip("/") for w in os.environ.get("HG_TASK_WORKERS", "").split(",") if w.strip()]
    for worker in workers:
        url = urllib.parse.urlsplit(worker)
        loopback = url.scheme == "http" and url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (not url.hostname or not (url.scheme == "https" or loopback)
                or url.username is not None or url.query or url.fragment):
            raise ValueError("worker requires HTTPS or a loopback tunnel; pass authentication separately")
    return workers


def _open(req):
    token = Path(os.environ["HG_TASK_JUPYTER_TOKEN_FILE"]).read_text().strip()
    if not token or any(c.isspace() for c in token):
        raise ValueError("invalid Jupyter token")
    req.add_unredirected_header("Authorization", "token " + token)
    return urllib.request.urlopen(req, timeout=CALL_TIMEOUT)


@lru_cache(maxsize=32)
def _check_private_queue(worker):
    url = f"{worker}/api/contents/{JOB_DIR}?content=0"
    try:
        with urllib.request.urlopen(urllib.request.Request(url), timeout=CALL_TIMEOUT):
            pass
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            return
        raise
    raise ValueError("worker queue permits anonymous reads or does not require API authentication")


def _put(worker: str, path: str, content_b64: str) -> None:
    body = json.dumps({"type": "file", "format": "base64", "content": content_b64}).encode()
    req = urllib.request.Request(worker + "/api/contents/" + path, data=body, method="PUT",
                                 headers={"Content-Type": "application/json"})
    with _open(req) as response:
        if response.status not in (200, 201):
            raise OSError(f"PUT {path}: HTTP {response.status}")


def _get(worker: str, path: str) -> bytes | None:
    url = worker + "/api/contents/" + path + "?format=base64&ts=" + str(int(time.time()))
    try:
        with _open(urllib.request.Request(url)) as response:
            raw = response.read(2 * wire.LIMIT + 1)
            if len(raw) > 2 * wire.LIMIT:
                raise ValueError("worker response too large")
            payload = json.loads(raw)
    except urllib.error.HTTPError as exc:
        if exc.code == 404:
            return None
        raise
    return base64.b64decode(payload["content"], validate=True)


def _exchange(request):
    identity = "j" + uuid.uuid4().hex
    secret = wire.key()
    body = wire.encode(request, secret, "trial", identity)
    workers = _workers()
    worker = workers[zlib.crc32(identity.encode()) % len(workers)]
    _check_private_queue(worker)
    _put(worker, f"{JOB_DIR}/{identity}.job", base64.b64encode(body).decode())
    deadline = time.monotonic() + TOTAL_TIMEOUT
    while time.monotonic() < deadline:
        raw = _get(worker, f"{RESULT_DIR}/{identity}.json")
        if raw is not None:
            return wire.decode(raw, secret, "result", identity), identity
        time.sleep(2)
    raise TimeoutError("worker completion unknown; inspect the job before retrying: " + identity)


def supported(task, setup, verifier, env):
    # These native routes return their evidence inline. Services, recording,
    # attachments and other host capabilities need their original execution owner.
    entries = [*((setup or {}).get("files") or []), *((verifier or {}).get("inputs") or [])]
    return (set(task) <= {"task_id", "goal", "inputs", "submission"}
            and all(isinstance(e, dict) and set(e) <= {"path", "content", "from", "immutable"} for e in entries)
            and (env or {}).get("kind", "files") == "files"
            and (env or {}).get("network") == "none"
            and set(env or {}) <= {"kind", "network", "agent_timeout_s", "verify_timeout_s"}
            and set(setup or {}) <= {"files", "runtime_prompt"}
            and (verifier or {}).get("kind", "answer") in {"answer", "command"}
            and set(verifier or {}) <= {"kind", "expected", "argv", "inputs", "timeout_s", "cwd",
                                        "pass_when", "stdout", "reward_file"})


def bind_train(side, selected, base, evaluate, *, dataset):
    split = selected.partition.split or {}
    ids = set(selected.selection.ids)
    others = {tid for name, members in split.items() if name != "train" for tid in members}
    if (side != "train" or not ids or selected.verification_context is None
            or not ids.issubset(split.get("train", ())) or not ids.isdisjoint(others)
            or (selected.partition.protocol or {}).get("official_eval_reused_for_train")):
        return None
    allowed = source.approved_names(base)
    task_digests = verification_context.validate(selected.verification_context)["tasks"]
    rows = {}
    for task in selected.selection.tasks:
        tid = task["task_id"]
        if tid not in ids or tid in rows or tid not in task_digests:
            return None
        only_gold = {tid: selected.partition.scorable[tid]} if tid in selected.partition.scorable else {}
        rows[tid] = deepcopy(dict(task=task, scorable=only_gold, setup=selected.setups.get(tid),
            verifier=selected.verifiers.get(tid), env=selected.envs.get(tid),
            verification_context=verification_context.create({tid: task_digests[tid]})))
    profiles = wire.digest([selected.scoring_identity, selected.measurement_components])
    return partial(_evaluate_train, evaluate, rows, allowed, dataset, profiles)


def _evaluate_train(evaluate, rows, allowed, dataset, profiles, repo, tasks, scorable, cache=None, **options):
    local = partial(evaluate, repo, tasks, scorable, cache, **options)
    if (not options.get("sandbox", True) or options.get("visual_evidence") or options.get("dataset_runtime_identity")
            or options.get("diagnostic_authorization") or options.get("task_budget_context")
            or not tasks or any(t["task_id"] not in rows or t != rows[t["task_id"]]["task"] for t in tasks)):
        return local()
    assigned = {task["task_id"]: rows[task["task_id"]] for task in tasks}
    for tid, row in assigned.items():
        if isinstance(scorable.get(tid), (dict, list, tuple)) or row["scorable"] != ({tid: scorable[tid]} if tid in scorable else {}):
            return local()
    sha = options.get("harness_sha", "")
    try:
        files = source.snapshot(repo, sha, allowed)
    except (ValueError, OSError, subprocess.CalledProcessError):
        files = None
    if files is None or any((Path(repo) / ".state").glob("*")):
        return local()

    def trial(repo, task, **kwargs):
        row = assigned.get(task["task_id"])
        if (row is None or task != row["task"] or set(kwargs) - {"setup", "verifier", "env", "sandbox", "run_id", "run_seed",
                            "recordings_root", "trial_id", "harness_runtime_identity", "_expected_external"}
                or kwargs.get("_expected_external") not in (None, {})
                or not kwargs["sandbox"] or not row["verification_context"]
                or any(row[k] != kwargs.get(k) for k in ("setup", "verifier", "env"))
                or not supported(task, row["setup"], row["verifier"], row["env"])):
            return run_one(repo, task, **kwargs)
        request = {**row, "candidate": files, "tree": sha, "model": wire.model_binding(),
                   "run_id": kwargs["run_id"], "run_seed": kwargs["run_seed"],
                   "trial_id": kwargs.get("trial_id"),
                   "runtime_digest": wire.digest(kwargs.get("harness_runtime_identity")),
                   "executor": wire.executor_digest(), "dataset": dataset, "profiles": profiles}
        answer, job_id = _exchange(request)
        if answer == {"status": "not_started", "reason": "worker_binding_unavailable"}:
            return run_one(repo, task, **kwargs)
        if set(answer) == {"error"}:
            raise RuntimeError(f"remote trial {job_id} failed: {answer['error']}")
        result = wire.trial_result(answer, task["task_id"], sha, row["verification_context"])
        result.setdefault("runtime_services", {})["task_worker"] = {
            "job_id": job_id, "protocol": wire.VERSION, "executor": request["executor"], "tree": sha}
        trial_dispatch.mark(answer["dispatch"])
        return result

    return local(trial_executor=trial)
