# Domain customization workflow

`harnessgrad customize workflow` runs a persistent, single-candidate customization
loop. It accepts an existing Harness or a user-supplied source directory, constructs
development questions, independently verifies them, measures the baseline, analyzes
training failures, edits candidates and applies independent validation acceptance.
The older `customize inspect/collect/propose/review/patch` commands are unchanged.

This first implementation uses **authored QA**, with explicit mean task score and
mean turn score aggregation. It does not claim to implement SuperOceanQA, EarthSE,
or any other named benchmark's official protocol. No dataset registry is searched.
There is no default final-test location and no ocean dataset is loaded implicitly.

## Start a run

Use Python 3.12+, Git and working Bubblewrap. Keep the platform interpreter and
runtime caches outside the checkout. A managed Python Harness needs its declared
runtime available through the existing offline runtime preparation mechanism.

```sh
python -m harnessgrad.cli customize workflow run \
  --config /absolute/path/task.json \
  --run-dir /absolute/path/outside-checkout/domain-run-001 \
  --env-file /absolute/path/HarnessGrad/.env
```

The explicit dotenv file supplies `HG_METHOD_*` for the Main, Builder, Verifier,
Analyst, Improve, Research and optional helper roles, `HG_AGENT_*` for the measured
Harness and `HG_JUDGE_*` for rubric scoring. Model names and endpoint identities are
recorded; credentials are not copied to requests, snapshots or reports. The roles
use independent, explicitly constructed contexts. They do not inherit a shared chat
history or a shell with access to the evaluator's files.

The initial 2026-11-20 live checks used `Ling-3.1-flash` from the user's existing
`.env`; the expanded checks also use explicitly configured `hy4-flash`. The existing model transport's
HTTP behavior is reused, including its existing retries; this workflow adds no
special 429 handling and never silently switches models. For a network-isolated actor,
a fixed-upstream bridge supports the configured HTTP/HTTPS model service without
granting general network access. It accepts only model API paths, pins the configured
model, replaces the actor credential with a temporary route token, and does not follow
upstream redirects or introduce retries.

For providers supporting the `thinking` request field, explicitly set
`HG_METHOD_THINKING=disabled` and `HG_JUDGE_THINKING=disabled` to configure the
development roles. On the isolated native model route, `HG_AGENT_THINKING=disabled`
pins the same setting for the measured actor's chat-completions requests. `enabled`
is also accepted; leaving these unset preserves the provider's defaults. These
settings enter model identity and cannot change during a measured comparison.
Only select values supported by the configured provider. The enlarged engineering
validation uses this explicit setting with hy4-flash; it does not change retry logic.

An example configuration:

```json
{
  "schema": "harnessgrad.domain.v1",
  "goal": "Customize the supplied Harness for the documented sensor task.",
  "harness": "/absolute/path/to/base-harness",
  "sources": [
    {"id": "sensor-guide", "path": "/absolute/path/to/public-development-guide.txt"}
  ],
  "protocol": {
    "description": "Answer the question exactly as requested using the allowed information.",
    "external_knowledge": false,
    "network": "none",
    "aggregation": "mean_task_score",
    "turn_aggregation": "mean"
  },
  "data": {"questions": 12, "validation_fraction": 0.5},
  "execution": {
    "request_timeout_s": 180,
    "actor_timeout_s": 300,
    "verify_timeout_s": 30,
    "trials": 1
  },
  "acceptance": {"alpha": 0.05, "min_gain": 0.0, "hard_floors": {}},
  "target": 1.0,
  "seed": "example"
}
```

These counts, timeouts and confidence settings are **example task settings**, not
universal defaults. Execution settings are required explicitly. There is no overall
fee, token, round or run-duration budget. Existing executor isolation limits remain
in effect. Individual transport and actor/verifier requests have their declared
execution boundaries; an error is returned to the Main Agent for a recovery decision.

Sources may contain explicit `text`, a UTF-8 `path`, or a public HTTPS `url`. The
Builder uses these snapshots and can receive additional research requested by Main.
Research and question generation do not grant the measured Harness retrieval rights.
`external_knowledge: false` requires actor network isolation. Knowledge or tool edits
are candidate source changes and participate in candidate identity and acceptance.

## Responsibilities and execution

1. Capture a clean baseline. If necessary, the compatibility role proposes entrypoint
   adaptation; the scheduler applies it on a copy and checks it without executing it.
2. Builder creates source-backed questions. Verifier first solves public questions
   without the builder's references, then audits the references, evidence and scoring.
3. The program groups related variants and near-duplicates, partitions train/validation,
   and checks custom scorers before publishing a data version.
4. Run the full initial training set and validation set through the existing
   `eval.run.runner.run_one` sandbox. Gold stays in the evaluation worker. Save each
   completed question/trial separately.
5. Analyst receives training records and aggregate validation feedback. Main chooses
   improvement, research, data expansion, a training-side diagnostic, a scoped helper,
   or an explained ending. It cannot alter scoring or directly adopt a version.
6. Improve receives the current source and allowed training feedback, and returns file
   edits. The existing edit application component and authoritative static Harness
   checks validate them. The next execution is formal validation, with no preflight
   question sample.
   Local replacements accept the role's `old`/`new` fields or the shared editor's
   `find`/`replace` fields. The workflow translates aliases without changing the
   recorded proposal; replacements still require a unique match. Incomplete aliases
   and edits mixing replacement with other edit modes are rejected.
   Role contexts describe the actual public runtime task (`task_id`, `goal`,
   `submission`, and the runner-rendered `cli_task`). Category/family, references
   and scoring stay with the evaluator; candidate behavior cannot assume those
   fields exist at runtime. Recorded turn answers are the actual scored submissions,
   while a trace may also contain intermediate model replies.
7. The program compares complete paired validation records and either adopts the
   candidate or retains the incumbent. A new adopted version gets a full training
   run before further improvement. Rejected candidates do not invalidate unchanged
   incumbent records. Adding independent training questions reuses valid original
   observations and measures the added questions.

The Main Agent's plan includes objective, rationale and confidence. Error history,
decisions and observed execution costs are available for subsequent decisions.
An unavailable Main Agent produces a durable `incomplete` state, not a fabricated
decision. Research and helper roles return advice; requests for more work remain
Main's responsibility and pass through the scheduler.

## Data and scorer adapter

### User-provided development files

The `data.imports` entry accepts JSON, JSONL or CSV. JSON can be an array or contain
one `questions`, `examples`, `data` or `items` array. Each row represents a question
or a multi-turn dialogue. Builder infers input field mappings; users do not need to
rewrite their files into the internal scoring schema.

```json
"data": {
  "questions": 0,
  "validation_fraction": 0.5,
  "batch_size": 4,
  "imports": [
    {"path": "./training.csv", "purpose": "train"},
    {"path": "./validation.jsonl", "purpose": "validation"}
  ]
}
```

Paths resolve relative to the task configuration. `purpose` is `train`, `validation`
or `pool` (the default for an unassigned collection). The scheduler preserves fixed
purposes; related questions crossing fixed train/validation boundaries are rejected
instead of being moved silently. An unassigned pool is grouped and split. Exact
duplicates are excluded with a retained-record link; conflicting scoring definitions
are refused. Connected near-duplicates share the same statistical family.

`questions` is the number of **additional generated questions** when imports exist.
Use zero when importing a complete train/validation pair or an unassigned pool.
When one partition is missing, a positive count generates that missing partition;
when both are present, a positive count supplements training. A user-provided training
set is never split to manufacture validation. Without imports, `questions` retains
its original meaning as the initial generated collection size.

Original bytes are captured under `imports/<source-id>/original`, with content
hashes and format/purpose receipts. Conversion produces one explicit mapping per
original record, including proposed changes and whether external source information
was supplied. No literature source is invented to fill a missing citation. Verifier
first solves public questions without the original answer records, then audits the
conversion, originals and proposed references. Uncertain/rejected questions remain
withheld and appear in `data_issues`; versions and review jobs preserve the evidence.
Main can request `review_imports` after an initial import failure, before measurement.
It cannot rewrite an already measured imported dataset through this operation.

Raw imported originals and their declared input files are protected evaluator paths.
A Harness runtime declaration that would expose them is rejected. This API imports
development files only; final tests still use the separate frozen-version command.

### Batched construction and verification

`batch_size` is optional and explicit. Both import conversion and generated data
can be solved and reviewed in batches, with progress persisted between jobs. For
generated collections, `questions` counts attempted questions, not approvals:
rejected questions are recorded rather than repeatedly regenerated until they pass.
Only independently approved questions enter the published dataset. No partial
initial collection is measured before publication. Solve/Verifier receive the source
documents cited by their current questions rather than every source in the run.

### Executable records

New questions under the same protocol are data additions. Their JSON records contain:

```json
{
  "id": "q1", "family": "independent-family-1", "category": "unit-conversion",
  "sources": ["sensor-guide"], "evidence": "Supporting source passage.",
  "turns": [{
    "prompt": "The public question.",
    "scoring": {"kind": "exact", "answers": ["the expected answer"], "case_sensitive": false}
  }]
}
```

Available scoring kinds are exact alternatives, numeric tolerance, an independently
judged rubric, and generated Python `score(answer) -> float` code. Builder may generate
a new scorer for a supported QA output protocol; Verifier audits it and supplies
independent test cases. Scorer code runs in a separate filesystem/network sandbox
without actor files, host data or model credentials. Infrastructure failure remains
unmeasured. A wrong answer can legitimately have score zero.

Multi-turn records are evaluated as dialogues: subsequent prompts include previous
public questions and actual answers. References never enter this history. Repetitions
are recorded separately, then averaged per question before statistical comparison.

Validation is development data. Construction history is not claimed to be isolated
from its creators. Existing validation questions are available to data roles for
duplicate/family checking, while Main/Improve/Analyst get aggregate/category validation
feedback. New validation coverage starts a new phase, with the then-current adopted
version measured on the expanded set as the new phase reference. Training additions
alone do not switch phase. Cross-phase raw scores are not a same-condition improvement.

Acceptance uses a one-sided paired sign-flip test clustered by independent question
family. The statistic preserves task weights. Up to 16 nonzero families use exact
enumeration; larger comparisons use 16,383 fixed-seed permutations with a plus-one
correction. Overall gain must exceed `min_gain`, meet the configured `alpha`, and
satisfy explicitly configured category floors. Other category regressions are retained
for analysis rather than automatically vetoing an overall improvement. This is a
development selection policy, not a final-test generalization claim.

## Inspect and recover

```sh
python -m harnessgrad.cli customize workflow status --run-dir /absolute/path/domain-run-001
python -m harnessgrad.cli customize workflow resume --run-dir /absolute/path/domain-run-001 --env-file /absolute/path/HarnessGrad/.env
```

`init` captures configuration without starting model work. `step` advances one durable
boundary. `run --detach` or `resume --detach` submits one job and returns; subsequent
steps/resume continue the workflow. Workers have their own process identity and lock,
so restarting the CLI reconnects to the same live job. Job inputs are content-bound.
The effective model/endpoint and nonsecret model settings must match on resume.
Workflow/executor/scorer source identity is also bound; once valid measurements exist,
changing that implementation requires a new run. An integration fix may be recorded
when resuming a run that has no valid observations yet. `resume --recovery-note` supplies
new external-state evidence to Main without modifying its scoring or adoption authority.

Completed trial receipts survive an interrupted batch; retry measures only missing
trials under the same candidate, data, scoring, model and execution identity. A
completed validation is persisted before the separate acceptance transition. Adoption
and its decision record share one atomic state update. There is never acceptance on
partial coverage. If a worker dies without a result, Main sees an explicit interrupted
operation; the workflow does not label it a poor candidate.

Artifacts live under the user-selected run directory:

- `state.json`: scheduler state, phase, decisions and development records.
- `jobs/`: exact assigned inputs, worker progress/results and usage receipts.
- `versions/`: baseline and immutable candidate snapshots.
- `observations/`: complete question/trial measurements with identities.
- `measurements/`: isolated source workspaces and private execution diagnostics.
- `delivery.json`: adopted version, validation summary, ending reason and unresolved work.

## Separate final test

A normal run ends at `frozen` with `final_test: not_run`. After implementation and
separate authorization to use an actual test dataset, the evaluator can run:

```sh
python -m harnessgrad.cli customize workflow test \
  --run-dir /absolute/path/domain-run-001 \
  --dataset /absolute/path/final-authored-qa.json \
  --env-file /absolute/path/HarnessGrad/.env
```

The file must explicitly contain `{"questions": [...]}` in the supported schema.
It is opened only by this command and only after freezing. Final jobs/results are
stored in `final-test/`; they never update Main's state or feedback history. This path
is covered by synthetic fixtures and an authorized live run using a preselected
eight-question public GSM8K subset, followed by a separate preselected 30-question
public BBH subset. The server's ocean test datasets remain deferred.

The user-facing `status` command reads the separate test state and reports
`running`, `completed` or `incomplete` after testing starts. The earlier frozen
`delivery.json` remains a snapshot of the handoff and is not rewritten with test feedback.

## Verification and current boundaries

`tests/quality/test_domain_customization.py` exercises real workers and Bubblewrap
with a local scripted model endpoint and synthetic tasks, including adoption/rejection,
repair after a syntax error, reconnect/resume, incomplete coverage, clustered statistics,
gold boundaries, authored scorer isolation and the separate final-test path.

The 2026-11-20 live arithmetic scenario used Loop 0.3.0 and Ling-3.1-flash. It built
and independently verified 12 development questions, split six/six by family,
measured the baseline, applied a real Improve proposal, formally measured the
candidate and retained the baseline because both validation scores were six/six.
The separately frozen version then scored eight/eight on the preselected public
test subset. Development state and delivery hashes were unchanged by final testing.
The run exercised candidate rejection; adoption is covered by the controlled tests.
The workflow regression suite passed 27 tests after fixing replacement-field
translation and final-test status reporting. Full evidence is in the workspace
report `reports/domain-e2e-gsm8k-hy-20261120/README.md`.

The 2026-11-21 expansion adds user-file import and broader execution coverage;
run records and frozen implementation snapshots are separate under
`reports/domain-validation-expanded-20261121/`. The BBH run imported 80 records and
independently approved 39 training/37 validation questions. Baseline validation was
35/37; two candidates scored 34/37 and 33/37, were rejected, and the frozen baseline
scored 28/30 on the separate test. Development and delivery hashes remained unchanged.

Mixed-question live runs covered exact, numeric, rubric and command scoring plus
two-turn questions. Loop finished five training/four validation records with full
scores; MiniAgent finished five/five with scores of 3/5 and 5/5. A minimal independent
QA script without the HarnessGrad entrypoint was adapted and executed using Ling-3.1-flash
for development roles and hy4-flash for answering and rubric judging. All 12 imported
records were approved. Baseline training scored 4/6 and validation 5/6; candidate
validation scored 6/6 (rejected with p=0.5, insufficient evidence) and 4/6 (rejected).
The workflow froze the baseline. Candidates ran formal validation after static checks,
without training-question preflights. Generated auxiliary adapter tests were not executed.

These runs exposed Main assigning fixed-question edits and repeating an already
completed comparison after confusing repaired historical failures with active ones.
Main's instructions now explicitly constrain edits to candidate Harness files and
prohibit candidate preflights. The program supplies `workflow_progress`, including
`completed_comparisons`, `latest_completed_comparison` and `active_failure`, so a
rejected candidate still counts as a completed comparison. Analyst receives the same
completion semantics. Separate live role replays used the original failed contexts
and the same planning models: one produced a candidate-internal editing plan and the
other returned `finish` after the requested comparison. Neither replay executed
Actor tasks or changed frozen run state. Evidence is in `main-edit-scope-replay.json`
and `main-completion-replay.json` in the expansion report.

The latest v7 workflow/import/shared-model regression passed 56 tests with no failures
or skips (246.78 seconds); the log and JUnit XML are retained. The preceding v4
architecture/dependency/CLI check passed 61 tests and 486 subtests; those architecture
boundaries did not change in the subsequent role-context fixes. Historical overlapping
checks are listed separately in `regressions.json` and are not cumulative test counts.

This implementation supports the `files` QA execution contract, not arbitrary interactive
environments or arbitrary official benchmark aggregation. Those require a corresponding
adapter and independent protocol tests. A compliant user Harness can be used directly;
compatibility proposals do not automatically install arbitrary dependencies. Symbolic
links, special files and hardlinked sources are refused by the source snapshot boundary.
Model judgment and near-duplicate grouping are not proofs of semantic nonoverlap or
protocol compliance. No finite total termination bound is promised without a total
execution limit. Only the portions of existing improvement components actually used
are reported; this is not a complete GEPA/DGM search implementation.
The live test adds a numeric-only output contract to eight public GSM8K questions;
its score is not an official full-benchmark result or evidence of domain improvement.
The original 2026-11-20 live scenario used generated development data. Native import supports the file
shapes described above, not arbitrary binary files or arbitrary benchmark environments.
No claim of reliable improvement follows from the expanded engineering runs. The BBH partition
has five families on each side, not 20 independent groups. The analysis also exposed
an unsupported trace interpretation and a candidate gate on unavailable category
metadata; subsequent role contexts now state the actual public execution contract.
Raw model reports and the independent audits are both retained.
Initial imported text files are limited to 2 MiB each. Imports are an initialization
entrypoint; adding external files to an already measured run is not currently exposed.
The mixed dialogue training fixture does not explicitly exclude unit suffixes;
its strict numeric scorer rejects otherwise correct quantities with units. Different
Harness runs independently approve different subsets, so these scores do not rank
the Harnesses. Targeted role replays demonstrate the stated decisions for those
contexts, not a new full live workflow on the latest source or a guarantee of correct
future planning. Replay prose still contains factual mistakes; program receipts remain
authoritative. All unsuccessful earlier runs and the extra comparison are retained.
