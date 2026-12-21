# LightRSI training

Choose the host method as usual and add `--lightrsi both`. The host still chooses
parents, decides how many siblings to propose, and applies its own acceptance
rules. Two additional decisions affect training.

| Option | Training pool per candidate | Editing each proposal |
| --- | --- | --- |
| Omitted | Original host settings | Original host settings |
| `--lightrsi ara` | Adaptive half | Original host settings |
| `--lightrsi ua` | Original host settings | Up to three sequential edits |
| `--lightrsi both` | Adaptive half | Up to three sequential edits |

In an experiment JSON file, use `"method": "dgm", "lightrsi": "both"`.
The historical `method=lightrsi` wrapper retains its no-change and saturation
rules. Use the actual host method for the new options. Use a distinct run ID
for each condition and keep the variant, editor binding and selector unchanged
on resume.

## Choose the editor independently

| Hosts | Supported bindings |
| --- | --- |
| `dgm`, `hyperagents`, `sica_ci` | `fixed` (default) or `self` |
| `ahe`, `dream_rsi`, `harnessx`, `meta_harness`, `rrsi`, `tthe` | `fixed` |

[Editor binding](editor-binding.md) controls who runs the edit. DGM and
Hyperagents in self mode execute the selected parent. SICA-CI can select
different versions for the editor and the source. AHE keeps separate sibling
workspaces. Structured roles such as design and critique, as well as native
rollback and stop decisions, keep their original behavior. Each host may make
additional proposals, so three is a per-proposal limit, not a per-run limit.

These examples check the local configuration without requesting model output.
Configure the relevant [harness and editor](getting-started.md) first.

```bash
harnessgrad run --set method=ahe --harness loop --dataset demo --sampling all \
  --rounds 2 --improver dsh --lightrsi both --check-only

harnessgrad run --set method=dgm --harness codex --dataset demo --sampling all \
  --rounds 2 --editor-binding self --lightrsi both --check-only
```

## How the training budget is spent

**Adaptive rollout allocation (ARA).** Start with a measured H0 covering the
training pool. Use `--sampling all` and omit any separate selector. For N tasks,
select K = ceil(N/2). Rotate through the ceil(K/2) least recently measured tasks,
then use the highest rolling three-step Gittins indices among the rest.
Ties use task ID. Each frozen candidate gets a separate decision based on prior
fresh training observations, including earlier siblings in evaluation order.
The full ordered choices, strata, identities and policy hash are recorded in
`round_tasks/round-N.json`.

**Update accumulation (UA).** The editor sees a working copy and requests
one additional change at a time. It writes a separate `artifacts/item.json`
with a behavior ID, target check, preservation checks and optional interaction
check. See the [schema and acceptance loop](../methods/lightrsi/ua/batch.py).
The target must fail on the old code and pass on the proposed code.
Use assertions for behavioral checks. The study worker counts assertion
failures, other runtime exceptions and nonzero Python exits as failures.
Missing files, import errors, syntax errors, memory errors and timeouts
invalidate the check. A runtime exception alone can therefore satisfy the
pre-edit failure condition. Inspect the check when interpreting a repair.
Previously accepted checks must keep passing. A rejected change leaves the working copy
unchanged. An accepted edit with `needs_environment` closes the batch early.
The editor and evidence identities remain fixed within the proposal. Only the
final joint change goes to the host for its normal decision.

Checks require Linux, bubblewrap, nested user namespaces and the Python
dependencies of any local check in the method interpreter. The method runs an
offline isolation probe before editing. A static configuration check alone
cannot validate nested sandbox support. For an offline end-to-end example,
run `python -m pytest -q tests/quality/test_lightrsi_training.py` from a
source checkout. No provider or benchmark data is required.

Inspect `method_logs/round-N/lightrsi-ua.log` for batch outcomes and
`method_reported.update_accumulation` on submitted edits. For self edits,
`editor_calls` also records the actor, patch base and previous accepted call.
The method attempt ledger counts the invocation once, including rejected
proposals. Do not sum sibling copies of the same ledger entry.

## Scope of the implementation

The bundled allocator and SeqBatch decision loop reproduce the study rules.
The host supplies source validation, candidate transport, feedback, retry
budgets and the editor runtime. These can differ across hosts. A batch has
at most three edits. Separate recovery batches used for infrastructure
failures in some historical runs are outside this algorithm. For MiniSWE,
install its locked dependencies into the method Python environment so that
isolated subprocesses can import them. The generic worker does not mount a
particular server's runtime directory.

## EngDesign-Open training and Frontier-Eng transfer

For a DGM self-editing study, prepare a [DeepSeek Harness copy](../base_harness/deepseek-harness/README.md)
and [EngDesign-Open](../data/datasets/engdesign/README.md). Set the task
model and its connection on the target machine. Use the same model, task
order, split, source and verifier environment as the baseline.

```bash
HG_DGM_CHILDREN=3 HG_DGM_RETAIN=keep_all HG_DGM_TARGET_MODE=trace \
harnessgrad run --set method=dgm --harness-path "$HG_STUDY_HARNESS" \
  --dataset engdesign --split experiments/splits/engdesign/study.json \
  --side train --sampling all --seed 42 --trials 4 --jobs 31 --rounds 10 \
  --editor-binding self --lightrsi both --lightrsi-missing-h0 zero \
  --runs-root "$RUNS" --h0-from "$DONOR" --run-id dsh-eng-light --check-only
```

Remove `--check-only` only for an intended training run. The example uses a
strictly reusable original train donor under the same runs root. The platform
checks compatibility at import. Without a donor the driver measures H0 afresh.
A published trace export, or one shard of a split historical H0, cannot stand
in for that donor. Keep the original importer and evidence bundle when replaying
a historical multi-shard study.

The 61-task pool gives 16 rotation and 15 index selections per candidate.
With four trials the planned budget is 1,240 trials over ten candidates.
Report actual attempts separately when evaluation stops early.
By default ARA requires a score for every H0 task. The explicit zero option
seeds only recorded invalid, unscored H0 tasks for scheduling. Their IDs are
recorded in the selection receipt. Their original scores remain missing.

**Checkpoint readout.** For a parent-inheritance study, run
`python -m extras.lightrsi.rank "$RUNS/dsh-eng-light/curve.jsonl"`.
The tool starts from the graded H0 pool. Each child inherits the actual
parent's table, replacing only fresh graded entries. It reports an estimate
for each branch and picks the earliest maximum among candidates with fresh
observations. Missing or contradictory parent references are refused.
This readout does not modify native scores or perform any model calls.

Freeze the winner before evaluating [Frontier-Eng](../data/datasets/frontier_eng/README.md).
Use the same [45-task study roster](../tools/studies/engdesign.py) and one
trial per task. Run evaluation with zero editing rounds and omit the training
options. Compare on shared valid tasks and retain reported failures. Separate
test and any optional train-set completion costs from training costs.
