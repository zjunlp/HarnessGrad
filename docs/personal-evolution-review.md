# Personal evolution review (offline C service)

The review path freezes the selected `AGENTS.md`, registers a complete virtual candidate, runs
the same reviewed Python command in two state-root workspaces, and persists both run records and
one comparison report. A passing comparison sets `apply_eligible`; it still does not authorize a
project write. C3 adds a separate, explicit authorization and version-operation boundary.

## Empty-state demo

Create a temporary project containing `AGENTS.md`, then run:

```console
harnessgrad personal evolution-demo \
  --state-root /absolute/path/outside/the/checkout/state \
  --project /absolute/path/to/the/temporary/project
```

The command uses only the built-in synthetic feedback and fixed Python text check. It prints one
JSON receipt and exits 0 after a valid review receipt, including when the review conclusion is a
failure. The output is marked `fixture: true` and `applied: false`. Repeating the command with the
same state root and project replays the original job and report.

The older calculator fixture remains available through `personal evolution-check`; it verifies
that the baseline fails and the fixed candidate passes without involving the personal service.

## Receipt linkage

- The offline checker supports a B reproduction plan with scenario `python-related-tests`,
  input `Review instruction text`, and expected text `Run related tests before delivery after
  changing Python code.`. For a matching plan, `evolution_job` gives the stable C task identity
  `(profile_id, project_id, job_id)`. The planner receives this reproduction object when
  `instruction.md` is the sole selected surface. A retry reuses its original frozen prompt.
- Other reproduction plans keep their ready proposal and diff. The result has
  `evolution_job: null` and `evolution_review.status: unmeasured` with reason
  `scenario_unavailable`. A matching plan with a criterion over the queue's 1,024 UTF-8 byte
  limit uses reason `invalid_conditions`. The original criteria stay in the saved plan.
- `GET /api/personal/projects/{project_id}/evolution/{job_id}` returns the current `JobView`.
- If the service stops during a review, open the saved feedback in Desktop and select
  **继续复测**. Replaying `POST /api/personal/projects/{project_id}/feedback/{feedback_id}/proposal`
  with `{}` wakes the linked review under its original job ID and reuses completed phases.
  Opening history reads the saved state. Resuming the offline check requires no model configuration.
- `GET .../{job_id}/events?after=N` returns at most 50 strictly newer state events.
- A terminal reviewed job includes `comparison_ref`; `GET
  .../{job_id}/comparisons/{comparison_ref}` returns the report.
- The report records the same `job`, frozen `snapshot_sha256`, `candidate_id`,
  `candidate_sha256`, and the baseline/candidate `run_ref` values. Each run includes its input
  digest, exact argument vector, exit code, bounded stdout/stderr, timeout reason, and source
  integrity result.

All reads are project scoped. An unknown job and a job owned by another project both return
`out_of_scope`. Reports remain readable after service restart because artifacts, questions, jobs,
events, and reports live in the C-owned `evolution.sqlite3` database.

## Review states

- `needs_input / missing_evidence`: answer once through `POST .../{job_id}/reply`; the original
  job continues and an identical reply is idempotent at the storage boundary.
- `not_comparable / execution_timeout`: one or both fixed runs timed out.
- `not_comparable / scenario_mismatch`: the candidate cannot use the selected registered check.
- `failed / stale_snapshot`: the selected project bytes changed after freezing.
- `retest_passed`: the baseline failed and the candidate passed the same command and checker.

## Authorized application and rollback (C3)

The authenticated loopback API admits a write in two separate calls. First, explicitly authorize
the exact reviewed job and action with `POST .../{job_id}/authorizations`:

```json
{"kind":"apply","authorization_ref":"approve-review-17","confirmed":true}
```

Then call `POST .../{job_id}/apply` with that reference and an idempotency key:

```json
{"authorization_ref":"approve-review-17","idempotency_key":"apply-review-17"}
```

Only a terminal `retest_passed` report with `apply_eligible: true` is accepted. The C3 provider
rechecks the frozen selected snapshot immediately before writing, replaces exactly one existing
UTF-8 file atomically, and records immutable before/after version packages, an operation and a
receipt in `versions.sqlite3`. Missing authorization, baseline drift and cross-project references
cannot write. A replay returns the original operation; a restart can finish a write whose file was
replaced before its receipt was committed.

`GET .../{job_id}/operations/{operation_id}` and `GET .../{job_id}/receipts/{receipt_ref}` expose
the scoped audit records. The same provider implements `VersionPort.request_rollback`; rollback
needs a distinct `rollback` authorization, an exact restore package, and the caller's expected
current versions. Post-apply outside edits cause `rollback_conflict` and are preserved.

This bounded C3 slice supports one changed project instruction file (`AGENTS.md`) on platforms
with descriptor-relative atomic replacement. Multi-file application is rejected because a series
of renames would not be one atomic transition. Native Codex load evidence and later-task behavior
evidence remain C4/C5 work.
