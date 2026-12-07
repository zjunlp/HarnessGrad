# Domain customization workflow

This guide documents the current commands and implementation contract. For the
role boundaries, planning rules and lifecycle design, see the
[domain customization design](domain-customization-design.md).

`harnessgrad customize workflow` runs a persistent, single-candidate customization
loop on a prepared Base Harness. It prepares and independently verifies
development tasks, measures the baseline, analyzes training failures, and validates
candidates assembled from plugin changes. It freezes the adopted version and
records the validation measurements and plugin bundle status for delivery.

Describe the goal, rules, and a representative example in the task brief. The
example is a concrete instance of the work you want the Harness to handle. The
workflow uses it to prepare runnable file tasks with named outputs. A question
requires `answer.txt` for each turn. Other tasks can require outputs such as a CSV
or a plot. Each task uses the same HarnessGrad executor for the baseline and the
candidate, with its own inputs, environment, and verifier. Official test sets
stay outside customization. [Executable development tasks](#executable-development-tasks)

By default, Improve can choose compatible plugins from the official catalog and
the local library. The workflow downloads an official version when selected if
it is missing locally. The optional `plugins` configuration can set the library,
preinstall packages, or restrict which packages Improve can choose.
See the [plugin configuration guide](harness-plugins.md#preinstall-in-domain-customization).

The Console starts with Codex selected. The workflow also accepts other
prepared Base Harnesses through the `harness` configuration path.
If Console already has a prepared Codex base, update its adapter using the
[existing-installation steps in the plugin guide](harness-plugins.md#codex-marketplace-installation).

## Prepare the customization tool environment

The customization tool environment has a dedicated uv project and dependency
lock. The default Python series is CPython 3.13. From the checkout, use
uv-managed Python to create or sync the environment in the HarnessGrad data
directory.

```sh
UV_PROJECT_ENVIRONMENT="${XDG_DATA_HOME:-$HOME/.local/share}/harnessgrad/customization-tools/.venv" \
  uv sync --locked --no-active --managed-python --project harnessgrad/customization/tool_environment
```

Use `uv python upgrade 3.13` to install the latest 3.13 patch supported by
your uv version.

The environment provides a Python entry point at `bin/python`
within that directory. The project locks pypdf, pandas, Pillow and Matplotlib
for PDF text, tabular data, images and plots. The domain workflow CLI uses the
platform interpreter.

When a question builder, verifier, failure analyst or improver first runs a shell
command or installs a package, the workflow prepares a Python environment in
the run's `tool-environment/` directory. Those four roles share its packages for the
life of the run. Each agent job has its own file workspace. Python and shell
commands run in Bubblewrap with the environment mounted read-only and without
network access. When the verifier requests an independent trial, the trial
uses a separate model call without tools. Rubric judges and candidate Harnesses
run through their own evaluation paths.

These roles can ask the worker to install Python wheels from PyPI into the shared
run environment. The worker mounts authorized [source files](#research-development-sources-on-the-web)
read-only for local analysis.

Tool calls share the role's existing request deadline. A completed download
is published from a temporary file on disk. Shell execution has a 2 GiB
per-process address-space limit, a 256-descriptor limit, and a Linux user process
and thread limit of 1024. Downloads and shell output files use available filesystem
space. Deployments can place the run workspace and configured download directory
under filesystem quotas. The worker returns up to 32 KiB per log stream. The
installer reads the complete version inventory from a private temporary file.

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

The explicit dotenv file supplies `HG_CUSTOMIZATION_MODEL`,
`HG_CUSTOMIZATION_BASE_URL` and `HG_CUSTOMIZATION_API_KEY` for the Main, Builder,
Verifier, Analyst, Improve and optional helper roles. All three are required. The
measured Harness uses `HG_AGENT_*`. Rubric scoring uses the run's question-building
model by default and sends an independent scoring request. To use a separate
scorer, set `HG_CUSTOMIZATION_JUDGE_BASE_URL`, `HG_CUSTOMIZATION_JUDGE_MODEL`
and `HG_CUSTOMIZATION_JUDGE_API_KEY` together. Experiment methods and experiment judges
use their own profiles, `HG_METHOD_*` and `HG_JUDGE_*`, respectively. The run
records model names and endpoint identities. Credentials stay in the model client
configuration. Roles use independent contexts with separately scoped access.

In Console, open **Settings → Models → Customization workflow model** to set the endpoint,
model name and API key used by the development roles and native web search. The
saved profile supplies all three values together. Console reads the checkout's
root `.env` by default. Set `HG_CONSOLE_DOMAIN_ENV_FILE` to an absolute path to
select a different file. Values in the selected file take precedence over the
server environment. The saved profile takes precedence for its three model
settings and applies to new workflow commands without restarting Console. Configure
rubric scoring and optional review profiles in the workflow dotenv or the Console
server's environment. For a Codex run, set `HG_AGENT_BACKEND=openai` and supply
`HG_AGENT_MODEL`, `HG_AGENT_BASE_URL`, and `HG_AGENT_API_KEY`. Console checks
these settings when starting the workflow and checks judge settings when the
configuration declares a rubric in `protocol.turn_scoring`. If task preparation
selects a rubric, the workflow checks the scorer against independently reviewed
examples before publishing the tasks. If configuration or the first calibration
fails, the run waits for the scorer and keeps its reviewed questions. Correct
the profile and select **Retry scoring** in Console, or resume from the CLI.
Successful calibration pins the scoring and review profiles for the run. You can
rotate credentials for the same profiles.

Use **Test model** in Console model settings to make one short request with the
selected model. The development profile tests Chat Completions, and the Codex
answering profile tests Responses. The run preflight checks configuration without
making model requests. The native Web Search indicator reports whether the
effective endpoint and model match a supported official integration.

The workflow reuses the existing model transport, including its retry behavior,
and never silently switches models. For a network-isolated actor, a fixed-upstream
bridge supports the configured HTTP/HTTPS model service without granting general
network access. It accepts only model API paths, pins the configured model, replaces
the actor credential with a temporary route token, and does not follow upstream
redirects or introduce retries.

For compatible providers, `HG_CUSTOMIZATION_THINKING` accepts `enabled` or
`disabled`, and `HG_CUSTOMIZATION_RESPONSE_FORMAT=json_object` requests a JSON
object. The default rubric scorer inherits the workflow profile, including these
options. A separate scorer has its own `HG_CUSTOMIZATION_JUDGE_THINKING` and
`HG_CUSTOMIZATION_JUDGE_RESPONSE_FORMAT`. Set these only with the complete
separate scorer profile. When an option in the chosen profile is unset, the
provider's default request behavior applies. Replies still undergo strict JSON
and role validation, and provider rejection is reported for the configured format.
On the isolated native actor route, `HG_AGENT_THINKING` applies independently
to the measured actor's Chat Completions requests.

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

For a task without `data.imports`, use `"data": {}` to let Builder plan the initial
question count and validation share. [Initial coverage planning](#initial-coverage-planning)
also supports supplying either value as a constraint.

These counts, timeouts and confidence settings are **example task settings**, not
universal defaults. Execution settings are required explicitly. There is no overall
fee, token, round or run-duration budget. Existing executor isolation limits remain
in effect. Individual transport and actor/verifier requests have their declared
execution boundaries; an error is returned to the Main Agent for a recovery decision.
For development roles and rubric Judge calls, `request_timeout_s` bounds the whole
logical model call, including transport attempts, response reads and retry waits.
Retries honor a valid provider `Retry-After` or `Retry-After-Ms` when the delay fits
within the remaining time. A delay that exhausts the deadline fails immediately.
A later recovery chosen by Main creates a separate recorded job with its own
declared boundary.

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

Sources accept inline text, a local file path, or a public HTTPS URL. The worker
attempts each declared reference by ID before initial coverage planning and
construction. Every successful load is saved in a run-local snapshot. Planning,
Builder, and Main receive `unavailable_sources` with the IDs and reasons for
references that could not be loaded. Builder can continue with the available
references when they support the task's inputs and scoring. Development dataset
imports go through their own conversion and review.

The Console sends the task brief once as `goal`. For generated tasks, the workflow
makes that text citeable as `task-brief` alongside the separately added reference
materials. If a separate protocol description is supplied, it provides additional
delivery and scoring instructions. A CLI configuration can opt into the same
brief reference with `task_brief_source: true`.

### Research development sources on the web

Builder searches for evidence to support development tasks. Improve searches for
technical references to help design candidate changes.

CLI task files can set `web_research.public_topic` as a public research hint and
`web_research.allowed_domains` to restrict which hosts and subdomains the
workflow may open.

```json
"web_research": {
  "public_topic": "Public technical manuals on building electricity meters",
  "allowed_domains": ["docs.example.org"]
}
```

HarnessGrad enables native Web Search directly in both roles' model requests on
supported official routes. The provider receives the role's context and can derive
public queries from it. HarnessGrad saves returned search metadata such as snippets,
titles, site names and publication dates in the role's job records. Both roles can
use `read_search_results` to read a range of the record by `search_id`.

The Builder can use separate local tools within its role deadline.

- `open_url` opens a selected HTTPS URL and saves the original, a source ID, and
  its acquisition details. For readable pages it returns a section outline and
  links the Builder can follow. The worker applies the source policy to each
  redirect. Set `HG_WEB_PROXY=` for direct HTTP egress or configure the intended proxy.
- `read_source` takes a source ID, section locator and caller-selected length in
  characters, with an optional offset. The Builder can read further ranges
  without fetching the URL again.
- `download_file` streams a selected public URL into the run's source store. The
  Builder can use the shared uv tools to inspect a PDF, table or other data file.
  Each source has one saved original and tools can reuse it within the run.
  The stored filename comes from the server's `Content-Disposition` header,
  the final URL, or the optional `filename` argument, in that order. If none
  gives a safe basename, the worker uses `download` with an extension based on
  the content type when available. The tool returns the actual read-only path
  `/sources/<source-id>/<filename>` and records the name in `record.json`.

By default the host stores the file under
`<run-dir>/research-sources/<source-id>/<filename>`. Set
`HG_CUSTOMIZATION_DOWNLOAD_DIR` to an absolute path in the CLI environment,
its `--env-file`, or the Console server's environment or selected `.env` file. New runs use
`<download-dir>/<run-id>/<source-id>/<filename>` and link their
`research-sources/` path to that run's archive. Resuming uses the same archive.

Search uses the development model's endpoint, name and credentials. Availability
and charges depend on the account and model. Outside the supported routes both roles
use their standard model requests. Builder can still open and download public
HTTPS URLs. The workflow reports errors from supported routes for recovery.
The supported official services are OpenAI for GPT models, DeepSeek, Alibaba
Model Studio for Qwen models, Moonshot for Kimi models, Zhipu for GLM models,
and Tencent TokenHub for Tencent's own Hy models. Search requires an eligible
model and enabled service on the relevant official endpoint; an OpenAI-compatible
relay or a model hosted by a different provider is not selected as that provider.

| Provider and model family | `HG_CUSTOMIZATION_BASE_URL` | Native search protocol |
| --- | --- | --- |
| [OpenAI, GPT](https://developers.openai.com/api/docs/guides/tools-web-search) | `https://api.openai.com/v1` | Responses |
| [DeepSeek](https://api-docs.deepseek.com/guides/web_tools/) | `https://api.deepseek.com` or `https://api.deepseek.com/v1` | Chat Completions |
| [Alibaba Model Studio, Qwen](https://help.aliyun.com/zh/model-studio/web-search) | `https://dashscope.aliyuncs.com/compatible-mode/v1` or the supported regional/workspace endpoints | Responses |
| [Moonshot, Kimi](https://platform.kimi.ai/docs/api/responses) | `https://api.moonshot.cn/v1` or `https://api.moonshot.ai/v1` | Responses |
| [Zhipu, GLM](https://docs.bigmodel.cn/cn/guide/tools/web-search) | `https://open.bigmodel.cn/api/paas/v4` or `https://api.z.ai/api/paas/v4` | Chat Completions |
| [Tencent TokenHub, Hy](https://cloud.tencent.com/document/product/1823/132358) | `https://tokenhub.tencentmaas.com/v1` | Chat Completions |

The provider runs its own native web-search tool. Model and regional availability
are subject to that service's configuration. The Qwen route also accepts the
`dashscope-intl` shared endpoint, plus Model Studio workspace endpoints in Beijing,
Singapore, Virginia, Frankfurt, Tokyo and Hong Kong with the same
`/compatible-mode/v1` path.

The Builder checks whether the available sources support this batch's coverage,
references and scoring. It can search again, follow links to primary sources or
read further sections when evidence is missing. Once the evidence supports the
questions, it returns the draft. If Builder reports a remaining gap with
`needs_sources`, Main can retry construction or record the run as incomplete.
On retry, the scheduler attempts only failed or unprocessed declared references
before returning to the current batch. Builder can look for other public sources
under the task's source policy. The separate evaluation WebGateway configuration
governs evaluation services that use it.

A retry of the same construction batch receives `previous_research` with summaries
of earlier searches, their search IDs, and the source IDs of originals already
saved for that batch. Builder can page through those results with
`read_search_results`, read saved sections and access the archived originals
for analysis. A retry can use records written before an earlier job was
interrupted, including when the scheduler first reloads failed declared references.

Exploratory research is scoped to Builder's current batch and its retries. A
valid draft registers the acquired sources it cites for verification and later
workflow use. Main, other roles and new batches receive only the sources they
are normally allowed to see, without the uncited research or search history.

For a question citing a saved online artifact, the Builder cites its ID in
`sources` and records the location in `source_locations`. This field maps each
artifact ID to a list of entries with a `locator`. For a readable artifact,
each entry specifies a `length` and optional `offset` in characters. A file
locator can identify the page, variables or subset used. The worker
keeps the original in the run's source store. Independent review can inspect
the authorized originals. An independent trial receives the applicable
public source excerpts. Include the public facts needed to answer a question in
its prompt. When a task requires an input file, list the saved data source in
`case.inputs` and describe the task and required outputs in `case.goal`.
The Actor's access to external knowledge
and the network is governed separately by `protocol.external_knowledge`
and `protocol.network`.

When the task has a uniform turn layout, optional `protocol.turn_scoring` can make
its declared public scorer settings executable. For example:
`[{"kind":"exact","case_sensitive":true},{"kind":"numeric","absolute_tolerance":0.000001,"relative_tolerance":0}]`.
This fixes the number of turns and the listed settings. Exact and numeric rules
require all shown settings; rubric and command rules accept only `kind`. Reference
answers, rubric criteria and scorer code remain in private per-question records,
never in this public configuration. The task/evaluation owner supplies the settings
before initialization; they are frozen with the protocol and cannot be edited by
Main or Improve. Every imported source, generated batch, publication and development
measurement must match. Agreement between Builder and Verifier cannot
override a mismatch; the program reports field locations and counts without
rewriting records or exposing reference values. Omitting the field preserves the
existing per-question schema, including mixed turn layouts. This check does not
automatically translate natural-language requirements or replace semantic review.

`external_knowledge: false` requires actor network isolation. Plugin changes
participate in candidate identity and acceptance.
Improve receives source snapshots as `provided_materials` for design-time use
permitted by the protocol. Actor retrieval follows its own protocol permissions.

## Responsibilities and execution

1. Capture a clean baseline from a prepared Base Harness. Initialization rejects
   an incompatible entrypoint or manifest. Prepare these before starting the run.
   The scheduler applies any configured plugin preinstalls on the baseline copy.
2. Builder [plans the initial coverage](#initial-coverage-planning) when needed.
   It drafts source-backed tasks or reports missing evidence after
   [researching development sources](#research-development-sources-on-the-web).
   Verifier audits the tasks, references, evidence, and scoring. For tasks with
   authored file verifiers, it independently supplies the reference and controls.
   It may also request an independent trial for selected questions before
   completing its audit.
   Each trial is a fresh call to the verifier. It receives opaque IDs, public turn
   text and applicable public source excerpts without answer records, scoring
   rules or tools. The scheduler maps the replies back to the original IDs and
   supplies them to the verifier when it resumes the audit.
3. The program groups related variants and near-duplicates, checks any planned or
   declared split or partitions unassigned data, and checks custom scorers before
   publishing a data version.
4. Run the full initial training set and validation set through the existing
   `eval.run.runner.run_one` sandbox. A measurement job verifies its staged source
   before starting and uses that read-only source for its trials. The worker uses
   the same execution and checkpoint flow for every file step. It passes the public
   task, setup, environment, and verifier to the runner. Private references stay
   on the evaluation side. Each completed task trial is saved separately.
5. Analyst receives training records and aggregate validation feedback. Main chooses
   improvement, data expansion, a training-side diagnostic, a scoped helper,
   or an explained ending. It cannot alter scoring or directly adopt a version.
6. Improve receives the current Harness file paths and allowed training feedback.
   It reads individual files for context with `read_candidate_file` and can
   search for public technical references. It uses
   [plugin changes](#candidate-generation) to install, remove, create or derive
   packages. The scheduler applies the changes to a copy and runs the static
   checks. The next execution is formal validation, with no preflight question sample.
   Role contexts describe the actual public runtime task (`task_id`, `goal`,
   `submission`, and the runner-rendered `cli_task`). Category/family, references
   and scoring stay with the evaluator; candidate behavior cannot assume those
   fields exist at runtime. Recorded turn answers are the actual scored submissions,
   while a trace may also contain intermediate model replies. Feedback for tasks
   with authored file verifiers carries the recorded outcome and verifier evidence
   for training trials. All file steps run in a fresh workdir with private temporary
   storage and read-only candidate source. For questions, runtime task IDs use a
   digest of the current and earlier public question text. Authored IDs, answer
   metadata and unrevealed later turns do not influence that ID. Earlier public
   dialogue is JSON-encoded inside `goal`. Task IDs change between turns.
   `actor_contract` supplies a Python decoder and an envelope example generated
   by the same function as execution. `runtime_example` shows either a training
   dialogue with its actual prior answers or a file task's public specification
   and observed outcome. For a dialogue, decode the outer history before parsing
   an inner JSON facts object. Per-workdir caches cannot
   carry facts to another turn. Authoring a check script is not executing it.
   The shared runner may append answer-delivery instructions to `goal` itself;
   the examples include this final rendering. The history decoder preserves that
   suffix in the current text. A leading JSON facts object can be decoded with
   `JSONDecoder.raw_decode`; parsing the entire rendered goal as JSON is unsafe.
7. The program checks that the proposed source still matches its measured version,
   compares complete paired validation records and either adopts the candidate or
   retains the incumbent. A new adopted version gets a full training
   run before further improvement. Rejected candidates do not invalidate unchanged
   incumbent records. Adding independent training tasks reuses valid original
   observations and measures the added tasks.

After comparison, `last_candidate_feedback` pairs the installed package versions
and removed package IDs with the candidate's objective, hypothesis, parent and
candidate identities, and aggregate comparison. Each comparison in analysis and
delivery carries the validation version recorded when it ran, including after a
validation expansion. Main, Analyst and Improve receive this summary even when
the candidate was rejected. They receive aggregate validation results. New plugin
proposals are assembled on the currently adopted Harness.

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
Summaries, problem descriptions and causal hypotheses remain model judgments.
Validation enters these evidence views through aggregate summaries.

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
its adoption decision and score, and completed role jobs and diagnostics.
Delivery's `attempted` and `state_facts` come from these records. Model explanations
are retained separately in `agent_assessment`, including `attempted_claims`; their
presence does not certify their factual or causal correctness.
The separate `completion` view reports current measurement coverage, configured
target and measured target attainment. Candidate adoption or `active_failure=null`
does not establish goal attainment or a score ceiling.

When `finish` is proposed without measured target attainment (including no numeric
target), an independent `review_finish` role checks the proposed ending against
the user's scope, current source, public materials, comparison history and aggregate
evidence. The reviewer can inspect individual adopted Harness files through
`read_candidate_file`. When the supplied analysis cites current training receipts, the program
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
is met. Required checks, hard floors and an approved review are necessary to freeze
a version. Deliveries record goal attainment separately from closure approval.

Resource summaries distinguish logical calls, transport attempts and received usage
receipts. A zero receipt count does not mean no request reached the provider.
Unknown transport usage prevents reporting a complete token total; failure receipts
retain known attempt counts without persisting response bodies or credentials.

Job-local retry guidance is attached only to the failed request; it does not replace
the active construction objective. New construction starts with its own purpose and
current batch count, independently of prior import or verification recovery instructions.
An Improve retry can receive the immediately preceding structured plugin proposal
as `repair.previous_proposal` alongside the error and correction objective. It
works from the current adopted Harness.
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
decision. Helpers return advice. Main requests further work through the scheduler.

## Candidate generation

Improve uses `search_plugins` and `read_plugin` to inspect the run's catalog and
`read_candidate_file` to inspect the adopted Harness in read-only mode. It
returns `plugin_changes` with `install` and `remove` lists and optional `drafts`
to create or derive packages when the run permits authoring. If it proposes no
plugin changes, it returns a reason in `no_change`. The scheduler
pins the selected packages, assembles the candidate and applies the normal
validation and acceptance checks.
Use the package's printed reference wherever the configuration asks for a
plugin, including its `publisher/name` prefix when present. With the bundled
Codex template, the installer packages the selected Skills as native Codex
plugins in candidate-local marketplaces grouped by publisher. Each Codex
launch loads those plugins in a fresh `CODEX_HOME`. See
[Codex marketplace installation](harness-plugins.md#codex-marketplace-installation).

To work directly with Harness source files, use the separate Console **Edit Harness**
page or the standalone [text proposal commands](customization.md).

## Data and scorer adapter

### Executable development tasks

In the Console task brief, describe the work a Harness should perform and how to
recognize a valid result. For a task that uses files as input, specify the input
or a public source, the calculation rules, and the required outputs. A brief can
ask the Harness to read an ocean temperature series, group observations by month
using the declared calendar and missing-value rules, and deliver `monthly_sst.csv`
and `plot.png`.
Builder and Verifier turn the brief and example into development task records.

A development task has an ID, category, family, source references, and evidence. Those fields
support coverage planning, independent review, and the train/validation split.
Each record compiles into one or more ordered file steps. Each step has a public
task, a setup, a runtime environment, required output paths, and a verifier. The
worker uses the shared [execution contract](../INTERFACE.md#24-what-a-task-is-an-environment-and-a-verifier)
to launch each step, check submissions, and save checkpoints for resuming. A
single question is a file step whose required output is `answer.txt`. A multi-turn
question runs one step per turn and includes the actual earlier answers in the
next step's task. A Harness adapter can still deliver its model's final text as
`answer.txt`.

| Authoring form | What the Harness receives and does | What the verifier grades |
| --- | --- | --- |
| Questions (`turns`) | Receives each public question and submits `answer.txt`. | The submitted text with the task's exact, numeric, rubric, or command scoring rule. |
| Explicit file outputs (`case.kind: files`) | Receives staged input files and leaves declared outputs in the workdir. | The delivered files and a private reference, using an isolated Python verifier. |

To declare explicit outputs, Builder returns `case.goal`, an `inputs` list of `{source, path}`
entries, the relative output paths in `outputs`, and `verifier: {code, reference}`.
Each input `source` is an ID registered in the current run. It can refer to
supplied text, a local reference file, or a downloaded file. The runner stages
the declared inputs under their assigned paths. The verifier reads the submitted
files from the task workdir.

Authored file verifiers use Python's standard library and define
`score(workdir, reference)`. It returns a score from 0 to 1 or an object such as
`{"score":0.5,"checks":[{"requirement":"monthly-values","passed":false}]}`.
Use unique criterion IDs and boolean results for checks. Keep expected values and
reference data in the verifier's private inputs. Check outcomes can be included
in training feedback so Improve can see which requirements failed.

The verifier runs in the executor's sandbox with its private reference and restored
input files. Independent review records `file_reference` and `file_tests` for
approved tasks with authored file verifiers. `file_reference` supplies the
reference used for evaluation. Each control declares its files and
expected score. Files use `{path, content}` for text or `{path, content_b64}` for
binary content. The controls include one full-score example and a failing or
partial-score example. The evaluator runs both before publishing the task, using
the same verifier as formal measurement.

Baseline and candidate validation use the same task definitions, inputs, seeds,
scorers, and metric. Related variants stay in the same family. Text QA also uses
the dialogue-relatedness review. Improve receives training outcomes and aggregate
validation feedback, and the candidate sees only the public task and declared inputs.

### Initial coverage planning

Without development dataset imports, `data.questions` and
`data.validation_fraction` are independently optional. Omit either to have the
Builder plan the initial coverage after loading the reference sources. The plan
lists the capabilities to exercise and the distinct scenarios for each capability,
with each scenario assigned to training or validation and producing one runnable task.
Providing `questions` fixes the total and requires at least two tasks. Providing `validation_fraction` sets the
validation count to the nearest feasible whole number, with at least one question
in each split. With both values set, the workflow attempts to generate the
configured count and splits approved questions by related groups according to the
specified share.

The run saves the scenarios, split assignments and planned counts as `data_plan`
in `state.json` and reuses the plan on resume. Each scenario ID also identifies
its task. The Console shows the planning stage, and Console and CLI status
show planned training and validation counts alongside the actual published counts.
Planned questions go through construction, independent verification and relatedness
checks. Missing planned coverage or questions that represent the same underlying
scenario block publication.

### User-provided development files

The `data.imports` entry accepts JSON, JSONL or CSV. JSON can be an array or contain
one `questions`, `examples`, `data` or `items` array. Each row represents a question
or a multi-turn dialogue. Builder infers input field mappings; users do not need to
rewrite their files into the internal scoring schema. When using imports, provide
`data.questions` explicitly. Provide `data.validation_fraction` when splitting
an unassigned pool without a supplied validation set.

```json
"data": {
  "questions": 0,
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
Use zero when the imported tasks cover both splits after review and grouping.
When one partition is missing, a positive count generates that missing partition;
when both are present, a positive count supplements training. A user-provided training
set is never split to manufacture validation.

Original bytes are captured under `imports/<source-id>/original`, with content
hashes and format/purpose receipts. The initializer reads records incrementally
into a private on-disk index beside each original. Run state records the import
cursor and review progress. Builder proposes one reusable mapping per source;
the independent data verifier audits its meaning and supplies expected converted
fields for up to eight examples spread across the source (bounded by `batch_size`).
The scheduler compares all example fields and checks conversion one record at a
time before publishing any batch. Approved mappings live in `imports/mappings/`.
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
Mapping review assesses faithful conversion. The subsequent question audit
assesses reference correctness. A disputed original answer is not permission to
rewrite it during mapping. Main receives only the active review's verdict and
program-checked counts of matching, mismatching, missing or invalid example checks.
These counts never override a rejection. A reviewer retry receives its own previous
reply and those counts, allowing it to revisit a mistaken rejection without asking
Builder to change a correct mapping. Example contents and review prose stay with
the data roles.

Verifier audits the converted questions and may request an independent trial for
selected items. **Semantic review objections do not remove user-provided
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
All declared files are indexed in temporary storage before publishing any import
snapshots or the baseline. Malformed input can be corrected before retrying
initialization in that directory. Already initialized originals remain immutable.

Exact duplicate detection preserves operators, case and turn boundaries: `2+2`
and `2*2`, or case-sensitive literals, must not silently become one question.
Similarity grouping still keeps related variants in the same statistical family.
Imported and generated tasks pass duplicate checks before publication. For file
tasks, an exact match uses the goal, input source IDs and paths, and output paths.
File tasks with a shared `family` stay together. For question dialogues, the program
identifies exact duplicates and runs character-trigram TF-IDF cosine retrieval to
find nearby dialogues. Exact matches enter the gate regardless of neighbor rank.
The configured customization model reviews each candidate pair with differing text
through the `review_pairs` role. The reviewer sees only the complete dialogues and
opaque pair IDs and returns `same`, `different` or `uncertain` with literal excerpts.
It judges whether both questions test the same case by checking quantities,
operators, negation and all turns. Uncertainty blocks publication. Each duplicate
with differing text also needs a verdict against the retained representative.
That confirmation uses an independent context. Existing `family` constraints
still apply to grouping and partitioning.

Generated duplicates are withheld with a representative link. Duplicate pool copies
are excluded; fixed validation retains its denominator and duplicate flags. Confirmed
overlap across declared train/validation splits blocks publication. New generation
never deletes published rows. Retrieval and grouping apply to the current set of
questions. Within a run, the evaluator can reuse a pair verdict when its full public
dialogues, reviewer identity and review phase match. Candidate review and
representative confirmation have separate verdicts. Private receipts preserve the
evidence and support reuse after interruption.
An inconclusive pair judgment or disagreement with the representative review is
reported to Main as `unresolved_review: question_relatedness`. A missing review
can be retried. A recorded dispute blocks retry with the same inputs. Main can
rebuild an unpublished generated draft. A disputed import stays unpublished and
requires corrected input or an approved resolution outside the current run.
Candidate retrieval and exact matching run on the evaluator. Lexical retrieval can
miss paraphrases that share little wording. Measure candidate recall and pair-review
precision separately, using independently labeled cases.

Set optional `data.retrieval` fields to adjust either default.

```json
{
  "lexical_top_k": 10,
  "review_batch_size": 20
}
```

`lexical_top_k` limits the number of lexical neighbors selected per question.
`review_batch_size` limits the number of pairs in each model review call, including
representative confirmation. Both accept positive integers.

Raw imported originals and their declared input files are protected evaluator paths.
A Harness runtime declaration that would expose them is rejected.

### Batched construction and verification

`batch_size` sets how many cases to read, convert and review at a time. Imports
default to batches of eight, matching the default number of mapping examples. The
cursor advances after the batch completes, so recovery can read the same original
records or start at the next batch. Generated data can also be reviewed in batches. For
generated collections, `questions` counts attempted questions, not approvals:
rejected questions are recorded rather than silently replaced inside that attempt.
An explicit approved-data delivery target can justify a new Main-planned attempt.
Only independently approved generated questions enter the published dataset. No partial
initial collection is measured before publication. Verifier receives the source
documents cited by the current batch. An independent trial is scoped to the selected
items and their public source excerpts. Each request declares
`expected_question_count`. An incomplete response blocks the batch and reports
expected and returned counts. The assigned questions already exist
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

Text QA records include the public turns and their scoring rules. File records
use the `case` field described in
[Executable development tasks](#executable-development-tasks).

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
The final rubric assessment must reproduce every expected criterion verdict before
publication. Controls are separate audit material and do not rewrite imported
references or denominators.
Command scorer controls and deterministic numeric/exact scoring are unchanged.

Uncertain judgments, structurally repaired judgments, and a deterministic sample of
normal judgments receive a fresh independent review without the first verdict. Set
`execution.judge_audit_fraction` in [0,1] before initialization (default 0.1). Review
uses the customization rubric scoring profile by default. To use a separate profile,
set `HG_CUSTOMIZATION_JUDGE_REVIEW_MODEL`, `HG_CUSTOMIZATION_JUDGE_REVIEW_BASE_URL`
and `HG_CUSTOMIZATION_JUDGE_REVIEW_API_KEY`. That profile supports its own optional
`HG_CUSTOMIZATION_JUDGE_REVIEW_THINKING` and `HG_CUSTOMIZATION_JUDGE_REVIEW_RESPONSE_FORMAT`.
The selected settings are part of the frozen model identity.

If any criterion remains disputed or uncertain after review, the Builder arbitrates
those criteria in a fresh context using the `HG_CUSTOMIZATION_*` model settings. It
receives the original question or dialogue, the submitted answer, the reference,
the disputed rubric criteria and the verdicts, reasons and evidence from the initial
assessment and review for those criteria. Web Search and local tools are disabled
for this call. Its determinate verdicts are merged with the settled criteria, using
the same answer and rubric to complete scoring. Scorer controls and formal scoring
share this process.

Completed answers, assessments, reviews and arbitrations persist. Transport failures
can retry the missing call while reusing completed results. If a criterion remains
uncertain after arbitration, the task remains unmeasured and the denominator stays
intact. Main sees `unresolved_review: rubric_judgment` and cannot retry that job with
identical inputs. Main can abandon a candidate whose validation stops on this dispute.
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
family. The statistic preserves task weights. The scheduler counts sign assignments
exactly when the combined size of the two half-tables fits within the number
of planned samples. Otherwise it uses fixed-seed permutations with a plus-one
correction. The number of draws is at least
`ceil(1 / alpha) - 1`, so the requested threshold can be represented. The p-value
is bounded below by `2**(-k)` for `k` positive family differences. The comparison
records the method, the p-value resolution and how many samples it used.
Overall gain must exceed `min_gain`, meet the configured `alpha`, and
satisfy explicitly configured category floors. Other category regressions are retained
for analysis rather than automatically vetoing an overall improvement.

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
request closure with the adopted version and the evidence/target gap recorded.
Assembling more candidates under unchanged evidence cannot resolve the certificate.
While unreachable, Main cannot dispatch another `improve` under those unchanged
conditions. Closure review considers validation expansion as the remaining route
to change the evidence limit; the blocked routes remain explicit in its context.
Review can still report uncertainty about other closure obligations. A new validation
phase recalculates the certificate and can restore candidate improvement eligibility.
A closure review cannot call further candidate changes an available adoption plan
under this certificate without identifying authorized validation expansion. Such a
contradiction is returned for repair, not converted into automatic approval.

## Inspect and recover

```sh
python -m harnessgrad.cli customize workflow status --run-dir /absolute/path/domain-run-001
python -m harnessgrad.cli customize workflow resume --run-dir /absolute/path/domain-run-001 --env-file /absolute/path/HarnessGrad/.env
```

`init` prepares the starting state without starting model work. `step`, `run --detach`
and `resume --detach` each advance the workflow once and return. That step can
submit a job, inspect an existing job, or update run state. Workers have their own
process identity and lock. Restarting the CLI can reconnect to a live job.
Resuming an unfinished run checks the recorded model profiles and the workflow
and scorer implementation. Console identifies the role whose pinned settings
changed. Credential rotation keeps the same model identity. An implementation
correction can be recorded on resume before the first successful rubric
calibration or valid observation. Subsequent implementation changes require a
new run. `resume --recovery-note` supplies new evidence about external state to Main.

Console shows the workflow outcome separately from the controller's execution
status. A pause request stops new jobs after the current result has been saved.
Resume keeps completed work. The run history and progress polling read a compact
published summary. Expand the published task list to page through public task
descriptions by split, or the comparison history to page through all candidate
comparisons. The full plugin manifest is included in the downloadable bundle.

The details view shows each declared reference's load status and sanitized
failure reason. In an idle, unfrozen run with no pending job, retry a failed
reference or provide replacement text, a server file path, or a public HTTPS URL.
An existing snapshot is reused. Other references and the scheduler position are
preserved. Select **Resume automatically** to continue the workflow after repair.

Completed trial receipts survive an interrupted batch. Retry measures only missing
or unmeasured trials under the same candidate, data, scoring, model and execution
identity. A confirmed missing submission scores zero. In a multi-turn question,
this zeros the whole trial and skips its remaining turns. Codex can use its final
reply as `answer.txt`. When Codex completes successfully and leaves the answer
absent or blank, the workflow records a missing submission. Execution errors,
unreadable answers, input mount, environment and verifier failures leave trials
unmeasured.
Independent trials can still finish and save their results. The workflow saves
completed validation before acceptance. Adoption
and its decision record share one atomic state update. There is never acceptance on
partial coverage. If a worker dies without a result, Main sees an explicit interrupted
operation; the workflow does not label it a poor candidate.

When a candidate's formal validation or comparison fails and its job has stopped,
Main can choose `abandon_candidate`. The workflow records the attempt, validation
version and job reference in `abandoned_candidates`. It keeps the candidate snapshot,
private failure and partial trial receipts for inspection. The adopted version and
its existing measurements stay available. The failed attempt adds no comparison
or score, and Main can plan another candidate against the adopted version. Use
`retry` for a recoverable failure of the same candidate.

Artifacts live under the user-selected run directory:

- `state.json`: scheduler state, phase, decisions and development records.
  Includes the saved initial coverage plan when automatic planning is used.
- `jobs/`: exact assigned inputs, worker progress/results and usage receipts.
  A job's `search-results/` stores its public search records. Builder jobs record
  acquired source IDs under `acquired-sources/` for same-batch retries.
- `source-snapshots/`: one receipt per successfully loaded declared reference.
  Each receipt holds the loaded source record, which may point to an archived original.
- `tool-environment/`: the per-run Python environment and private agent tool workspaces.
- `research-sources/`: originals and archive records for the run's downloaded and supplied artifacts. This path links to the run's archive when `HG_CUSTOMIZATION_DOWNLOAD_DIR` is configured.
- `versions/`: baseline and immutable candidate snapshots.
- `observations/`: complete task trial measurements with identities.
- `checkpoints/`: private actor results and scores for individual file steps, reused on resume.
- `grading/`: private rubric calibration judgments, controls and failed attempts.
- `relations/`: private candidate pairs, review and publication receipts.
- `validation-versions/`: private snapshots of validation questions and scoring;
  explicit actor runtime mounts that expose these archives are refused.
- `measurements/`: isolated source workspaces and private execution diagnostics.
- `plugin-pins/`: private copies of preinstalled packages, local versions
  listed in `plugins.available`, packages pinned when read or installed, and
  submitted plugin drafts prepared for candidate evaluation.
- `delivery.json`: adopted version, validation summary, ending reason, unresolved
  work and plugin bundle status.
- `delivery/plugin-bundle.json` and `delivery/plugins/*.zip`: the reproducible
  plugin handoff when the bundle is ready.

### Reinstall a frozen delivery

The frozen run view shows the stopping decision, target status, starting Harness
version, and final plugin changes. The Console checks the delivered ZIPs against
the package records in the lock manifest at download. A missing or invalid package reports
`package_unavailable` and identifies the affected plugin when known. Use
**Download plugin bundle** and extract the bundle for reinstallation with the
original Base Harness. [Plugin installation guide](harness-plugins.md#reinstall-a-domain-plugin-bundle)

Select **Retry packaging** in Console or run the following command to recover the
bundle from the frozen run's `plugin-pins/` copies. Restore an exact copy of any
missing or invalid pin before retrying. An existing invalid lock manifest
requires operator correction. Repair reuses the frozen result without calling
models or rerunning evaluation.

```sh
harnessgrad customize workflow resume --run-dir /absolute/path/domain-run-001
```

The `plugin_bundle.library` report tracks local promotion of generated plugins
separately from the bundle's download status. The same recovery action retries
pending promotions. [Plugin promotion](harness-plugins.md#search-create-and-revise-plugins-during-customization)

`current.path` always identifies the preserved, measured Harness snapshot.

## Verification and current boundaries

The repository contains focused checks for the implementation:

- [Workflow tests](../tests/quality/test_domain_customization.py) use real workers,
  Bubblewrap, a local scripted model endpoint and synthetic tasks. They exercise
  candidate adoption and rejection, reconnect/resume, incomplete coverage,
  clustered statistics and version freezing.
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

Development tasks use a file submission interface, including `answer.txt` for
questions. An interactive environment needs a task adapter with its own setup,
evidence collection, and verification. A user Harness
can be used directly when it meets the runtime contract and its dependencies are
available. Source snapshots require ordinary owned files and directories.

Imports accept JSON, JSONL and CSV during initialization. Appending external files to an already
measured run is not currently exposed. Mapping operators and type checks do not
prove that a proposed field's meaning is correct. Independent review can also
misjudge a reference or exclude an otherwise valid answer format.

Model judgment and near-duplicate grouping do not prove semantic nonoverlap or
protocol compliance. Acceptance alpha applies to one comparison, not the probability
of any mistaken adoption across an adaptive search. A finite total termination bound
is not promised without a total execution limit. Main's prose remains separate from
authoritative program receipts; partial scored receipts are not a complete aggregate.
Further boundaries are described in the
[design limitations](domain-customization-design.md#limitations).
