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

## Pi as the model-driven improver

Existing methods that require an editor can use the native Pi coding-agent CLI.
Install a pinned Pi release in a dedicated runtime directory before starting the
experiment. Declare it in a private, nonsecret registry selected by
`HG_IMPROVER_CONFIG`:

```json
{
  "default": "pi",
  "improvers": {
    "pi": {
      "name": "pi", "kind": "cli", "argv_style": "pi",
      "launcher": "/absolute/pi-runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      "runtime": ["/absolute/pi-runtime"], "interpreter": "node",
      "provider": "harnessgrad", "model": "improver-model",
      "base_url": "https://provider.example/v1",
      "api_key_env": "HG_METHOD_API_KEY", "wire": "openai-completions"
    }
  }
}
```

In the driver command above, select `--improver pi --improver-model improver-model`
and a model-driven method, for example
`--method-entrypoint 'python /absolute/HarnessGrad/methods/meta_harness/run.py'`.
Keep the ordinary method sandbox enabled. With `--rounds 1`, the existing
`meta_harness` rule receives one candidate slot and skips its batch-design stage;
the editor may still retry an unusable proposal. If all studied tasks already
pass, the native rule declines before calling Pi. It returns the unchanged
incumbent with `stop=False`; the current external path measures that source
again because native measurement reuse is disabled, then reaches the round
limit. Record this as a declined/unchanged round, not an improvement. The Pi
connection does not change that rule.
See [Pi CLI Meta-Harness](pi-improver.md) for the supported CLI interface.

The caller supplies `HG_METHOD_API_KEY` through its environment. Only this
credential is retained for Pi; the task agent's `HG_AGENT_API_KEY` is separate.
Each Pi invocation receives a newly generated configuration directory whose
`models.json` contains `"apiKey": "$HG_METHOD_API_KEY"`, never the credential
value. Operator Pi/Codex homes are not copied. Model and provider are explicit
CLI arguments, and ambient extensions, skills, context files and session reuse
are disabled. Solver credentials are independently resolved from environment
references by the Orbit daemon; provider JSON must contain no credential values.

The native Pi execution exercises this integration; there is no separate HTTP
readiness call or claim that every legitimate no-change turn uses tools. A zero process exit alone is insufficient. Pi must report the
selected provider/model, a successful final assistant stop, no pending tools and
a settled turn. An API error, abort, wrong model, incomplete turn or nonzero
process exit rejects the proposal even if Pi already edited files. The editor
archives the transcript before refusing those edits, preserving actual process
exit and completion validation separately. `HG_IMPROVER_TIMEOUT_S` bounds the
whole CLI invocation and kills its process group at the deadline; it is not a
per-request HTTP timeout. The shared usage ledger records final native Pi assistant usage, including failed
responses; missing or interrupted usage remains unknown. Streaming snapshots do
not count again. These are native response observations, not hidden HTTP retry
counts or inferred monetary costs. `model_options` and effective reasoning effort
are retained in the improver identity; see the Pi guide for supported metadata.

## Keeping solver conditions fixed

Export the same nonsecret `HG_AGENT_*` configuration for H0 and each candidate,
including model/backend/endpoint, step limit, per-call output token limit,
request timeout and retry settings used by the chosen harness. The Orbit adapter
snapshots effective settings, including unset values, and clears inherited
worker `HG_AGENT_*` defaults before restoring them. Provider `env` cannot
silently override an exported setting. Credentials remain references.

This establishes the same supplied solver settings. It does not establish an
unbypassable experiment-wide token or monetary budget: candidate code can change
its model-call behavior, a harness may not support a particular setting, and
retries/tool calls can consume different amounts. Keep traces and reported usage
when comparing candidates. Orbit separately enforces the benchmark Run's
resource and wall-clock limits. The external provider still rejects strict
`--budget-profile` mode; do not describe fixed environment settings as that gate.

## Provider protocol

`MODULE:FACTORY` resolves a trusted Python plugin, not a method or candidate module. `factory(options: dict)` returns an object with these methods:

```python
provider.catalog(dataset: str) -> dict
provider.evaluate(candidate: dict, task_ids: list[str], trials: int, context: dict) -> dict
provider.cancel() -> None
provider.close() -> None
```

`cancel` and `close` must be idempotent. Both must drain owned executions and confirm cleanup; errors must propagate. The driver invokes `cancel` when an operation fails or is interrupted and always invokes `close`. Providers must not return while resources remain leased. On the main thread, the external provider scope translates SIGTERM into a controlled interruption, drains cancellation and cleanup, then restores the previous signal handler. Repeated SIGTERM does not interrupt that cleanup. Calls on other threads do not install process signal handlers; their caller owns interruption. Native standalone execution retains its existing signal behavior.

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

Execution, cleanup and validity are separate facts. An invalid measurement must have a null aggregate. A valid measurement must cover all requested tasks and confirm successful execution and cleanup. Provider results are retained under `evaluations/round-N/result.json`; source snapshots and provider tickets/artifact references permit inspection. The standard method channel receives only training-side feedback. For a custom split, the private run metadata preserves its manifest and digest, while the method's round/history views omit held-out IDs. Orbit benchmark `review.items` and `review.details` become readable verdict `detail` and structured `evidence`, including the metric and solve/verify Run references. These fields survive saved verdicts; review file references and unknown extensions are not projected into method feedback. There is no automatic ticket-based experiment resume in this version.

## Candidate execution and supported scope

The Orbit adapter ships the candidate source and a solve-only shim. The shim projects Orbit's public task instruction to a HarnessGrad task JSON and calls the existing `entrypoint --task ... --workdir ...`. It never imports the HarnessGrad runner, setup or verifier. The candidate follows the benchmark's output instructions, including `ORBIT_OUTPUT`; the shim does not reinterpret an `answer.txt` as a benchmark submission. Agent traces are copied into the solve Run's artifacts when present.

The initial protocol supports owned Python source. Agent CLI wrappers, unbound `runtime_paths`, and non-Python runtime declarations are rejected. Python dependencies must already be installed in the benchmark image or supplied through explicit read-only runtime mounts. The Orbit adapter requires a matching `requirements_digest` and `python_version` for declared dependencies; a candidate that changes its dependency lock must receive a newly prepared runtime before evaluation. It does not replace the benchmark image or run an implicit package install.

The current RSI engine expects larger reward to be better; lower-is-better metrics are explicitly rejected, never silently negated. Native-only scenario/preparation modes, strict budgets, diagnostic/visual capture, shared H0, native resume/reuse receipts and external baseline files are rejected on the external route. These refusals prevent mixing native scoring/runtime identities with external benchmark evidence. They do not change native standalone operation.

Offline validation uses explicit provider doubles and the real method subprocess. Passing these checks is not evidence that a model, GPU or production benchmark has been evaluated.

## Validation and remaining limits

Development checks cover provider validation, explicit model settings, credential
references, public feedback persistence, held-out isolation, Pi completion and
usage events, and local SIGTERM delivery. Real checks exercised the formal driver
with an unchanged native SICA method and a native Pi editor, independent Orbit
solve/verify Runs, an evaluated candidate, separate saved-candidate held-out runs,
and cancellation draining child executions. This establishes an executable
integration path, not a claim that a proposed candidate improves benchmark scores.

A benchmark aggregate without a declared confidence interval remains unavailable
as `score_ci95: [null, null]`. The native SICA port reports that missing evidence
and does not assert a confidence-based kept-round decision. These runs do not
validate the complete statistical selection rule. Fixed supplied solver settings
still require candidate source and execution-trace review; the provider does not
add a hard token gateway or network allowlist.

The focused regression suite passed 115 checks. The broader R1 boundary check has
a pre-existing failure in `eval/containers/npm_runtime.py`, which imports
`base_harness.pi`; it is not reported as passing. The resolver's shared Pi helper
is a closed, standard-library-only metadata protocol, not an RSI implementation.
Both import-policy checks declare the exact shared dependency; the static graph
also checks that the helper itself imports only its declared standard-library modules.
