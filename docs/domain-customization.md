# Domain customization workflow

This guide documents the current commands and implementation contract. For the
role boundaries, planning rules and lifecycle design, see the
[domain customization design](domain-customization-design.md).

`harnessgrad customize workflow` runs a persistent, single-candidate customization
loop. It accepts an existing Harness or a user-supplied source directory, constructs
development questions, independently verifies them, measures the baseline, analyzes
training failures, edits candidates and applies independent validation acceptance.
The older `customize inspect/collect/propose/review/patch` commands are unchanged.

The workflow uses **authored QA**, with explicit mean task score and
mean turn score aggregation. Official benchmark protocols require a corresponding
adapter and independent checks. No dataset registry is searched, and there is no
default final-test dataset or location.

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

The workflow reuses the existing model transport, including its retry behavior,
and never silently switches models. For a network-isolated actor, a fixed-upstream
bridge supports the configured HTTP/HTTPS model service without granting general
network access. It accepts only model API paths, pins the configured model, replaces
the actor credential with a temporary route token, and does not follow upstream
redirects or introduce retries.

For providers supporting the `thinking` request field, explicitly set
`HG_METHOD_THINKING=disabled` and `HG_JUDGE_THINKING=disabled` to configure the
development roles. On the isolated native model route, `HG_AGENT_THINKING=disabled`
pins the same setting for the measured actor's chat-completions requests. `enabled`
is also accepted; leaving these unset preserves the provider's defaults. These
settings enter model identity and cannot change during a measured comparison.
Only select values supported by the configured provider. This setting does not
change retry logic.

For compatible providers, `HG_METHOD_RESPONSE_FORMAT=json_object` explicitly asks
for JSON-object responses from the development roles. `HG_JUDGE_RESPONSE_FORMAT`
independently controls rubric judges and accepts the same value. Leaving either
unset preserves its existing request shape. These options enter model identity;
unsupported values fail validation, and provider rejection does not trigger a
silent format fallback. Replies still undergo strict JSON and role validation.
The options do not change the measured actor's output format.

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
For development roles and rubric Judge calls, `request_timeout_s` bounds the whole
logical model call, including transport attempts, response reads and retry waits.
Retries use the remaining time; they do not reset this deadline. A later recovery
chosen by Main creates a separate recorded job with its own declared boundary.


Sources may contain explicit `text`, a UTF-8 `path`, or a public HTTPS `url`. The
Builder uses these snapshots and can receive additional research requested by Main.
Research and question generation do not grant the measured Harness retrieval rights.

When the task has a uniform turn layout, optional `protocol.turn_scoring` can make
its declared public scorer settings executable. For example:
`[{"kind":"exact","case_sensitive":true},{"kind":"numeric","absolute_tolerance":0.000001,"relative_tolerance":0}]`.
This fixes the number of turns and the listed settings. Exact and numeric rules
require all shown settings; rubric and command rules accept only `kind`. Reference
answers, rubric criteria and scorer code remain in private per-question records,
never in this public configuration. The task/evaluation owner supplies the settings
before initialization; they are frozen with the protocol and cannot be edited by
Main or Improve. Every imported source, generated batch, publication, measurement
and final-test input must match. Agreement between Builder and Verifier cannot
override a mismatch; the program reports field locations and counts without
rewriting records or exposing reference values. Omitting the field preserves the
existing per-question schema, including mixed turn layouts. This check does not
automatically translate natural-language requirements or replace semantic review.

`external_knowledge: false` requires actor network isolation. Knowledge or tool edits
are candidate source changes and participate in candidate identity and acceptance.

## Responsibilities and execution

1. Capture a clean baseline. If necessary, the compatibility role proposes entrypoint
   adaptation; the scheduler applies it on a copy and checks it without executing it.
   Existing files other than `harness.json` must retain identical bytes. Interface
   differences require an added wrapper rather than edits to prompts or behavior
   code before baseline measurement. The manifest may be added or corrected.
   This prevents direct source rewrites; static checks do not prove that a new
   wrapper is behaviorally equivalent to the original program.
2. Builder creates source-backed questions. Verifier first solves public questions
   without the builder's references, then audits the references, evidence and scoring.
   Independent solving receives batch-local opaque IDs and public turn text, with no
   per-question category/family/original ID: in classification tasks these metadata
   can disclose the answer. Original IDs are restored only after the solve reply.
3. The program groups related variants and near-duplicates, partitions train/validation,
   and checks custom scorers before publishing a data version.
4. Run the full initial training set and validation set through the existing
   `eval.run.runner.run_one` sandbox. Reference answers stay in the evaluation worker. Save each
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
   Runtime task IDs use a digest of the current and earlier public question text.
   Authored IDs, answer metadata and unrevealed later turns do not influence that ID.
7. The program compares complete paired validation records and either adopts the
   candidate or retains the incumbent. A new adopted version gets a full training
   run before further improvement. Rejected candidates do not invalidate unchanged
   incumbent records. Adding independent training questions reuses valid original
   observations and measures the added questions.

After comparison, `last_candidate_feedback` pairs the latest checked candidate's
actual file changes with its objective, hypothesis, parent/candidate identities and
aggregate comparison. Main, Analyst and Improve receive this evidence even when
the candidate was rejected. The change summary includes text diffs and file hashes;
binary changes have hashes without decoded content. Per-question validation records
are excluded, and data-building roles do not receive candidate-change feedback.
Edits still apply to the current adopted source. A previous diff is evidence to
inspect, not a patch to reapply automatically or permission to adopt a rejected version.

The Main Agent's plan includes objective, rationale and confidence. Error history,
decisions and observed execution costs are available for subsequent decisions.
`workflow_progress` distinguishes `completed_comparisons`,
`latest_completed_comparison` and `active_failure`: a rejected candidate still
counts as a completed comparison, and a repaired historical failure is not active.
Main and Analyst receive the same program-derived completion state.
Job-local retry guidance is attached only to the failed request; it does not replace
the active construction objective. New construction starts with its own purpose and
current batch count, independently of prior import/solve recovery instructions.
After a structured source proposal fails static checks, an Adapt/Improve retry receives
that exact proposal as `repair.previous_proposal`, alongside the error and correction
objective. Current `sources` remain authoritative; the rejected proposal was not adopted.
Only the immediately preceding proposal is included. Failed model responses and other
roles' outputs are excluded from this source-edit feedback path.
Failed measurements include their persisted completed/total progress when available;
an incomplete job can have reusable scored receipts without a complete aggregate score.
Each execution attempt keeps its raw turn results under
`measurements/<measurement>/<question>-<trial>/attempt-*/actor-turn-<turn>.json`.
Retries preserve failed actor and scorer attempts, including earlier dialogue turns;
the question directory's `actor-turn-<turn>.json` remains a latest-result view.
Scored receipts are reused without another actor call or attempt directory.
If a worker exits before returning a raw result, an attempt can lack that turn's file;
no response or score is fabricated for it.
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
instead of being moved silently. An unassigned pool is grouped and split when no
validation file is supplied; with supplied validation it augments training only.
Exact duplicates in supplied validation retain their original scoring weight and
share a statistical family. Other duplicates are excluded with a retained-record
link; conflicting scoring definitions are refused. Pool records overlapping fixed
validation are excluded rather than added to its denominator.

`questions` is the number of **additional generated questions** when imports exist.
Use zero when importing a complete train/validation pair or an unassigned pool.
When one partition is missing, a positive count generates that missing partition;
when both are present, a positive count supplements training. A user-provided training
set is never split to manufacture validation. Without imports, `questions` retains
its original meaning as the initial generated collection size.

Original bytes are captured under `imports/<source-id>/original`, with content
hashes and format/purpose receipts. Builder proposes one reusable mapping per source;
the independent data verifier audits its meaning and supplies expected converted
fields for up to eight examples spread across the source (bounded by `batch_size`).
The scheduler compares all example fields and validates conversion of every source
record before publishing any batch. Approved mappings live in `imports/mappings/`.
Subsequent batches use deterministic conversion, not further model transcription.
Every output retains a link to its original record and the mapping digest. No
literature source is invented to fill a missing citation.

A template has `id`, `family`, `category`, and `turns`. Nested objects and arrays
contain expressions: `{"field":["intent"]}` reads each row's intent value;
`{"literal":"intent"}` explicitly writes a constant. `{"record_id":true}` uses
the scheduler's portable record ID. `number` and `text` wrap an expression for an
explicit scalar conversion. Field paths support nested keys and array indices;
native multi-turn/scoring arrays can be copied whole. No arbitrary mapping code
runs, and unsupported structures fail explicitly without free-form fallback.
Import mapping diagnostics report all unwrapped constant locations together. The
template requires explicit `literal` expressions even for scoring kind, booleans
and numerical tolerances; concrete scoring output examples are not templates.
Review checks use the platform's original record IDs, supplied separately as
`required_record_ids`. A source question ID belongs in `expected.id`; substituting
it for a check's `record_id` is rejected with field-specific repair guidance.
Diagnostics expose schema field locations, not private values or arbitrary keys.
Builder receives original examples directly in `source_rows`, with scheduler IDs
separate in `source_record_ids`. Field paths start at each original row, exactly
the object shown to Builder; internal evaluator wrappers are not another path level.
A literal `content` key in the original data remains a normal nested field; the
program never silently strips a path prefix. Mapping retries and `revise_mapping`
return the same source's rejected plan to Builder as `repair.previous_mapping`.
Plans from other sources are not used as the current repair proposal.
An optional plan-level `supporting_sources` list cites supplied reference documents;
unknown IDs are rejected. The program adds original-file provenance and computes
the original-record hash. These `sources`/`evidence` fields stay in the full converted
artifact; `converted_examples` in the mapping review contains only the four template
fields. The original input remains available separately. Review checks allow equal
JSON numeric values such as `720` and `720.0`; they still distinguish strings and
booleans, require exact numeric equality, and never rewrite the stored original or
relax its scoring tolerance.
Mapping review assesses faithful conversion; the subsequent Solve/Verifier step
assesses reference correctness. A disputed original answer is not permission to
rewrite it during mapping. Main receives only the active review's verdict and
program-checked counts of matching, mismatching, missing or invalid example checks.
These counts never override a rejection. A reviewer retry receives its own previous
reply and those counts, allowing it to revisit a mistaken rejection without asking
Builder to change a correct mapping. Example contents and review prose stay with
the data roles.

Verifier first solves public questions without original answer records, then audits
the converted questions. **Semantic review objections do not remove user-provided
training, pool or validation records.** The preserved question/reference is distinct
from an independent solver's prediction; a disagreement does not itself establish
a bad reference or a changed conversion. Reviews identify their `subject` as
question, reference, conversion, scorer, independent_solution or unspecified.
Objections become `retained_original_train_with_flag`,
`retained_original_pool_with_flag` or `retained_original_validation_with_flag`
entries in `data_issues`. Deterministic duplicate/overlap rules still apply. The
scheduler checks conversion fidelity before review and again before publication.
Unusable scoring or missing fields block evaluation. Command
scorers still require independent executable test cases even for disputed records.
Detailed objections remain in evaluator job artifacts, outside Main/Improve context.

`validation-versions/<digest>.json` binds the published questions and scoring.
Summaries include the version, total count, original supplied count and flagged
count. Resume, measurement and acceptance reuse that version. Revision of original
questions/answers requires an explicitly revised input and a new run, with fresh
review and measurements; conversion itself never corrects references. Generated
validation may be filtered during construction, then freezes for comparison.
Main can request `review_imports` after an initial import failure, before measurement.
It cannot rewrite an already measured imported dataset through this operation.
Main receives separate import progress (original, reviewed, approved and withheld
record counts) before publication. Retrying a malformed batch preserves completed
batches. `review_imports` instead restarts conversion/review of **all** originals and
records the discarded pass's counts and digest; it is for a supported need to revisit
earlier records. `revise_mapping` repairs only the current source's unapproved
mapping, using detailed review feedback confined to data roles. Retrying a mapping
review does not change its proposed template. Existing runs using the older free-form
conversion policy cannot be upgraded in place; start a new run and preserve old evidence.
The preserved-import policy is `reviewed_mapping_preserved_imports_v2`; older
policies that filtered disputed training records require a fresh run even before
measurement rather than silently reinterpreting their reviewed batches.

JSON/JSONL imports reject duplicate fields and nonfinite numbers, including numeric
overflow. CSV imports require unique nonempty column names and a consistent number
of fields; quoted commas, quoted newlines and explicit empty cells remain supported.
All declared files are parsed before publishing any import snapshots or the baseline,
so malformed input can be corrected before retrying initialization in that directory.
Already initialized originals remain immutable.

Exact duplicate detection preserves operators, case and turn boundaries: `2+2`
and `2*2`, or case-sensitive literals, must not silently become one question.
Similarity grouping still keeps related variants in the same statistical family.
For imported questions, character similarity only proposes relatedness components.
This screening can miss paraphrases with substantially different wording; a completed
review certifies coverage of the proposed components, not exhaustive semantic deduplication.
Declare known shared-case relationships with `family`. Check proposal recall separately
from the reviewer's grouping accuracy.
Before publication, the independent data verifier groups their underlying cases from
public prompts and opaque question/family IDs; it receives no reference answers,
categories or declared partition labels. Common templates and follow-up wording do
not establish a shared case. Complete coverage is required, and exact duplicates or
declared families cannot be split by the reviewer. An uncertain review blocks
publication. Confirmed same-case questions still cannot cross fixed train/validation
uses. The grouping receipt binds the reviewed input version, and its detailed reasons
remain on the data side. This extra review does not run the candidate Harness.
Generated-question partitioning retains its existing conservative similarity grouping.

Raw imported originals and their declared input files are protected evaluator paths.
A Harness runtime declaration that would expose them is rejected. This API imports
development files only; final tests still use the separate frozen-version command.

### Batched construction and verification

`batch_size` is optional and explicit. Both import conversion and generated data
can be solved and reviewed in batches, with progress persisted between jobs. For
generated collections, `questions` counts attempted questions, not approvals:
rejected questions are recorded rather than silently replaced inside that attempt.
An explicit approved-data delivery target can justify a new Main-planned attempt.
Only independently approved generated questions enter the published dataset. No partial
initial collection is measured before publication. Solve/Verifier receive the source
documents cited by their current questions rather than every source in the run.
Their requests declare `expected_question_count`; a partial response reports expected
and returned counts and blocks the entire batch. The assigned questions already exist
before publication, so a missing answer/review is not proof of missing imported data.
Recovery should correct the reply without silently dropping records or restarting
unchanged sources solely because the published count is still zero.

Main receives program-derived counts of completed training/validation construction
attempts and diagnostics, with attempted and approved counts for each publication.
A completed attempt with withheld questions is not unfinished work to repeat until
enough questions pass. An expansion with no approved questions retains the existing
data, phase and valid measurements. If initial data still lack a partition, publication
fails explicitly. Failed publication of generated data can be rebuilt by an explicit
Main decision; unpublished batch counters are reset and the discarded draft digest
is recorded, while existing published data stay unchanged.
Main also receives published category counts per partition, without validation
question text. An explicit delivery target such as 120 approved questions with at
least 8 per category can justify further construction; this differs from completing
one scoped construction attempt. These are decision inputs, not a guarantee that
every model will choose the right recovery or ending.

Builder receives the previous generated batch's questions, independent solutions and
review reasons on its next construction request. This closes the data-repair loop:
it can address the verifier's actual objection instead of inferring it from counts.
Detailed feedback stays with the data roles. Main and Analyst receive only counts
of allowlisted issues (duplicate, reference error, ambiguity, unsupported content,
scorer error, protocol mismatch or unspecified); review text cannot enter that field.

Malformed model JSON still fails the operation. Failed-job receipts retain known
usage and safe structural diagnostics: response length, JSON envelope type, parse
position, an allowlisted JSON syntax-error category and a known finish reason.
They exclude raw replies and provider bodies. `json_error=extra_data` identifies
content after a parsed value; `object_prefix` only describes the first character
and does not establish truncation.
These diagnostics distinguish some failure modes but do not establish their cause:
for example, `finish_reason=stop` does not mean the returned JSON is complete.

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
Actor task IDs are stable digests derived only from public question text; authored
IDs, categories and references remain evaluator metadata. This prevents a descriptive
question ID from disclosing a classification label or expected answer.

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
- `validation-versions/`: private snapshots of validation questions and scoring;
  explicit actor runtime mounts that expose these archives are refused.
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
is exercised by the repository's workflow tests using synthetic fixtures. A real
test run requires its own explicit dataset and configuration.

Final actors retain the development run's private-artifact exclusions, including
its state, job records, observations, imports and validation archives. Declaring
these files or directories as Harness runtime mounts does not grant access. The
separate final dataset and final job records are also private; public Harness
execution workspaces remain available to their own actor.

The user-facing `status` command reads the separate test state and reports
`running`, `completed` or `incomplete` after testing starts. The earlier frozen
`delivery.json` remains a snapshot of the handoff and is not rewritten with test feedback.

## Verification and current boundaries

The repository contains focused checks for the implementation:

- [Workflow tests](../tests/quality/test_domain_customization.py) use real workers,
  Bubblewrap, a local scripted model endpoint and synthetic tasks. They exercise
  adoption/rejection, syntax repair, reconnect/resume, incomplete coverage,
  clustered statistics, evaluator isolation and separate final testing.
- [Import tests](../tests/quality/test_domain_imports.py) check file parsing, declared
  purposes, overlap handling and preservation of original inputs.
- [Mapping tests](../tests/quality/test_domain_mapping.py) check deterministic
  conversion, independent expected outputs, fixed-validation disputes, version
  checks, scoped recovery and persisted partial progress.
- [Isolation tests](../tests/quality/test_domain_isolation.py) check that runtime
  directory, file and alias mounts cannot expose private validation snapshots.
- [Shared model tests](../tests/quality/test_improvement_model.py) cover reply parsing
  and safe failure diagnostics.

These are control tests, not evidence that arbitrary generated data, a particular
model or every external Harness will work correctly. Run results must identify the
source version, inputs, effective configuration and completed measurements.

This implementation supports the `files` QA execution contract. Other interactive
environments and official benchmark aggregation need corresponding adapters and
independent protocol checks. A compliant user Harness can be used directly;
compatibility proposals do not automatically install arbitrary dependencies. The
source snapshot boundary refuses symbolic links, special files and hardlinked sources.

Initial imported text files are limited to 2 MiB each and to the documented formats.
Imports are an initialization entrypoint; appending external files to an already
measured run is not currently exposed. Mapping operators and type checks do not
prove that a proposed field's meaning is correct. Independent review can also
misjudge a reference or exclude an otherwise valid answer format.

Model judgment and near-duplicate grouping do not prove semantic nonoverlap or
protocol compliance. Acceptance alpha applies to one comparison, not the probability
of any mistaken adoption across an adaptive search. A finite total termination bound
is not promised without a total execution limit. Main's prose remains separate from
authoritative program receipts; partial scored receipts are not a complete aggregate.
Only the existing improvement components actually invoked are used; this workflow
does not implement complete GEPA/DGM search strategies. Broader design boundaries
are described in the [design limitations](domain-customization-design.md#limitations).
