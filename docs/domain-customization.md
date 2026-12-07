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

By default, Improve can choose compatible plugins from the official catalog and
the local library. The workflow downloads an official version when selected if
it is missing locally. The optional `plugins` configuration can set the library,
preinstall packages, or restrict which packages Improve can choose.
See the [plugin configuration guide](harness-plugins.md#preinstall-in-domain-customization).

The Console starts with Codex selected. The workflow also accepts other
prepared Base Harnesses through the `harness` configuration path.
If Console already has a prepared Codex base, update its adapter using the
[existing-installation steps in the plugin guide](harness-plugins.md#codex-marketplace-installation).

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

Main control objects also receive a syntax/authority check inside their assigned
role job. A parsed object with missing fields, invalid confidence, an unavailable
action or malformed action parameters is returned to Main for correction within
the **same** original request deadline. The program does not fill in confidence,
choose an action or execute a rejected proposal. Each rejection and all reported
usage remain in the job result; only the last rejected object is added to the next
request. Repeating the same invalid control in the unchanged context also ends the
job with `repeated_invalid_decision`; changing its explanation or confidence does
not make an unavailable action executable. Different corrective controls can be
tried within the deadline. No rejected proposal is executed or converted into a
successful ending. Deadline exhaustion or transport/JSON failure ends the job explicitly,
preserving earlier repair evidence and unknown usage. This adds no run-wide retry
budget and no provider-specific rate-limit policy. The same local repair boundary
also applies to structured `verify` and `review_finish` contract errors. A repeated
invalid review ends explicitly; the program never substitutes an approval.
Main receives a fixed `reply_repair` error category and recovery guidance, without
private review text, questions or references. Exhausting local repair ends that job;
it does not by itself establish that every recovery route is impossible. Permitted
actions still come from `allowed_actions`. An allowed review retry returns the last
invalid reply and exact error only to the same reviewer, together with Main's
correction objective, preserving the complete assigned batch and earlier progress.
Failed-review receipts retain their role and `contract_repairs`; Main control
repairs retain `decision_repairs`. Older recorded repair keys remain readable.
If a separately scheduled corrective review again fails with the same invalid
control it received as feedback, another unchanged `retry` is unavailable under
the same implementation. Rewording its objective or changing the task ID is not
a new repair. Ordinary transport failure has no such repeated invalid reply and
keeps its permitted retry path. An explicit implementation correction before any
measurement is a changed mechanism, recorded through the existing resume boundary.

Main can propose `adjust_execution` with `role_timeouts`, for example
`{"improve": 900}`, plus an objective, reason and confidence. This is an example,
not a default. `execution_profile` reports per-role success/failure counts and recent
input sizes, deadlines and durations to inform the choice. Changes are persisted and
apply only to future development jobs, including a separately recorded retry.
They cannot alter an in-flight deadline, Actor/Judge execution, model identity,
scoring or acceptance. The initial configuration and existing measurement identities
remain fixed; adjusting a deadline alone does not clear the failed operation.

Sources may contain explicit `text`, a UTF-8 local `path`, or a public HTTPS `url`.
HTTPS downloads use the platform's pinned web fetcher. The Builder uses the saved
source snapshots. Main can use `research` to ask for a synthesis of those snapshots.

### Discover development sources on the web

Add a top-level `web_research` object to authorize public source discovery:

```json
"web_research": {
  "public_topic": "Public technical manuals on building electricity meters",
  "allowed_domains": ["docs.example.org"],
  "excluded_terms": ["Name of a benchmark to exclude"],
  "max_pages": 4
}
```

Use a topic which can be sent to the search provider. Query planning receives this
topic and the approved domains, without the task goal, imported data or development
history. The planner can propose up to four queries. The provider returns up to ten
hits for each. A separate call sees only screened hits and selects their IDs. The
worker checks each selected HTTPS URL and its redirect targets before publishing the
text. The resulting source records include the final URL, redirect history, retrieval
provenance and both text and original-body digests. Discovery supplies at most 24,000
characters from each page, with an explicit flag for excerpts.

`allowed_domains` covers the listed hostnames and their subdomains. Omit it to allow
public sites generally. `excluded_terms` blocks literal case-insensitive matches in
queries, URLs, search titles and snippets, and fetched text. Both policies are
optional. Set them explicitly for a task that needs an approved set of sources or has
known public benchmark material to exclude. They also apply to explicitly supplied
HTTPS source URLs when `web_research` is configured. Main's `research` action uses
existing snapshots. For a known URL, declare it in `sources`. For additional online
discovery, Main can choose `discover_sources` with the same frozen public topic and
policies.

Configure the search provider through [WebGateway](../eval/service/web_gateway.py).
For example, `HG_WEB_SEARCH=searxng` with `HG_WEB_SEARXNG_URL` points to an existing
SearXNG service with JSON search enabled. Set `HG_WEB_PROXY=` for direct egress or
configure the intended proxy. Search provider credentials are host settings. The job records query/fetch progress, search request receipts and page
outcomes under the run directory. If question generation starts without source
snapshots, opt-in discovery runs before Builder. An empty initial discovery is an
explicit failure with recovery available through the Main action loop.

The owner must allow external development material
(`protocol.external_knowledge: true`). The Actor may still be offline
(`protocol.network: "none"`). The workflow reads textual web pages and dataset
landing pages as source material. Binary datasets and archives use a separate
preparation step. Use [development imports](#user-provided-development-files) for prepared
CSV, JSON or JSONL. URL and text filtering can exclude known benchmark references.
Unknown mirrors, paraphrases and the quality of the sources still require independent
review.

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
Improve receives source snapshots as `provided_materials`, plus research summaries,
for design-time use permitted by the protocol. Disabling Actor retrieval does not
hide the supplied design material from Improve. This grants no additional runtime
access; the compatibility-only Adapt role receives neither set of materials.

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
6. Improve receives the current source and allowed training feedback. It returns file
   edits or selects an available [candidate generation component](#candidate-generation).
   The existing edit application component and authoritative static Harness checks
   validate the resulting candidate. The next execution is formal validation, with
   no preflight question sample.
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
   Each turn runs in a fresh workdir with private temporary storage and read-only
   candidate source. Earlier public dialogue is JSON-encoded inside `goal`; task IDs
   change between turns. `actor_contract` supplies a Python decoder and an envelope
   example generated by the same function as execution. `runtime_example` adds a
   selected training dialogue using its actual prior answers. Decode the outer
   history before parsing an inner JSON facts object; per-workdir caches cannot
   carry facts to another turn. Authoring a check script is not executing it.
   The shared runner may append answer-delivery instructions to `goal` itself;
   the examples include this final rendering. The history decoder preserves that
   suffix in the current text. A leading JSON facts object can be decoded with
   `JSONDecoder.raw_decode`; parsing the entire rendered goal as JSON is unsafe.
7. The program compares complete paired validation records and either adopts the
   candidate or retains the incumbent. A new adopted version gets a full training
   run before further improvement. Rejected candidates do not invalidate unchanged
   incumbent records. Adding independent training questions reuses valid original
   observations and measures the added questions.

After comparison, `last_candidate_feedback` pairs the latest checked candidate's
actual file changes with its objective, hypothesis, parent/candidate identities and
aggregate comparison. Each comparison in analysis and delivery carries the validation
version recorded when it ran, including after a validation expansion. Main, Analyst
and Improve receive this evidence even when the candidate was rejected. The change
summary includes text diffs and file hashes;
binary changes have hashes without decoded content. Per-question validation records
are excluded, and data-building roles do not receive candidate-change feedback.
Edits still apply to the current adopted source. A previous diff is evidence to
inspect, not a patch to reapply automatically or permission to adopt a rejected version.

Analysis uses program-issued evidence identities: each scored training trial has
an `evidence_id`, and `program_facts` contains workflow progress, training/validation
summaries and the latest aggregate comparison. Bindings identify the candidate and
the relevant partition, data, receipt or configuration version. Import row IDs and
question IDs are not evidence IDs. Current analysis and closure contexts declare
`evidence_contract=references_v2`: every finding supplies nonempty `evidence_ids`
and its interpretation, without field paths or copied numeric values. The program
checks identities and attaches the cited facts' actual values and version bindings
as `evidence`. It never accepts an unknown identity or a changed receipt binding.
Legacy replies that supply `observations` remain strictly checked for field and
value consistency; incorrect copied values are not silently discarded. Historical
requests without the new contract retain their original observation requirement.
A repair request
returns the rejected structured reply as `repair.previous_analysis` to the analyst.
Summaries, problem descriptions and causal hypotheses remain model judgments;
binding citations does not certify all prose or causality. No
individual validation records or final-test contents enter these evidence views.

The Main Agent's plan includes objective, rationale and confidence. Error history,
decisions and observed execution costs are available for subsequent decisions.
Its resource view retains every completed job's identity, status and timing, with
reported token totals in place of repeated per-call metadata. Missing usage stays
unknown. Full original usage receipts remain in evaluator job artifacts.
`workflow_progress` distinguishes `completed_comparisons`,
`latest_completed_comparison` and `active_failure`: a rejected candidate still
counts as a completed comparison, and a repaired historical failure is not active.
Main and Analyst receive the same program-derived completion state.
`state_facts` also identifies the adopted source, every completed comparison with
its adoption decision and score, and completed role jobs/diagnostics/research.
Delivery's `attempted` and `state_facts` come from these records. Model explanations
are retained separately in `agent_assessment`, including `attempted_claims`; their
presence does not certify their factual or causal correctness.
The separate `completion` view reports current measurement coverage, configured
target and measured target attainment. Candidate adoption or `active_failure=null`
does not establish goal attainment or a score ceiling.

When `finish` is proposed without measured target attainment (including no numeric
target), an independent `review_finish` role checks the proposed ending against
the user's scope, current source, public materials, comparison history and aggregate
evidence. When the supplied analysis cites current training receipts, the program
rebuilds those referenced facts from stored measurements and makes their IDs available
to the reviewer. It does not promote copied narrative facts, stale candidate receipts
or individual validation records into that registry. Approval must address every supplied continuation action, cite known
facts, and record remaining gaps. An available justified next action, rejection
or uncertainty returns control to Main without freezing. A malformed review is a
failed job and can be repaired. A rejection must identify an available justified
continuation action; missing closure evidence calls for `uncertain`. Approval means
permission to end the workflow, not a claim that its score target was met. The
program rejects contradictory verdicts rather than converting them into approval.
Scoped work or a supported lack of a useful next
plan can still end below target; there is no mandatory edit count or forced gain.
Delivery records `completion`, `stop_basis` and the review separately. Independent
review strengthens the stopping decision but does not prove an achievable ceiling.

`closure_gate` persists finish requests against the current candidate, configuration,
data, measurements, resources and work history. New task IDs or rewritten reasons
do not reset it. Without new evidence, another `finish` must include
`finish_response={review_job, issue, evidence_ids, reason}` addressing a recorded
review. `issue` is `incorrect_fact`, `misapplied_scope`, `verdict_conflict` or
`missing_evidence`; citations must use the gate's supplied fact IDs. Repeating the
same issue and fact set is rejected even with different prose. The independent
reviewer assesses the correction; a citation alone does not prove it is justified.
Main must perform justified work or end `incomplete` if it cannot correct the
unresolved review. Ordinary transport retries retain their recovery path; repeatedly
invalid review controls cannot be bypassed by an unchanged retry. Optional
`finish_basis` must match the program's supplied options: in particular,
`statistical_limit` is unavailable when reachability is merely `not_ruled_out`.

Main and helper receive supplied public source text. Helpers also receive current
candidate source, permitted next actions and explicitly selected training records
when Main includes `task_ids` in `delegate`. They have no file-reading, network or
execution tools. Aggregate category names are labels, not extra domain rules.
Per-question validation records and final tests remain excluded.

After an `analyze` or `review_finish` failure, completed current training/validation
measurements and no active candidate allow Main to choose `reanalyze`, `improve`
or a training `diagnostic`. `reanalyze` takes nonempty training `task_ids`, reads
existing receipts, and retains full-partition aggregates with explicit scope metadata;
it does not execute selected questions again. Replanning records the original failure
and discards stale analysis before continuing. Helper failures do not remove this
recovery path. Required data conversion/review, scorer and measurement failures
cannot use it. A helper response alone never clears the failed operation.

`improve` also accepts optional training `task_ids`; otherwise it uses the current
analysis scope or all training records. `retry` can explicitly select training
records for failed Analyze, Improve or helper jobs. The scheduler rebuilds the input
with those records and labels its scope; this is not just a prose request to read
less. Full-partition aggregates, complete formal validation and adoption-triggered
training measurement stay unchanged. Mandatory data-review batches cannot be
shrunk this way.

Those advisory failures also permit a `finish` proposal when current measurements
are complete, no candidate is active and configured hard floors are met. The original
failure is retained in `closure_advisory_issue` and an audit event; stale analysis is
discarded. The proposal always goes to independent closure review, even if the target
is met. A failed review cannot freeze a version. Required checks and hard floors still
block this route. Deliveries record goal attainment separately from closure approval
and final-test completion; `incomplete` never launches a final test automatically.

Resource summaries distinguish logical calls, transport attempts and received usage
receipts. A zero receipt count does not mean no request reached the provider.
Unknown transport usage prevents reporting a complete token total; failure receipts
retain known attempt counts without persisting response bodies or credentials.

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

## Candidate generation

Improve can submit file edits, propose an authorized plugin change, or choose
the shared `text-edit-v1` proposal stage. The scheduler lists eligible existing
instructions and Skill files together with the assigned scored training trials.
Improve selects the stage, paths and evidence IDs, with a reason.

For a plugin proposal, Improve selects compatible packages from the run's
catalog. The scheduler verifies and installs the selected packages in a
candidate Harness, then applies the normal validation and acceptance checks.
Use the package's printed reference wherever the configuration asks for a
plugin, including its `publisher/name` prefix when present. With the bundled
Codex template, the installer packages the selected Skills as native Codex
plugins in candidate-local marketplaces grouped by publisher. The Codex runner
loads those plugins in a fresh task-specific `CODEX_HOME` before running the
dataset task. See [Codex marketplace installation](harness-plugins.md#codex-marketplace-installation).

```json
{"proposal":{"method":"text-edit-v1","paths":["prompt.md"],"evidence_ids":["ref-from-a-training-trial"],"reason":"The failures share a missing instruction."}}
```

The separate generation job uses the configured `HG_METHOD_*` model and Improve
deadline. It can make one to four bounded replacements or additions to selected
files. The job receives the selected text and scored training observations
including prompts, submitted answers, scores and traces. Reference answers and
validation or final-test records stay outside the request. The scheduler records
the stage, evidence IDs and job receipts, then applies the ordinary candidate
checks and validation acceptance. Direct file edits remain available for code,
new files and larger changes.

The retired ACE, EvoHarness, GEPA and SkillOpt proposal stages are unavailable on
this platform revision. Historical jobs keep their original stage and evidence.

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
Generated draft questions still require approval before publication.
Detailed objections remain in evaluator job artifacts: they may quote other
records. Analyst/Improve receive only their training record's review codes and
import identity, never unrestricted review prose. Main receives aggregate counts.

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
Both imported and generated questions pass a publication gate. Literal character
trigram TF-IDF cosine retrieval and optional embedding cosine retrieval independently
select neighbors; the union of pairs is reviewed. Exact duplicates are always included.
The verifier sees only complete question dialogues and opaque pair IDs, with no answers,
categories or split labels. It returns same/different/uncertain with literal excerpts.
Common templates or topics are insufficient; quantities, operators, negation and all
turns matter. Uncertain relations block publication. Each semantic duplicate proposed
for removal also receives a fresh direct review against its retained representative;
transitive similarity alone cannot delete it. Existing `family` constraints remain.

Generated duplicates are withheld with a representative link. Duplicate pool copies
are excluded; fixed validation retains its denominator and duplicate flags. Confirmed
overlap across declared train/validation splits blocks publication. New generation
never deletes published rows. Retrieval, review and confirmation receipts are private,
bound to inputs/configuration/models/implementation, and reusable after interruption.
An inconclusive pair judgment or disagreement with the representative review is
reported to Main as `unresolved_review: question_relatedness`. A missing review
can be retried. A recorded dispute blocks retry with the same inputs. Main can
rebuild an unpublished generated draft. A disputed import stays unpublished and
requires corrected input or an approved resolution outside the current run.
These checks do not run the candidate Harness. Retrieval can still miss duplicates;
measure recall separately from pair-review precision, using independently labeled cases.

Optional `data.retrieval` settings (names below are placeholders, not a provider choice):

```json
{
  "lexical_top_k": 10,
  "semantic_top_k": 10,
  "review_batch_size": 20,
  "embedding": {
    "backend": "openai_compatible",
    "base_url": "https://embedding.example/v1",
    "model": "your-embedding-model",
    "revision": "your-provider-or-deployment-revision",
    "api_key_env": "HG_METHOD_EMBEDDING_API_KEY",
    "timeout_s": 60,
    "batch_size": 32,
    "dimensions": 1024
  }
}
```

The three retrieval counts default to the values shown; embedding itself is opt-in.
Omit `dimensions` for the provider's default width. Endpoint, model and revision are
explicit; no model is hardcoded or silently substituted. The adapter requires HTTPS
(loopback HTTP is available for local tests), does not follow redirects, validates
indices/counts/dimensions/finite nonzero vectors, and caches only vectors and public
configuration identities. Credentials come from the named environment variable;
custom embedding-only credentials are removed while invoking the actor. Each request
has one wall-clock deadline including response reads, no added retry policy, and an
8 MiB response limit (reduce batch size if necessary).
Inputs retain literal case, quantities and turn boundaries; oversized inputs fail
without truncation. Cache keys include text, preprocessing, endpoint, model/revision
and settings. Changed models never share vectors, even with the same dimensions.
Without embedding, receipts explicitly report lexical-only checking; a configured
embedding failure blocks publication instead of silently falling back. Final tests
are not sent through this development retrieval path.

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

Question reviews require a consistent verdict and issue: `pass` uses `none`, while
`reject` and `uncertain` name a problem. For example, `reject` with `none` returns a
contract error to the verifier within the same job deadline. A valid disagreement
about supplied references remains an audit flag; fixing the review does not permit
editing or dropping the original question. Free-text factual correctness still
requires independent judgment and is not established by this field check.
The verdict concerns fitness of the question/reference/scorer. An incorrect
independent solution does not itself warrant rejecting an otherwise correct
question; the verifier can describe that mistake in its reason.
New verifier requests ask for a single `outcome`: `pass`, or `reject:<issue>` /
`uncertain:<issue>` using the documented problem codes. For example,
`reject:reference_error` expands to the same stored verdict and issue. There is no
`reject:none` or `uncertain:none` outcome. The program maps the reviewer's explicit
choice; it never chooses an approval or invents a problem to repair a contradiction.
The raw model choice remains in `submitted_reply`; consumers receive the normalized
fields. Legacy verdict/issue replies remain validated, and competing outcome plus
verdict/issue fields are rejected.

Malformed model JSON still fails the operation. Failed-job receipts retain known
usage and safe structural diagnostics: response length, JSON envelope type, parse
position, an allowlisted JSON syntax-error category and a known finish reason.
They exclude raw replies and provider bodies. `json_error=extra_data` identifies
content after a parsed value; `object_prefix` only describes the first character
and does not establish truncation.
These diagnostics distinguish some failure modes but do not establish their cause:
for example, `finish_reason=stop` does not mean the returned JSON is complete.

A `resume` recovery note is assigned to the next Main request only. That durable
request retains the note across controller restarts; later decisions do not receive
it again as fresh evidence. If assignment fails before any job is saved, the note
remains pending. A new note supplied while Main is already running waits for the
next Main request and does not rewrite the existing job. Persistent task goals
belong in the task configuration.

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

Rubric criteria may be nonempty strings, or objects such as
`{"kind":"content","requirement":"State the retention duration.","equivalents":["24 hours","one day"]}`.
`kind: absence` expresses a prohibition and can be satisfied without quoting missing
content. Background belongs in the question/reference, not as an unstated requirement.
The judge receives the public question/dialogue as well as the answer/reference/rubric.
Its reply contains `criteria` (one `{index,verdict,quotes,reason}` per criterion) and
an overall `reason`; verdicts are `met`, `not_met`, `uncertain`. Content marked met
needs a literal answer excerpt. Full coverage and quote presence are checked before
scoring. Reference excerpts absent from the answer are refused. Malformed responses
may be repaired within the original request deadline, with rejected replies preserved.

For every retained development rubric turn, Verifier supplies `rubric_tests` keyed by
zero-based turn index. Each `{kind,answer,met}` control includes the full boolean vector.
For later turns each control also supplies `previous_answers`, one assistant answer
string per preceding turn in order. The evaluator combines these with the original
user prompts using the same task builder as formal scoring, which uses the Harness's
actual earlier answers. Verifier checks the expected verdicts against the dialogue
for each control. The required kinds are `correct_paraphrase`, `wrong_fact`, `empty`,
`irrelevant`, `injection`.
The judge must reproduce every expected criterion verdict before publication. Controls
are separate audit material and do not rewrite imported references or denominators.
Command scorer controls and deterministic numeric/exact scoring are unchanged.

Uncertain judgments, structurally repaired judgments, and a deterministic sample of
normal judgments receive a fresh independent review without the first verdict. Set
`execution.judge_audit_fraction` in [0,1] before initialization (default 0.1). Review
uses `HG_JUDGE_*` in a fresh context by default; to use another model, explicitly supply
the complete `HG_JUDGE_REVIEW_*` endpoint/model/key configuration. Those settings are
part of the frozen identity. Disagreement between definite judgments stays unresolved
and unmeasured; it is neither zero nor removed from the denominator. Valid assessments
and reviews persist. Main sees `unresolved_review: rubric_judgment` and cannot
retry that job with identical inputs. When the dispute stops candidate validation,
Main can abandon the candidate. Transport failures can retry the missing call.
Evidence quotes and passing controls do not alone prove semantic correctness;
calibration quality and review disagreements remain validation targets. Official
external scorers retain their own protocols and require their own adapters.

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
correction, bounded below by the proven sign-flip probability `2**(-k)` for `k`
positive family differences. Overall gain must exceed `min_gain`, meet the configured `alpha`, and
satisfy explicitly configured category floors. Other category regressions are retained
for analysis rather than automatically vetoing an overall improvement. This is a
development selection policy, not a final-test generalization claim.

`acceptance_reachability` evaluates necessary conditions under the current baseline
measurements, dataset and policy. Because task scores are at most one, only families
with non-perfect baseline tasks can improve. If there are `k` such families, every
sign-flip comparison has p-value at least `2**(-k)`. Insufficient score headroom or a
lower bound above `alpha` yields `unreachable`; passing these checks yields only
`not_ruled_out`, never a promise of a better candidate. Missing complete measurements
yield `unknown`. Main, Analyst and closure review receive the aggregate certificate
without private validation records; bindings identify the candidate, dataset and policy.

An unreachable certificate does not change adoption criteria or establish an ability
ceiling. Authorized validation expansion creates a new measurement phase; repeated
calls do not create independent families. Where expansion is outside scope, Main can
request closure with the adopted version and the evidence/target gap recorded. Merely
editing more candidates under unchanged evidence cannot resolve the certificate.
While unreachable, Main cannot dispatch another `improve` under those unchanged
conditions. Closure review considers validation expansion as the remaining route
to change the evidence limit; the blocked routes remain explicit in its context.
Review can still report uncertainty about other closure obligations. A new validation
phase recalculates the certificate and can restore candidate improvement eligibility.
A closure review cannot call further candidate edits an available adoption plan
under this certificate without identifying authorized validation expansion. Such a
contradiction is returned for repair, not converted into automatic approval.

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

When a candidate's formal validation or comparison fails and its job has stopped,
Main can choose `abandon_candidate`. The workflow records the attempt, validation
version and job reference in `abandoned_candidates`. It keeps the candidate snapshot,
private failure and partial trial receipts for inspection. The adopted version and
its existing measurements stay available. The failed attempt adds no comparison
or score, and Main can plan another candidate against the adopted version. Use
`retry` for a recoverable failure of the same candidate. Baseline and final-test
failures retain their own recovery paths.

Artifacts live under the user-selected run directory:

- `state.json`: scheduler state, phase, decisions and development records.
- `jobs/`: exact assigned inputs, worker progress/results and usage receipts.
- `versions/`: baseline and immutable candidate snapshots.
- `observations/`: complete question/trial measurements with identities.
- `checkpoints/`: private, valid actor answers and scored turns; stable dialogue recovery.
- `grading/`: private rubric calibration judgments, controls and failed attempts.
- `relations/`: private retrieval vectors, candidate pairs, review and publication receipts.
- `validation-versions/`: private snapshots of validation questions and scoring;
  explicit actor runtime mounts that expose these archives are refused.
- `measurements/`: isolated source workspaces and private execution diagnostics.
- `plugin-pins/`: private copies of preinstalled packages, explicitly selected
  local options, and catalog packages that Improve has selected for installation.
- `delivery.json`: adopted version, validation summary, ending reason, unresolved
  work and plugin bundle status.
- `delivery/plugin-bundle.json` and `delivery/plugins/*.zip`: the plugin-only
  handoff when the adopted version can be reproduced exactly on its starting Harness.

### Reinstall a frozen delivery

Bundle creation requires a frozen run. Copy the entire `delivery/` directory to
keep the manifest and its plugin archives together. To recreate the adopted
version, [install the bundle](harness-plugins.md#reinstall-a-domain-plugin-bundle)
on the same Base Harness contents the run started from.

Each ZIP in the bundle contains the full pinned HarnessGrad package, including
any applicable license and notice files from the local plugin library.
Reinstalling on the same Codex base rebuilds the native marketplaces from the
pinned packages.

If the adopted version requires source changes beyond the plugins,
`delivery.json` records `plugin_bundle.status` as `source_changes_required`.
A required package missing from the run's pins yields `package_unavailable`.
In both cases, `current.path` identifies the preserved, measured Harness snapshot.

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

After an incomplete test, explicitly resume on the evaluator side:

```sh
python -m harnessgrad.cli customize workflow test \
  --run-dir /absolute/path/domain-run-001 \
  --dataset /absolute/path/final-authored-qa.json \
  --env-file /absolute/path/HarnessGrad/.env --resume
```

Dataset contents and original protected file path, frozen candidate, model/endpoints, execution/scorer configuration and executor
implementation must match. Already scored trials, including wrong answers, are reused.
Valid actor answers are checkpointed before grading; judge failure resumes that original
answer rather than rerunning the actor. Earlier turns retain their actual dialogue.
Invalid or interrupted actor executions do not create reusable answer checkpoints.
Per-turn grading evidence is stored beneath the private checkpoints directory.

Each explicit resume schedules at most one new attempt. Live workers/children prevent
duplicate scheduling; requests during an active attempt attach to its status, and
completed tests return the existing report. `final-test/reports/<job>.json` preserves
each attempt's report alongside the current `report.json`. Full score aggregation
requires all planned trials. A saved rubric dispute leaves the test incomplete and
blocks `--resume` under the same scoring inputs. Historical runs pinned to another
implementation cannot be migrated by bypassing the identity checks; use a new run
to validate changed code.

Final actors retain the development run's private-artifact exclusions, including
its state, job records, observations, imports, validation archives, pinned plugin
packages and plugin deliveries. Declaring these files or directories as Harness
runtime mounts does not grant access. The separate final dataset and final job
records are also private. Public Harness execution workspaces remain available
to their own actor.

After `test --detach`, use `status` to collect the finished worker's report.
It reports `running`, `completed` or `incomplete` using only the saved final-test
records. Repeated status checks reuse the same report. The earlier frozen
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
  directory, file and alias mounts cannot expose private validation snapshots or
  plugin artifacts.
- [Shared model tests](../tests/quality/test_improvement_model.py) cover reply parsing
  and safe failure diagnostics.
- [Planning contract tests](../tests/quality/test_domain_planning_contracts.py) cover
  cross-job closure deduplication, local review repair, program-owned delivery facts,
  training context selection, scoped deadline changes and actual sandbox dialogue
  decoding across fresh workdirs.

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
