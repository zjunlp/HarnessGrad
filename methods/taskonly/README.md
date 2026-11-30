# Remote training trials

The optional task-only launcher sends one assigned training trial to a trusted Jupyter worker. The native coordinator owns round selection, admission, caching, trace and progress writes, and aggregation. Validation and test scoring use the normal local evaluator.

## Run

Use the same installed HarnessGrad revision, Python version and task model configuration on both hosts. For each worker, serve a private Jupyter Contents root over HTTPS or an SSH tunnel to a loopback address. Create a shared random signing key of at least 32 bytes. Store credentials outside the served directory, the platform, and any directory exposed to candidates or improvement methods.

On the worker, set `HG_TASK_DAEMON_ROOT` to `<Jupyter root>/taskworker` and `HG_TASK_WORKER_TOKEN_FILE` to the signing key file. Start the worker from the checkout.

```sh
python -m methods.taskonly.task_daemon
```

On the coordinator, set `HG_TASK_WORKERS` to the comma-separated Jupyter base URLs, `HG_TASK_WORKER_TOKEN_FILE` to the signing key file, and `HG_TASK_JUPYTER_TOKEN_FILE` to the Jupyter authentication token file accepted by those endpoints. The coordinator checks that an anonymous request to the queue is denied. Pass normal driver arguments after `--`.

```sh
python -m methods.taskonly.taskonly_go -- --dataset DATASET --side train --harness HARNESS
```

Both ends use signed JSON in `taskworker/v2`. Upgrade them together. Old pickle queues, the custom entrypoint and the worker-local verification override are unsupported.

## What travels

- One frozen public task, its own scoring and setup declarations, and the bytes of approved files from the committed candidate tree. The base harness fixes the source paths through its entrypoint, install file and component manifest. The worker recomputes the Git tree after materialization.
- Eligible tasks use a sandboxed native files environment with `network=none` and an inline answer or command verdict. Host-dependent services, recordings, strict task budgets, visual evidence, unrecognized task fields and ambiguous partitions use the coordinator. A changed working copy or an undeclared candidate file also uses the coordinator.
- The worker checks its executor, scoring profile, task model route, candidate runtime binding and task verification context. Managed candidates need an exact worker-side runtime for remote execution. A signed pre-launch runtime refusal permits local scoring. After submission, a timeout with unknown completion raises an error and includes the job ID.
- Workers return one signed trial record. The coordinator chooses every destination and records the worker job ID with runtime diagnostics. Completed replies are retained in the private outbox. A daemon interrupted after claim leaves a `.running` receipt for reconciliation.

## Offline acceptance

From the repository root, run the packet tests below. The managed Loop control uses the repository's standard prepared wheel cache (`UV_CACHE_DIR` or `HG_HARNESS_WHEELHOUSE`). HTTP is intercepted locally. The tests invoke native sandboxed actors and scorers using synthetic tasks and the mock model backend.

```sh
python3.12 -m pytest -q tests/quality/test_taskonly_dispatch.py
```
