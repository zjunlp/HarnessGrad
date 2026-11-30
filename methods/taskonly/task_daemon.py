"""Consume signed v2 training trials from a trusted worker's Jupyter queue."""
import argparse
import os
import sys
import tempfile
import time
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

from eval.observe import trial_dispatch
from eval.run.runner import run_one
from harnessgrad.execution import candidate_runtime
from harnessgrad.provenance import measurement_components, scoring_identity, verification_context
from methods.taskonly import source, wire
from methods.taskonly.task_dispatch_v2 import supported


def execute(request, repo, *, private_paths):
    tid = request["task"]["task_id"]
    setup, verifier, env = (request[k] for k in ("setup", "verifier", "env"))
    if (not supported(request["task"], setup, verifier, env)
            or set(request["scorable"]) - {tid} or request["model"] != wire.model_binding()):
        raise ValueError("worker task or model binding mismatch")

    def check():
        current = verification_context.capture([request["task"]], request["scorable"],
            {tid: setup}, {tid: verifier}, {tid: env}, sandbox=True)
        if verification_context.problems(request["verification_context"], current):
            raise ValueError("worker verification context mismatch")

    if request["executor"] != wire.executor_digest():
        raise ValueError("worker execution implementation mismatch")
    profiles = [scoring_identity.resolve(request["dataset"]), measurement_components.resolve(request["dataset"])]
    if request["profiles"] != wire.digest(profiles):
        raise ValueError("worker scoring profile mismatch")
    check()
    source.materialize(request["candidate"], repo)
    tree = source.tree_id(repo, request["tree"])
    if tree != request["tree"]:
        raise ValueError("materialized candidate tree mismatch")
    try:
        runtime = candidate_runtime.admit(repo, None, setups={tid: setup or {}},
                                          envs={tid: env or {}}, sandbox=True)
    except (OSError, ValueError, candidate_runtime.RuntimeUnavailable):
        return {"status": "not_started", "reason": "worker_binding_unavailable"}
    if request["runtime_digest"] != wire.digest(runtime):
        return {"status": "not_started", "reason": "worker_binding_unavailable"}
    dispatch = {}
    token = trial_dispatch.enter(dispatch)
    try:
        result = run_one(repo, request["task"], setup=setup, verifier=verifier, env=env,
            run_id=request["run_id"], run_seed=request["run_seed"], trial_id=request["trial_id"],
            harness_runtime_identity=runtime, sandbox=True,
            _private_paths=private_paths)
    finally:
        trial_dispatch.leave(token)
    check()
    if any((repo / ".state").iterdir()):
        raise ValueError("stateful candidate requires coordinator execution")
    return {"result": result, "tree": tree, "context": request["verification_context"],
            "dispatch": dispatch.get("status", "unknown")}


def process(claimed, queue, secret):
    identity = wire.job_id(claimed.stem)
    try:
        with claimed.open("rb") as stream:
            request = wire.decode(stream.read(wire.LIMIT + 33), secret, "trial", identity)
        with tempfile.TemporaryDirectory(prefix="hg-task-worker-") as temp:
            repo = Path(temp) / "trial" / "candidate"
            private = [queue.resolve(), Path(os.environ["HG_TASK_WORKER_TOKEN_FILE"]).resolve()]
            for name in ("JUPYTER_TOKEN_FILE", "HG_TASK_JUPYTER_TOKEN_FILE"):
                if os.environ.get(name):
                    private.append(Path(os.environ[name]).resolve())
            # Both actor and command verifier consult this variable. Their
            # shared read-only work root must contain only this single trial.
            previous = os.environ.get("HARNESSGRAD_WORK_ROOT")
            os.environ["HARNESSGRAD_WORK_ROOT"] = temp
            try:
                payload = execute(request, repo, private_paths=tuple(private))
            finally:
                if previous is None:
                    os.environ.pop("HARNESSGRAD_WORK_ROOT", None)
                else:
                    os.environ["HARNESSGRAD_WORK_ROOT"] = previous
        raw = wire.encode(payload, secret, "result", identity)
    except Exception as exc:
        raw = wire.encode({"error": f"{type(exc).__name__}: {exc}"[:1024]}, secret, "result", identity)
    target = queue / "outbox" / (identity + ".json")
    tmp = target.with_suffix(".part")
    tmp.write_bytes(raw)
    tmp.replace(target)
    claimed.unlink()


def main():
    argparse.ArgumentParser(description=__doc__).parse_args()
    secret = wire.key()
    queue = Path(os.environ["HG_TASK_DAEMON_ROOT"]).resolve() / "v2"
    inbox = queue / "inbox"
    for directory in (inbox, queue / "outbox"):
        directory.mkdir(mode=0o700, exist_ok=True, parents=True)
    while True:
        for job in sorted(inbox.glob("*.job")):
            try:
                identity = wire.job_id(job.stem)
            except ValueError:
                continue
            claimed = job.with_suffix(".running")
            try:
                # Do not replay a claimed trial after a crash or a repeated PUT.
                os.link(job, claimed)
            except (FileExistsError, FileNotFoundError):
                continue
            job.unlink()
            if (queue / "outbox" / (identity + ".json")).exists():
                claimed.unlink()
                continue
            process(claimed, queue, secret)
        time.sleep(1.5)


if __name__ == "__main__":
    main()
