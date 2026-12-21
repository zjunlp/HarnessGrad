# Choosing the harness that performs an edit

HarnessGrad separates two decisions. A method chooses the source tree for a new candidate. The editor binding chooses the program that will modify the copy of that tree. Model weights stay fixed in both settings.

| Setting | Editor | Example |
| --- | --- | --- |
| Harness evolution, `--editor-binding fixed` | A separately configured CLI stays in charge of editing. This is the default. | DeepSeek Harness edits a Loop solver. |
| Recursive self-improvement, `--editor-binding self` | The method selects an archived task harness to run the editing task with the task model. | DGM selects H₃ to produce H₅. H₃ executes the edit on its own source copy, even if H₄ was measured more recently. |

Matching names or model IDs alone cannot establish which checkpoint executed the edit. A change to the solver can influence later edits when that version is selected to perform them. This does not imply that every change improves editing.

## Choose a setting

These commands run local preflight checks without launching a task or making a model request. Use the same task harness for both settings when comparing editor bindings. Configure the task agent first. Fixed editing also needs an installed CLI and its provider configuration.

```bash
harnessgrad run --set method=dgm --harness codex --dataset demo --sampling all \
  --rounds 5 --editor-binding fixed --improver dsh --check-only

harnessgrad run --set method=dgm --harness codex --dataset demo --sampling all \
  --rounds 5 --editor-binding self --check-only
```

For an experiment file, set `"editor_binding": "self"` alongside `"method": "dgm"`. Omission preserves fixed editing. For a real run, remove `--check-only` and set a distinct `--run-id` for each setting. A run can incur model charges. Keep the binding unchanged when using `--resume`. For evaluation use the frozen checkpoint with zero improvement rounds and omit the binding option.

## Method behavior

| Method | Fixed | Self |
| --- | --- | --- |
| DGM | The CLI edits each sampled parent. | Each sampled parent performs its own edit. Siblings draw from the same pre-submission archive. |
| Hyperagents | The CLI edits a member of the population. | Each selected task harness also performs the edit. This uses a shared harness for the two roles. Upstream also supports separate task and meta patches and resets. |
| SICA-CI | The original port supplies its confidence choice to the CLI and edits the incumbent. | The best measured mean chooses the editor. The confidence rule chooses the candidate base. Those versions can differ. |
| HarnessX | The CLI proposes edits. A rollback restores the historical best without an editor call. | Unsupported. The GAIA recipe keeps a separate meta-agent and can carry a memo across rounds. |
| Other methods | Existing behavior is preserved. | Unsupported combinations fail at preflight. |

[LightRSI training](lightrsi.md) supports separate allocation and sequential edit controls. The legacy LightRSI wrapper can pass the binding through to a supported base. Its own no-change decisions still apply. The binding controls the editor only. It does not select a rollout policy, add sequential updates, or choose which checkpoint to test.

## Execution and evidence

The external method requests archive round numbers and tree identities through a temporary local socket. The driver verifies and stages the selected code. A separate sandbox runs the harness entrypoint with a files task and the existing task-model route. The candidate is writable. The actor receives the training feedback for the edit base and available public task goals. The task contains no verifier specification or held-out examples.

Source exchange accepts regular files, with up to 4,096 files and 16 MiB of submitted content per candidate. The driver checks returned file names and contents for the model credential and rejects the entire patch on a match. The method applies the proposed file changes using the normal candidate checks. Before scheduling a changed submission, the driver matches each editor receipt to a distinct call and checks the reported parent and editor rounds. A failed launch, missing snapshot or failed edit cannot silently switch to a fixed CLI. Self editing requires a sandbox, a harness capable of working with files and a training run with at least one improvement round. Omit external editor options. A strict task HTTP budget profile cannot currently account for the editing phase and is refused in self mode.

- `run_meta.json` records `config.run.editor_binding`. Pre-existing runs without this option retain the fixed default for continuation.
- `curve.jsonl` records `identity.editor_binding` for a declared editor. The historical `self_referential` flag only compares names.
- For submitted self edits, `method_reported.editor_execution` records `editor_round`, `editor_sha`, `parent_round`, `patch_base_sha` and the invocation ID. Compare the hashes to the corresponding earlier rows' `identity.harness_sha` fields. The new row's own harness hash identifies the resulting candidate.
- `editor_calls/<invocation_id>/call-N.json` contains individual editor receipts. The run's `method_attempts.json` records submission-level spend. Count the latter once per invocation. Do not add the two ledgers together. Missing usage remains unknown.

## Source comparisons

The pinned DGM implementation applies the parent's patches and invokes its coding agent with `--self_improve` in [self_improve_step.py](https://github.com/jennyzzt/dgm/blob/bd7c0773c8f7d17549a3b67e7d783c47f7fba407/self_improve_step.py#L292-L361). HarnessGrad retains the archive rule and runs the recorded harness through its normal entrypoint. The upstream diagnostic and benchmark-specific grading steps remain outside this port.

The [reviewed sources](upstream-pins.md) also show how SICA's `runner.py` distinguishes `base_iter` from `best_iter`, how Hyperagents replays task and meta patches in `generate_loop.py`, and how the HarnessX GAIA recipe constructs and reuses `MetaAgent`.
