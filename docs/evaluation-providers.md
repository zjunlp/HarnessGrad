# External benchmark evaluation

HarnessGrad can delegate candidate evaluation to a trusted provider while keeping its existing RSI method process, candidate loop, task selection and method feedback channel. Native standalone execution remains the default. The earlier `--trial-executor` integration has been removed: an external provider does not execute HarnessGrad `run_one`, native SETUP, VERIFY or dataset runtime preparation.

## Driver configuration

```sh
python driver.py \
  --harness-path /absolute/path/to/candidate \
  --dataset my-benchmark \
  --evaluation-provider orbit_evals.adapters.harnessgrad:create_provider \
  --evaluation-config /absolute/path/to/orbit-evaluation.json \
  --split /absolute/path/to/study-split.json --side train \
  --sampling all --rounds 1 --trials 1 --jobs 1 \
  --method-entrypoint 'python /absolute/path/to/method/run.py' \
  --improver none \
  --run-id external-study \
  --runs-root /absolute/path/to/results --work-root /absolute/path/to/work
```

`--improver none` is suitable only when the method carries its own improver or is an offline control. Configure the ordinary improver for methods requiring one. The method sandbox is independent of the provider's benchmark execution boundary; `--no-sandbox` changes the method subprocess boundary only on this route.

An Orbit provider configuration is nonsecret JSON:

```json
{
  "benchmark": "registered-benchmark-id",
  "work_root": "/absolute/path/to/evaluation-tickets",
  "orbit": ["orbit"],
  "python": "python3"
}
```

The Orbit Python SDK must be importable in the driver. Credential references are resolved in the Orbit daemon environment; credential values must not be placed in provider JSON. Orbit resource policies own execution concurrency. The default `--jobs 1` is a native compatibility placeholder and does not impose a one-Run limit on Orbit; nondefault values are rejected by the Orbit provider. Orbit's benchmark must explicitly declare the `orbit.candidate/1` capability and an official aggregation rule. Register the benchmark in Orbit first; no corresponding native HarnessGrad dataset adapter is required.

A split file contains explicit benchmark IDs, for example:

```json
{"train": ["training-task"], "eval": ["heldout-task"]}
```

HarnessGrad owns this partition. Evaluation runs use `--side eval`; they measure one candidate without calling the RSI method. Supply the selected candidate's saved `state_after_roundN` directory with `--harness-path`. Separate study manifests can select validation and final test cohorts. The provider sees only the selected task IDs and repetition count, not permission to choose another cohort. `--tasks` and `random_N` sampling narrow the selected side. `random_N` keeps the native deterministic sampling rule (fixed sampling seed 0); `--seed` is forwarded as run context and does not change that rule. On train-side `--sampling all`, the existing `--round-task-selector FILE.py` selects each subsequent round from the H0 training pool after the candidate is frozen. Its receipts and source digest remain owned by HarnessGrad; only selected IDs are sent to the provider.

## Provider protocol

`MODULE:FACTORY` resolves a trusted Python plugin, not a method or candidate module. `factory(options: dict)` returns an object with these methods:

```python
provider.catalog(dataset: str) -> dict
provider.evaluate(candidate: dict, task_ids: list[str], trials: int, context: dict) -> dict
provider.cancel() -> None
provider.close() -> None
```

`cancel` and `close` must be idempotent. Both must drain owned executions and confirm cleanup; errors must propagate. The driver invokes `cancel` when an operation fails or is interrupted and always invokes `close`. Providers must not return while resources remain leased.

`catalog` returns `schema: harnessgrad.evaluation-catalog/1`, a `benchmark` identity containing nonempty `id` and `revision`, a `metric` with `name` and `direction`, and a public `tasks` list. Each task contains `task_id`, optional `goal` and optional public `metadata`. Optional `partitions` contains disjoint `train` and `eval` lists. Never include reference answers, hidden tests, verifier commands or private environment assets.

`evaluate` receives `schema: harnessgrad.evaluation-candidate/1`, an immutable copied source directory, its `digest`, `entrypoint`, symbolic `argv`, `runtime` and `install` declarations, and `configuration`. Configuration exports effective `HG_AGENT_*` settings; `credential_env` contains environment-variable references only. Judge/environment configuration and credentials are not exported as Agent configuration. Context contains `run_id`, `round`, `seed`, `side`, `dataset`, `jobs`, and a caller-owned `artifacts_dir`.

The provider returns:

```json
{
  "schema": "harnessgrad.evaluation-result/1",
  "benchmark": {"id": "benchmark", "revision": "content-identity"},
  "candidate_digest": "the-input-candidate-digest",
  "aggregate": {"value": 0.75, "metric": {"name": "score", "direction": "maximize"}},
  "measurement": {
    "per_task": {"task": 0.75},
    "trials": 1,
    "traces": {"task": "public Agent trace"},
    "verdicts": {"task": {"score": 0.75, "detail": "public benchmark feedback"}}
  },
  "execution": {"status": "succeeded"},
  "cleanup": {"complete": true},
  "validity": {"valid": true},
  "artifacts": []
}
```

`aggregate.value` is the benchmark's own aggregate and is copied to the curve unchanged. HarnessGrad does not invoke its native scoring registry or aggregation policy. A provider may supply `per_task_trials`, `trial_traces`, and `trial_verdicts` alongside the per-task feedback; these retain repeated-trial evidence. The Orbit adapter projects the benchmark report's valid per-trial metric values to per-task arithmetic means for method feedback, preserving the raw values. This descriptive projection never replaces or rescales the official aggregate.

Execution, cleanup and validity are separate facts. An invalid measurement must have a null aggregate. A valid measurement must cover all requested tasks and confirm successful execution and cleanup. Provider results are retained under `evaluations/round-N/result.json`; source snapshots and provider tickets/artifact references permit inspection. The standard method channel receives only training-side feedback. There is no automatic ticket-based experiment resume in this version.

## Candidate execution and supported scope

The Orbit adapter ships the candidate source and a solve-only shim. The shim projects Orbit's public task instruction to a HarnessGrad task JSON and calls the existing `entrypoint --task ... --workdir ...`. It never imports the HarnessGrad runner, setup or verifier. The candidate follows the benchmark's output instructions, including `ORBIT_OUTPUT`; the shim does not reinterpret an `answer.txt` as a benchmark submission. Agent traces are copied into the solve Run's artifacts when present.

The initial protocol supports owned Python source. Agent CLI wrappers, unbound `runtime_paths`, and non-Python runtime declarations are rejected. Python dependencies must already be installed in the benchmark image or supplied through explicit read-only runtime mounts. The Orbit adapter requires a matching `requirements_digest` and `python_version` for declared dependencies; a candidate that changes its dependency lock must receive a newly prepared runtime before evaluation. It does not replace the benchmark image or run an implicit package install.

The current RSI engine expects larger reward to be better; lower-is-better metrics are explicitly rejected, never silently negated. Native-only scenario/preparation modes, strict budgets, diagnostic/visual capture, shared H0, native resume/reuse receipts and external baseline files are rejected on the external route. These refusals prevent mixing native scoring/runtime identities with external benchmark evidence. They do not change native standalone operation.

Validation uses explicit offline provider doubles and the real method subprocess. Passing these checks is not evidence that a model, GPU or production benchmark has been evaluated.
