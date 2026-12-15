"""Measure one task whose state *is* the container's filesystem.

Split out of `eval/run/runner.py` (stage 4). INTERFACE.md §2.5.9: the harness runs inside the
task's own image, the platform snapshots the container afterwards, and the check runs
against that snapshot. It is the longest single path in the platform and the one with the
most moving parts -- a model gateway, a published network, a snapshot image, a teardown that
has to run even when the path above raised -- so it is the single function this split most
needed to isolate.

The seam: it takes a task and its environment and returns a result dict. It reads traces
through `eval.observe.tracing` and takes verdicts through `eval.verification.verifier`.
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import eval.containers.container as container_mod
import eval.containers.harness_runtime as harness_runtime
import eval.service.modelgate as modelgate_mod
from eval.service.inherited_chat_route import InheritedChatRoute
from eval.service.native_model_route import NativeModelRoute
import eval.observe.progress as progress_mod
from eval.observe import trial_dispatch
import eval.service.services as services_mod
import eval.service.web_gateway as web_gateway_mod
from eval.containers import external_runtime
from harnessgrad.execution import candidate_runtime
from harnessgrad.execution.python_runtime import python_exec_runtime
from eval.service.services import label
from eval.ckpt.git_state import STATE_DIRNAME
from eval.run.integrity import PLATFORM_ROOT
from eval.run.task_contract import runtime_task, with_cli_task
from eval.run.task_output import (
    answer_contains_credential, credential_refusal, protect_agent_output, redact_diagnostic, redact_trace,
)
from eval.observe.tracing import _last_identity, _materialize
from eval.verification.verifier import _verify_container_state


def _codex_platform_python(repo: Path) -> str | None:
    """Opt in to the mounted stdlib for Codex on images with pre-3.11 Python.

    A virtualenv executable may link through a version alias outside the two
    read-only interpreter mounts. Execute the resolved base interpreter.
    """
    if os.environ.get("HG_CODEX_CONTAINER_PYTHON") != "platform":
        return None
    manifest = json.loads((repo / "harness.json").read_text())
    if manifest.get("external_adapter") != "codex" or not manifest.get("_codex_runtime"):
        return None
    if manifest.get("install"):
        raise ValueError("Codex platform interpreter requires a stdlib-only adapter")
    executable = Path(sys.executable).resolve(strict=True)
    if not executable.is_relative_to(Path(sys.base_prefix)):
        raise ValueError("base interpreter is outside the platform runtime")
    return str(executable)


def _run_one_container_state(repo: Path, task: dict, *, env_spec: dict, setup,
                             verifier, timeout_s: int, verify_timeout_s: int,
                             run_id: str, run_seed: str,
                             recordings_root: Path | None,
                             runtime_paths: tuple[Path, ...] = (),
                             runtime_env: dict[str, str] | None = None,
                             runtime_receipt: dict | None = None,
                             harness_runtime_identity: dict | None = None) -> dict:
    """Run a task whose state is the container's own filesystem. INTERFACE.md §2.5.9.

    The order is the design, so it is spelled out here in the same steps the contract
    uses. What makes it worth its extra moving parts is step 6-7: the check's inputs and
    its reward directory are created **after** the harness has stopped, so the harness
    never had access to either -- which is what keeps §2.2's invariants true even though
    the task state travels by snapshot rather than by re-materialization.
    """
    repo = Path(repo).resolve()
    task_mount = env_spec.get("workdir") or container_mod.DEFAULT_WORKDIR
    tid = task["task_id"]
    name = label(f"hg-{run_id or 'run'}-{tid}")
    snapshot_tag = f"hg-snapshot:{label(f'{run_id or "run"}-{tid}')}"
    snapshot = None
    created = False
    network_name = None
    gateway = None
    upstream = None
    web_gateway = None
    answer = trace = ""
    managed = harness_runtime_identity
    def runtime_record():
        return (python_exec_runtime.record(managed, env_spec,
                    python_minor=json.loads((repo/'harness.json').read_bytes())['runtime']['python'])
                if managed is not None else harness_runtime.record(
                    overlay, platform_interpreter=(image_python_here is None)))
    #: The task this work belongs to, and the phases it reports. `None` outside a run
    #: (a unit test, a direct call), in which case every phase below is a no-op.
    held = progress_mod.task_of()
    phases = progress_mod.phases_for(held)

    # A throwaway host directory for what has to be copied in or read back out. Not a
    # bind mount: that is the whole point of this state kind.
    with tempfile.TemporaryDirectory(prefix="hg-cstate-") as tmp:
        staging = Path(tmp)
        capture_mounts = []
        if (runtime_env or {}).get("HG_RESPONSES_OVERLAY_SHA256"):
            (staging / ".responses").mkdir()
            # Bounded writer logs directly into this task-owned bind. Do not use
            # unbounded docker cp to extract provider output from the container.
            capture_mounts = ["--mount", f"type=bind,src={staging / '.responses'},dst={task_mount}/.responses"]
            runtime_env = {**runtime_env, "HG_RESPONSES_ARTIFACT_DIR": f"{task_mount}/.responses"}
        try:
            # Step 1. The harness tree read-only at its own host path, and its scratch
            # space as a **tmpfs** -- so nothing the containerised harness writes as root
            # lands on the host, and the scratch is not committed into the graded
            # snapshot either.
            state_dir = repo / STATE_DIRNAME
            state_dir.mkdir(exist_ok=True)

            with phases("create"):
                # The internal network is created unconditionally: it is where the model
                # gateway is published, and a harness with no model is not being measured.
                network_name = services_mod.create_network(run_id or "run", tid)
                # The harness's own dependencies, resolved for this image's Python
                # version and mounted read-only from outside the image. It is a **bind
                # mount**, which is what keeps it out of the graded snapshot: measured,
                # `docker commit` records the mount target as an empty directory and
                # nothing under it, so the check's fresh container never sees these
                # packages. See `eval/containers/harness_runtime.py`.
                platform_python = _codex_platform_python(repo) if managed is None else None
                image_python_here = (container_mod.image_python(env_spec["image"])
                                     if managed is None and not platform_python else None)
                overlay = None if managed is not None else harness_runtime.lookup(
                    repo, image_python_here or platform_python or sys.executable,
                    image=env_spec["image"],
                    image_digest=env_spec.get("image_digest"))

                # A per-trial socket reaches the fixed provider even when a host
                # firewall blocks TCP from an internal Docker network.
                model_mounts = []
                if (platform_python and os.environ.get("HG_CODEX_TASK_RELAY") == "1"
                        and os.environ.get("HG_AGENT_BACKEND", "mock") != "mock"):
                    connection = {k: os.environ.get(k) for k in ("HG_AGENT_BASE_URL", "HG_AGENT_API_KEY")}
                    upstream = InheritedChatRoute.bind_actor(connection)
                    gateway = NativeModelRoute(upstream.base_url).start()
                    forwarder = Path(__file__).resolve().parents[1] / "service/native_model_forwarder.py"
                    model_mounts = [
                        "--mount", f"type=bind,src={gateway.socket_path},dst=/run/hg-model.sock,readonly",
                        "--mount", f"type=bind,src={forwarder},dst=/run/hg-forwarder.py,readonly",
                    ]

                container_mod.create(
                    name, image=env_spec["image"],
                    limits=container_mod.limits_from(env_spec), network=network_name,
                    run_id=run_id, task_id=task["task_id"],
                    extra_mounts=tuple(
                        ["--mount", f"type=bind,src={repo},dst={repo},readonly"] + capture_mounts + model_mounts
                        + [a for pth in (tuple(runtime_paths)
                                         + harness_runtime.extra_paths(overlay)
                                         + (() if image_python_here or managed is not None
                                            else container_mod.interpreter_paths()))
                           for a in ("--mount",
                                     f"type=bind,src={pth},dst={pth},readonly")]),
                    # The harness's scratch and its HOME/XDG/TMPDIR are tmpfs, so nothing
                    # the platform created for its own bookkeeping ends up inside the
                    # snapshot the check grades. The snapshot should be the harness's work,
                    # not the platform's plumbing.
                    tmpfs=(str(state_dir),
                           container_mod.env_home(task_mount)))
            created = True
            if env_spec.get("network") == "bridge":
                container_mod.network_connect(name, "bridge")

            with phases("prepare"):
                setup_root = staging / ('initial' if managed is not None else 'setup')
                if managed is not None:
                    setup_root.mkdir()
                # Step 2. SETUP, copied in rather than mounted.
                if setup and setup.get("files"):
                    _materialize(setup_root, setup.get("files"), PLATFORM_ROOT)
                    if managed is None:
                        container_mod.cp_in(name, setup_root, task_mount, contents=True)

                manifest = json.loads((repo / "harness.json").read_text())
                entry = manifest["entrypoint"]
                task_file = (setup_root if managed is not None else staging) / 'task.json'
                public_task = runtime_task(task, setup, verdict_kind=(verifier or {}).get("kind"))
                task_file.write_text(json.dumps(with_cli_task(public_task)))
                if managed is not None:
                    # Copying the initial directory also creates a missing task
                    # directory, without starting the image before SETUP is ready.
                    container_mod.cp_in(name, setup_root, task_mount, contents=True)
                else:
                    container_mod.cp_in(name, task_file, f"{task_mount}/task.json")
                # No `mkdir` for the scratch or the home directory: they are `--tmpfs`
                # mounts, and docker creates their mount points at **create** time. The
                # first version called `mkdir_in` here, which uses `docker exec` -- and a
                # container that has not been started cannot be exec'd. Measured:
                # `container ... is not running`.

                image_python = image_python_here or platform_python
                argv = (python_exec_runtime.actor_argv(managed, env_spec, repo, entry)
                        if managed is not None else [image_python or sys.executable, str(repo / entry)])
                argv += ['--task', f'{task_mount}/task.json', '--workdir', task_mount]

                child_env = container_mod.container_env(task_mount, deadline_s=timeout_s)
                child_env.update(runtime_env or {})
                child_env["HARNESSGRAD_STATE"] = str(state_dir)
                # Prepended, not replacing: a harness that sets its own `PYTHONPATH` is not
                # the platform's to overwrite.
                child_env.update(harness_runtime.env_for(overlay))
                if managed is not None:
                    child_env = python_exec_runtime.actor_environment(child_env,
                        python_exec_runtime.placement(managed, env_spec)['artifact'], image=True)
                if upstream is not None:
                    child_env.update(connection)
                    argv = [platform_python, "-I", "-S", "/run/hg-forwarder.py",
                            "/run/hg-model.sock", gateway.path, "--", *argv]
                credential = protect_agent_output(external_runtime.adapter_name(manifest, repo), child_env)

                if env_spec.get("web"):
                    web_gateway = web_gateway_mod.WebGateway(
                        bind_host=services_mod.gateway_ip(network_name),
                        record_path=((recordings_root or staging) / tid / "web" /
                                     "requests.jsonl"),
                        enable_search=bool(env_spec["web"].get("search")),
                        enable_fetch=bool(env_spec["web"].get("fetch"))).start()
                    child_env["HG_SVC_WEB_URL"] = web_gateway.url

                # Step 3's precondition: the model has to be reachable from inside, and the
                # wrong fix is giving the task the internet it did not ask for.
                base = child_env.get("HG_AGENT_BASE_URL")
                if gateway is None and base and os.environ.get("HG_AGENT_BACKEND", "mock") != "mock" \
                        and modelgate_mod.is_host_local(base):
                    target, path = modelgate_mod.split(base)
                    bind = services_mod.gateway_ip(network_name)
                    gateway = modelgate_mod.ModelGateway(
                        bind_host=bind, target=target, path=path).start()
                    child_env["HG_AGENT_BASE_URL"] = gateway.base_url

                container_mod.start(name)
                # The environment names five scratch directories and `docker create`
                # makes one of them: a `--tmpfs` brings its own mount point and no child
                # of it, so `HOME` exists and `TMPDIR=<home>/tmp` does not. A harness that
                # believes the environment it was given then starts against a path the
                # platform invented -- see `container_mod.writable_env_dirs`. Created here
                # rather than at create time because `mkdir_in` is a `docker exec`, and a
                # container that has not been started cannot be exec'd (the first version
                # of this file did it earlier and was told `is not running`).
                for scratch in container_mod.writable_env_dirs(task_mount):
                    container_mod.mkdir_in(name, scratch, "0755")

            # Step 3.
            exit_code, stderr = None, ""
            with phases("agent"):
                if managed is not None and not candidate_runtime.matches_source(repo, managed):
                    raise ValueError('Managed candidate source changed after runtime admission')
                try:
                    trial_dispatch.mark("dispatched")
                    proc = container_mod.exec_in(name, argv, cwd=task_mount,
                                                 env=child_env, timeout_s=timeout_s)
                    exit_code = proc.returncode
                    stderr = redact_diagnostic(proc.stderr, credential)[-2000:]
                except subprocess.TimeoutExpired:
                    exit_code, stderr = -1, f"timeout after {timeout_s}s"

            with phases("snapshot"):
                # Step 4. Stopping the whole container is what makes "nothing the harness
                # started is still running" structural rather than best-effort, and a
                # stopped container is still committable. Admission and commit failures are
                # platform failures, never harness scores.
                try:
                    container_mod.stop(name)
                    # Inspect the text submission before keeping a scored image.
                    if container_mod.cp_out(name, f"{task_mount}/answer.txt", staging / "answer.txt"):
                        answer = (staging / "answer.txt").read_text()
                        if answer_contains_credential(answer, credential):
                            return credential_refusal(task)
                    snapshot = container_mod.commit(name, snapshot_tag)
                except container_mod.SnapshotUnavailable as exc:
                    return {"task_id": tid,
                            "invalid": {"stage": "snapshot", "service": "docker",
                                        "detail": str(exc)},
                            "answer": "", "trace": trace, "exit_code": exit_code,
                            "stderr": stderr, "env_usage": {}, "identity": _last_identity(trace),
                            "harness_runtime": runtime_record(),
                            "model_gateway": None, "web_gateway": None}

                # A stopped container still has its diagnostic files.
                if container_mod.cp_out(name, f"{task_mount}/trace.jsonl",
                                        staging / "trace.jsonl"):
                    trace = redact_trace((staging / "trace.jsonl").read_text(), credential)

            # Steps 5-9.
            with phases("verify"):
                verdict = _verify_container_state(
                    snapshot, verifier, expected_snapshot=snapshot,
                    task_mount=task_mount, staging=staging,
                    timeout_s=verify_timeout_s, run_id=run_id or "run", task_id=tid,
                    network=(network_name if network_name is not None
                             else env_spec.get("network", "none")),
                    declared_network=env_spec.get("network", "none"),
                    limits=container_mod.limits_from(env_spec))

            return {"task_id": tid, "answer": answer, "trace": trace,
                    "exit_code": exit_code, "stderr": stderr, "verdict": verdict,
                    "env_usage": {}, "identity": _last_identity(trace),
                    "harness_runtime": runtime_record(),
                    "model_gateway": ({"published": True,
                                       "target": f"{gateway.target[0]}:{gateway.target[1]}",
                                       **gateway.account()}
                                      if gateway is not None else None),
                    "web_gateway": ({"published": True, "url": web_gateway.url,
                                     "search": web_gateway.search,
                                     "fetch": web_gateway.fetch}
                                    if web_gateway is not None else None)}
        finally:
            # Teardown is a phase like any other, and it is the one that used to be
            # invisible while it took minutes: removing one image per task plus the
            # network, with nothing printed. It runs inside the task's context, so it
            # reports even when the path above raised.
            try:
                with phases("teardown"):
                    if upstream is not None:
                        upstream.stop()
                    if gateway is not None:
                        gateway.stop()
                    if web_gateway is not None:
                        web_gateway.stop()
                    if snapshot is not None:
                        container_mod.remove_image(snapshot)
                    if created:
                        container_mod.remove_container(name)
                    if network_name is not None:
                        services_mod.remove_network(network_name)
            finally:
                if capture_mounts and runtime_receipt is not None:
                    from eval.containers.responses_overlay import collect_capture
                    runtime_receipt["responses_capture"] = collect_capture(staging)
