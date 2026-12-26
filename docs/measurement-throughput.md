# Optional measurement scheduling

These settings belong to the host running the driver. Both default to the existing behavior.
Keep model parameters, trial counts, and verification rules identical across comparisons.
Set the switches in the launcher environment before starting a new run.

## Coalescing concurrent runtime checks

Set `HG_BATCH_RUNTIME_CHECKS=1` to combine simultaneous checks of a prepared
DeepSeek Harness installation in the host process. A group collects requests for
15 milliseconds before the trusted resolver opens files. Each group performs
a fresh full scan. A caller arriving during a scan waits for a subsequent
scan, even if the first caller is still reading the same installation.
A failing scan fails its entire group. No digest is reused across groups.

The resolver, physical bindings, launcher restrictions and byte checks stay
intact. Separate worker processes and the agent's own startup checks stay
independent. Batching can add latency for a single caller, so measure it with
the intended task concurrency. Keep installed dependencies immutable for
the duration of the experiment.

## Independent trials using idle slots

Set `HG_TRIAL_PARALLELISM=2` to allow a task to run up to two independent
trials together. The accepted values are 1–64. A value of 1 preserves serial
trials. Both `--jobs` and `--trials` are still upper bounds. For example, with
31 tasks, 31 jobs and four trials, each unfinished task reserves one slot.
After two tasks finish, up to two of the remaining tasks can borrow a
second slot at their next trial boundary. No extra trial is added to the plan.

The operator must establish that each trial starts from an independent
sandbox and that overlapping trials do not share an external stateful
resource. The scheduler only enables this path for isolated file tasks
with local command verifiers and supported declarations. Shared GPU slots,
strict task budgets, special evidence or repeated-trial protocols, custom
executors, visual or diagnostic runs and unsupported declarations keep
serial trials. Additional trials may raise request concurrency even with the
same job limit. Watch provider throttling.

Each wave waits for its actors to exit. One coordinator processes results in
trial order and writes task evidence once. A stop within a wave prevents
new waves. Calls already dispatched after the stopping trial still count
toward usage. Their scores are discarded. This can spend more on failed
tasks than serial execution. Review the optional
`cost.actor_execution.trial_parallelism` fields in measured points.
`limit` is the configured limit after clipping, `max_wave` the largest
scheduled wave and `after_stop` the count discarded after a stopping trial.
A wave of one is possible even with the switch enabled.

Use a fresh run and record the switches in the run manifest of your launcher.
Keep the setting fixed across runs being compared. Retries, external model
variability and timing can still affect measurements.

## Run provenance and cost

The driver records both switches in `run_meta.json` under `config.runtime`
as `batch_runtime_checks` and `trial_parallelism`. A resumed run must use
the same values. Missing fields on older runs mean false and 1. Updating
the platform changes its content fingerprint even with both switches off.
For controlled comparisons use the same platform revision throughout.

For host launchers that construct an environment allowlist, forward the
switches to the driver. File actors and editor subprocesses do not need them.
An installed wheel includes both new modules. Source bundles that enumerate
individual Python files must also ship `eval/containers/admission_batch.py`
and `eval/run/spare_trials.py`. Remove any legacy inventory wrapper that
shares a scan with late arrivals before enabling batched checks.

A custom `run_one_trial` hook keeps the serial path so its admission checks
still run. Keep shared GPU budgets in place for all participants that use
them. A run with one trial per task cannot gain parallelism within a task.

Use `cost.actor_execution` for actual dispatches, including work discarded
after an early stop. An actor exception still aborts the evaluation. With
progress recording enabled, the coordinator waits for the other actors and
records available usage in an invalid progress entry before re-raising.
A missing usage report remains unknown. Use reported totals as lower bounds.
The existing trace contract reads the last usage entry per trial. Adapters
with independent retry sessions must emit a cumulative entry or reconcile
against the provider ledger. A cache hit does not count as a fresh dispatch.
