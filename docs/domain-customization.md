# Domain customization workflow

This guide documents the current commands and implementation contract. For the
role boundaries, planning rules and lifecycle design, see the
[domain customization design](domain-customization-design.md). For Step 2
(generating a tailored `codex-webui-lite` right-hand domain workbench from a
frozen Codex candidate), see the
[domain frontend integration guide](domain-frontend-integration.md).

`harnessgrad customize workflow` runs a persistent, single-candidate customization
loop on a prepared Base Harness. It prepares and independently verifies
development tasks, measures the baseline, analyzes training failures, and validates
candidates assembled from plugin changes. It freezes the adopted version and
records the validation measurements and plugin bundle status for delivery.

Describe the goal, rules, and a representative example in the task brief. The
example is a concrete instance of the work you want the Harness to handle. The
workflow uses it to prepare runnable development tasks. For text questions, the
runner supplies the `answer.txt` delivery instruction at execution. Include any
required domain outputs, such as a CSV or plot, in the brief. Each task uses
the same HarnessGrad executor for the baseline and the candidate, with its own
inputs, environment, and verifier. Official test sets
stay outside customization. [Executable development tasks](#executable-development-tasks)

By default, Improve can choose compatible plugins from the official catalog and
the local library. The workflow downloads an official version when selected if
it is missing locally. The optional `plugins` configuration can set the library,
preinstall packages, or restrict which packages Improve can choose.
See the [plugin configuration guide](harness-plugins.md#preinstall-in-domain-customization).

The Console customization form shows the installed Codex CLI version beside the
up-arrow button. Open the selector to choose another version when the Console
host has multiple installations. The selected installation supplies both the
answer-model preflight and the baseline. Run details record the CLI and
HarnessGrad adapter versions separately. The task editor styles Markdown
headings, lists, emphasis and code while you edit. The workflow receives the
Markdown text. Press **Command+Enter** or **Ctrl+Enter** in the task editor to
start the same preflight as the up-arrow button.
**Done** validates Advanced settings and keeps your edits in the form.
If you close the dialog with an invalid draft, the main form shows the issue
beside the Advanced settings button. **Restore defaults** resets every field in
Advanced settings and keeps the task brief and selected Codex version. The CLI
accepts other prepared Base Harnesses through the `harness` configuration path.
To refresh a prepared Codex adapter, run the install command for its existing
CLI version from the current checkout. [Codex installation guide](../base_harness/codex/README.md)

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

The workflow exposes each role's permitted local tools through the model API's
`tools` field. The worker validates each structured function call, executes it and
returns its result to the model within the same job.

When a question builder, verifier, failure analyst or improver first calls
`run_shell` or `install_packages`, the workflow prepares a Python environment in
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

The CLI reads the process environment and the dotenv file selected with
`--env-file`. Set `HG_CUSTOMIZATION_MODEL`,
`HG_CUSTOMIZATION_BASE_URL` and `HG_CUSTOMIZATION_API_KEY` for the Main, Builder,
Verifier, Analyst, Improve and optional helper roles. All three are required.
Set `HG_CUSTOMIZATION_ACTOR_MODEL`, `HG_CUSTOMIZATION_ACTOR_BASE_URL`, and
`HG_CUSTOMIZATION_ACTOR_API_KEY` together for a live answering model dedicated
to customization evaluations. When all three are unset, the measured Harness
uses the shared `HG_AGENT_*` profile. Set `HG_AGENT_BACKEND=openai` to use a live
endpoint with that shared profile. Rubric scoring uses the run's question-building
model by default and sends an independent scoring request. To use a separate
scorer, set `HG_CUSTOMIZATION_JUDGE_BASE_URL`, `HG_CUSTOMIZATION_JUDGE_MODEL`
and `HG_CUSTOMIZATION_JUDGE_API_KEY` together. Experiment methods and experiment judges
use their own profiles, `HG_METHOD_*` and `HG_JUDGE_*`, respectively. The run
records model names and endpoint identities. Credentials stay in the model client
configuration. Roles use independent contexts with separately scoped access.

In Console, open **Settings → Models → Customize Harness**. The workflow model
serves the development roles and native Web Search. Its endpoint and model need
to support function calling for the roles that use local tools. The answer model
runs tasks during measurements with a Codex base Harness. Rubric scoring defaults
to the workflow model, and review defaults to the scoring model. Each row shows its
effective model. Select **Edit** to use server configuration or enter an
independent service address, model name and API key. Explicit inheritance for
scoring or review takes precedence over that role's server configuration.
Saving server configuration or inheritance removes the previously saved custom
endpoint and key for that role.

Console applies saved profiles to customization commands. Profiles that use
server configuration resolve from the checkout's root `.env` by default. Set
`HG_CONSOLE_DOMAIN_ENV_FILE` to an absolute path to select a different file.
Values in the selected file take precedence over the server environment. Console
uses the same `HG_CUSTOMIZATION_ACTOR_*` and `HG_AGENT_*` precedence for server
answer-model settings. When the base Harness is Codex, a saved Console answer
profile takes precedence over those settings.

**Test model** uses the current form values and configuration source, including
unsaved edits. The workflow, scoring and review tests send one short Chat
Completions request. The answer-model test runs a short task through the
server's default prepared Codex installation and shows the CLI and adapter
versions it tested. Codex uses Responses for that task. The workflow row reports
whether the endpoint and model match an official native Web Search integration.

Console preview checks configuration locally, including judge settings when
`protocol.turn_scoring` declares a rubric. Starting a run with a live Codex answer
model opens the run page and checks that model through the selected Codex
installation. The check uses the run's effective answer model and network policy.
`execution.actor_timeout_s` bounds the helper, including startup and cleanup.
The run page shows elapsed time and lets you cancel the check. A failed or
cancelled check preserves the original request in run history and stops before
question construction. The disposable check contributes no evaluation score.
CLI `run` performs the same live Codex check on the Harness in its configuration
before initialization. For a run prepared with CLI `init`, the first executable
step or resume checks its saved baseline and records the result for later steps.

If task preparation selects a rubric, the workflow checks the scorer against
independently reviewed examples before publishing tasks. When scoring model
configuration is missing, the run keeps its reviewed questions until settings
are fixed. Select **Retry scoring** in Console or resume the CLI run with the
corrected settings. Unresolved calibration disagreements preserve the draft and
controls for Main to decide which checks to revisit. Successful calibration
pins the scoring and review profiles. Credentials can rotate for those profiles.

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
    "request_timeout_s": 600,
    "actor_timeout_s": 300,
    "verify_timeout_s": 30,
    "trials": 1
  },
  "acceptance": {"alpha": 0.05, "min_gain": 0.0, "hard_floors": {}},
  "target": 1.0,
  "seed": "example"
}
```

For a task without `data.imports`, use `"data": {}` to let the question planning
Agent choose the initial question count, validation share and construction
batches. [Initial coverage planning](#initial-coverage-planning) also supports
supplying the question count or validation share as a constraint.

Supply execution settings in CLI configurations. For new runs, Console prefills
**Advanced settings → Scoring and execution settings → Model request timeout (seconds)**
with 600. There is no overall fee, token, round or run-duration budget.
Existing executor isolation limits apply. Actor and verifier executions have their own timeouts.

`request_timeout_s` sets the initial deadline for each development Agent job and
bounds each logical rubric Judge call. During a question construction batch, model
requests, response reads, retry waits and tool calls share the same deadline.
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
scoring or acceptance. A question construction timeout returns control to Main.
For a planned batch, Main can choose which unfinished scenarios to retry. The
next Builder job can reuse the saved research.
The initial configuration and existing measurement identities remain fixed;
adjusting a deadline alone does not clear the failed operation.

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
use `read_search_results` with a `search_id` to request complete hits, including
their available snippets and provider metadata. `result_count` and
`result_offset` let the Agent choose how many hits to read at a time.

HarnessGrad exposes the Builder's local research functions in the request's
`tools` field. The provider runs native search. The workflow worker executes local
function calls within the role deadline and returns the results to the Builder.

- `open_url` opens a selected HTTPS URL and saves the original, a source ID, and
  its acquisition details. For readable pages it returns a section outline and
  links the Builder can follow. The worker applies the source policy to each
  redirect.
- `read_source` with only a source ID lists sections for a readable archived
  source, including a page saved through `download_file` or a registered text
  file. Pass a returned locator as `section` to read the text. The tool returns a
  citation for that excerpt. The Builder can reuse it in `source_locations`, or
  give the locator and a unique exact quote from the section. The Verifier receives
  the cited excerpt.
- `download_file` streams a selected public URL into the run's source store. The
  Builder can use `run_shell` in the shared uv environment to inspect a PDF,
  table or other data file.
  Each source has one saved original and tools can reuse it within the run.
  The stored filename comes from the server's `Content-Disposition` header,
  the final URL, or the optional `filename` argument, in that order. If none
  gives a safe basename, the worker uses `download` with an extension based on
  the content type when available. The tool returns the actual read-only path
  `/sources/<source-id>/<filename>` and records the name in `record.json`.

Customization opens and downloads web sources directly by default. To make a
proxy available to the Builder, set `HG_CUSTOMIZATION_WEB_PROXY` to an
unauthenticated HTTP proxy URL such as `http://proxy.example.org:8080`. Set it
in the CLI environment or its selected `--env-file` for CLI runs. For Console
runs, **Settings → Models → Customize Harness → HTTP proxy address** initially
shows the value from the Console server environment, including its selected
`.env` file. An address saved in Console takes precedence. Clear the address and
save to use direct connections.

When a proxy is configured, the Builder can set `use_proxy: true` on an
`open_url` or `download_file` call to use it for that acquisition and its
redirects. Omitting the option or setting it to `false` selects direct access.
Requesting a proxy without one configured returns a tool error. A source already
saved through the selected route can be reused from the run's archive. The
archive records the selected route as `direct` or `proxy`. The workflow
loads declared reference URLs directly. Model API requests
use their own transport settings, and the provider performs native Web Search.

When the Builder calls `open_url` or `download_file`, the call starts in the background
and returns a task ID. `tool_status(task_id, wait_s?)` checks progress immediately
or waits for the time the Agent chooses. `cancel_tool(task_id)` stops work it no
longer needs. Pausing the run interrupts a wait and cancels unfinished tool tasks.
Later construction batches and retries see prior fetch outcomes by site and route.
After a direct network failure, the Builder can try the configured proxy or pick
another source. The Agent makes that decision per request. Other supported tools,
such as `run_shell`, can be started in the background using `start_tool`.

For a derived artifact such as a table extracted from a PDF, write the file under
`/work` and use `register_evidence` with either its workspace-relative path or its
`/work/...` path. The registration keeps the original source IDs and the derivation
method. Read a registered text file with `read_source` or use the returned path to
analyze other files with `run_shell`.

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
references and scoring. Search results and snippets guide source selection.
For facts used to grade a question, Builder opens a relevant source and saves
the original when it needs external evidence. It can search again, follow links
to primary sources or read further sections when evidence is missing. Builder
reports remaining gaps with `needs_sources`. For an initial coverage plan, the
scheduler saves valid drafts and continues other batches that can proceed. Main
can arrange recovery for the remaining gaps or record the run as incomplete.
Main uses `retry_references` with the IDs of failed declared references it wants
to reload. After loading those references, the scheduler returns the results to
Main. Main uses `research_scenarios` to send specific cases back to Builder with a
research objective. Builder can look for other public sources under the task's
source policy. The separate evaluation WebGateway configuration governs
evaluation services that use it.

Later batches and retries in the same planned construction phase receive
`previous_research` with summaries of earlier searches, their search IDs, and
the source IDs of archived originals. Builder can page through those results
with `read_search_results`, read saved sections and access the originals for
analysis. Retries can use records written before an earlier job was interrupted.

A draft that passes format and protocol checks registers the acquired sources
it cites for verification and later phases. Main and other roles receive sources
through their role-specific contexts. Later planned batches also receive
source locations cited in earlier approved cases.

For a generated question that tests a domain fact, list the source ID in
`sources`. Identify the passage or data used from a newly acquired source
in `source_locations`. This field maps each source ID to a list of entries
with a `locator`. If Builder returns a single location object for a source ID,
the worker treats it as a one-entry list and checks its fields as usual.
For newly acquired readable text, specify a `length` and
optional `offset` in characters. For a file, identify the page, variables or
data subset used. User-supplied inline text or a complete readable snapshot
of a user-supplied URL can be cited as a whole. Use locator `content` to cite
a passage in inline text. When the user's brief supplies the necessary fact
or rule, cite `task-brief` with `{"locator":"goal","quote":"exact excerpt"}`.
The worker locates the exact quote in the original brief, checks source IDs
and resolves readable excerpts for independent review.

A question whose answer can be derived entirely from its prompt can use
`sources: []` and explain the derivation in `evidence`. For example, a pulse that
travels for 2.4 seconds round-trip at 1500 meters per second covers 1800 meters
one way. Verifier checks whether the cited material supports the answer or
works through the derivation from the stated inputs. If it cannot verify the
answer, it reports the missing or inadequate evidence. In a coverage plan,
the scheduler returns that scenario for repair and keeps completed scenarios.

Keep answer-bearing references for a fact-recall question on the evaluation
side. When a task requires an input file, list the saved data source in
`case.inputs` and describe the task and required outputs in `case.goal`.
The Actor's access to external knowledge
and the network is governed separately by `protocol.external_knowledge`
and `protocol.network`.

An optional `protocol.task_shape` fixes `task_kind` (`text` or `files`) and/or
`turn_count` for the whole task. The planning Agent can also quote a global
requirement from the brief or protocol description and bind it for generated
questions. The program checks this binding against the plan and draft layout.
When the task has a uniform turn layout, optional `protocol.turn_scoring` can make
its declared public scorer settings executable. For example:
`[{"kind":"exact","case_sensitive":true},{"kind":"numeric","absolute_tolerance":0.000001,"relative_tolerance":0}]`.
This fixes the number of turns and the listed settings. Exact and numeric rules
require all shown settings; rubric and command rules accept only `kind`. Reference
answers, rubric criteria, scorer definitions, and task parameters stay with the
evaluator. The task/evaluation owner supplies the settings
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
   It drafts tasks with checkable scoring evidence or reports missing evidence after
   [researching development sources](#research-development-sources-on-the-web).
   Verifier audits the tasks, references, evidence, and scoring. It checks the
   public submission instructions and their examples against the scoring rule.
   It independently supplies scorer controls and provides the private reference
   for tasks with authored file verifiers.
   It may also request an independent trial for selected questions before
   completing its audit.
   Each trial is a fresh call to the verifier. It receives opaque IDs, public turn
   text and applicable public source excerpts without answer records, scoring
   rules or tools. The scheduler maps the replies back to the original IDs and
   supplies them to the verifier when it resumes the audit.
3. The program checks task IDs, runs Verifier's controls on the same scoring
   implementation used for measurement, and compares the actual and expected
   scores. It assigns unplanned tasks to training
   or validation according to the configuration and publishes the data version.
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

`closure_gate` binds finish requests and feedback to the adopted Harness,
configuration, published data, reference snapshots, scored receipts and completed
candidate comparisons. A completed comparison can add evidence even when it rejects
the candidate or the scores tie. Replaying a comparison of the same versions on the
same validation set preserves the evidence version. Routine job records and Improve
`no_change` reports stay in the log, and the current review remains in effect.
With the same evidence, another `finish` must include
`finish_response={review_job, issue, evidence_ids, reason}` addressing a recorded
review. `issue` is `incorrect_fact`, `misapplied_scope`, `verdict_conflict` or
`missing_evidence`; citations must use the gate's supplied fact IDs. Repeating the
same issue and fact set is rejected even with different prose. The independent
reviewer assesses the correction even when the run has already met its score target.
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
retain known attempt counts and safe diagnostics. Private job activity records
capture received model reply text and tool exchanges with known credentials redacted.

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
When Main cannot return an executable decision, the run enters `main_blocked`.
Resume retains the original failed operation and its evidence. A helper's failure
is recorded separately, and Main can still act on the original operation.

## Candidate generation

Improve uses `search_plugins` and `read_plugin` to inspect the run's catalog and
`read_candidate_file` to inspect the adopted Harness in read-only mode. When
authoring is available, `save_plugin_draft` creates a private immutable version
and returns its exact reference. Improve selects versions for the candidate
through `plugin_changes.install` and names to remove through
`plugin_changes.remove`. If it proposes no plugin changes, it returns a reason
in `no_change`. Saved versions can be selected in later proposals in this run.
The scheduler records the proposal against the current parent, pins the selected
versions, assembles the candidate and applies the normal
validation and acceptance checks. Catalog search shows whether each result can
be installed and the reason when it cannot. Authored versions from unsuccessful
candidates remain private to the run. On application failure, Main can use
`retry_application` when the saved proposal can be replayed, or
`reconsider_proposal` to send it back to Improve. For supported Codex adapters, candidate preflight
checks plugin installation in the same runtime used for answering, without a
model request or MCP startup.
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
next step's task. The runner renders the submission instruction when launching
each step. A Harness adapter can deliver its model's final text as `answer.txt`.

| Authoring form | What the Harness receives and does | What the verifier grades |
| --- | --- | --- |
| Questions (`turns`) | Receives each public question and submits `answer.txt`. | The submitted text with the task's exact, numeric, rubric, or command scoring rule. |
| Explicit file outputs (`case.kind: files`) | Receives staged input files and leaves declared outputs in the workdir. | The delivered files and a private reference, using an isolated Python verifier. |

For generated tasks, Builder states the required answer format in the public
question or file task goal. It labels a separate miniature task with its own
input and output as the format example. For instance, reporting a three-meter
rope as `3 m` illustrates an answer in meters, and `3.00 m` illustrates a task
that explicitly requires two decimal places. A file example can show a sample
row with the required columns and units. The example demonstrates the format
while the actual task supplies the facts and data needed to solve it.

To declare explicit outputs, Builder returns `case.goal`, an `inputs` list of `{source, path}`
entries, the relative output paths in `outputs`, and `verifier: {scorer, reference}`.
The `scorer` value identifies a shared file verifier. An authored task record can
also carry `verifier: {code, reference}` directly.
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

Baseline and candidate validation use the published task definitions, inputs,
seeds, scorer definitions and task-specific parameters for the same validation
version. Validation statistics use each task's declared `family`.
Improve receives training outcomes and aggregate validation feedback. The
candidate sees only the public task and declared inputs.

### Initial coverage planning

Without development dataset imports, the question planning Agent (`plan_data`)
plans coverage from the user's goal, rules, examples, and reference materials.
`data.questions` and `data.validation_fraction` are independently optional
constraints on that plan. The plan lists the capabilities and scenarios that
exercise them. Each scenario produces one task and records its split, family,
task type (`task_kind`), turn count (`turn_count`), and difficulty. The planner
defines `difficulty_levels` for the requested work and assigns each scenario a
`difficulty.level` and concrete `difficulty.required_work`. User examples help
describe which abilities to test. The planner follows any explicit difficulty
requirements and otherwise uses the requested work to decide which levels are
useful. There is no fixed number of levels or allocation across them.
Text questions default to one turn. Use multiple turns when the user asks for
dialogue or the supplied rules or examples require it. A task with explicit file
outputs runs once.

The planning Agent assigns scenarios to ordered construction batches based on
shared evidence, readiness, complexity and the job deadline. It schedules a
representative range of planned difficulty as early as the evidence allows.
The scheduler checks that the batches cover
each planned scenario once and dispatches unfinished scenarios from one batch
at a time. When specified, `data.batch_size` limits the number of scenarios in
each job.

Before planning, the scheduler computes the minimum number of independent
validation families from `acceptance.alpha`. It uses the smallest integer
`k` for which `2**(-k) <= alpha`. At `alpha = 0.05`, the minimum is five
families. This bound makes adoption possible in the best case. Cases that vary
the same underlying scenario belong to one family, including across capabilities.
The planner proposes families, the independent verifier confirms or corrects
them, and the scheduler checks the distinct families before publication. When an
explicitly fixed scope cannot reach the bound, the run honors that scope and
applies the same acceptance rules.

Providing `questions` fixes the total and requires at least two tasks. Providing
`validation_fraction` sets the validation count to the nearest feasible whole
number, with at least one question in each split. The planner assigns cases to
splits under those constraints. A family stays within one split. Additional
generated training or validation data gets a plan for the requested partition.

The run saves the scenarios, split assignments and planned counts in
`state.json` under `data_plan`. Its ordered `batches` list stores scenario IDs.
Resume uses the saved plan. Console displays the planning stage. Console and CLI
status show the planned training and validation counts alongside the published
counts.

The program assigns scenario IDs and binds each task to its planned category
and split. Builder fills the task, scoring and source evidence for each assigned
ID. The scenario ID becomes the task ID. The program checks the task type and
turn count against the plan. Builder writes the draft so the Harness actually
has to do the planned work. Verifier checks that the draft requires that work
at the planned level and that all demands serve the user's requirements.
If a draft makes the planned work optional, Main can request a correction for
that draft. If the scenario design itself misses the intended difficulty or
scope, Verifier reports whether it is too easy, too hard, or out of scope.
Main can revise the plan while keeping approved scenarios. Publishing
the plan requires one approved task per scenario ID.

For an initial plan, the planner can identify a concrete uncertainty in
`calibration_objective`. Once an approved training batch contains runnable
cases, Main can select training scenarios for an early trial with the
unmodified Base Harness. Each planned scenario describes the topic it covers
and separately identifies the work that makes it easy or difficult. Main receives
planned and approved topic coverage by split separately from the measured work
and result for each trial scenario. The runner uses the verified scoring rules.
Main can keep the plan, skip the trial, or revise pending scenarios whose required
work is too easy or too hard while preserving approved work. Trial results
distinguish missing or invalid submissions from answers
that were scored normally. The run records trial results separately from formal training and
validation measurements. Trial scores never enter a candidate adoption comparison.

Builder can save a complete question immediately with `save_draft`, then keep
researching another case. The tool declares the assigned scenario IDs, question
and scorer fields. The worker can derive the source ID list from citations and
file inputs when it is omitted. The final reply can also submit drafts and report
source gaps. The scheduler saves drafts and review results by scenario ID.
Valid drafts proceed to verification. Unsubmitted scenarios stay queued.
The scheduler reports rejected drafts to Main with specific feedback.
A citation error is attached to the affected scenario. When Main schedules a
repair, Builder
can read the archived sources to correct it and use search and download when
the evidence is missing. Scenarios that need more evidence wait while
unrelated batches continue. Retries and resume reuse saved drafts, search records
and archived sources.

The worker first parses the role reply as JSON. If its formatting prevents that,
the worker can extract a single complete outer object from the original text,
including text with a preamble, a Markdown fence, or extra closing delimiters.
The extracted object goes through the normal role contract. For planned question
reviews, valid conclusions are kept per scenario, and missing or invalid reviews
remain pending. An opening brace or square bracket outside the object can mark
another result, so the worker reports ambiguity to Main. An incomplete result
also ends the job with a parser diagnosis. Any resubmission goes back to the
original role as a separate recovery job.

If a construction job exceeds its deadline, including while waiting for a model
reply after a tool call, the scheduler records the timeout and gives Main the
failed assignment. It also reports incomplete replies and parser failures.
For a planned batch, Main can include
`scenario_ids` in its `retry` decision to select a nonempty subset of the
failed assignment. Omitting the field repeats that assignment.
The scheduler dispatches the selected scenarios, then continues the outstanding
scenarios within the existing coverage plan and split assignments. Main can
defer a blocked batch while unrelated work continues. It can also reorder and
regroup the pending scenarios and reopen deferred or rejected work through
`reschedule`. Saved drafts and approved reviews stay in place.

Repeated failures are recorded with the affected scenarios. Main uses that
evidence to decide whether to isolate a case, keep it in a group, or revise the
plan. Its structured
`revise_plan` action lists retained scenario IDs in
`plan_revision.keep_scenarios` and describes additions in
`plan_revision.capabilities`. Retained scenarios keep their definitions, batch
assignments and completed work. Set `plan_revision.task_shape` to a newly
grounded constraint or `null` to revise or clear a previous inference. Any
user-configured task shape remains fixed. The program gives fresh IDs to additions and
appends their batches. A revision must cover
every capability in the current plan, honor any explicit total and validation
share, and meet the same minimum number of independent validation scenarios as
the initial plan. Published data versions remain fixed.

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
or `pool` (the default for an unassigned collection). The scheduler preserves
declared purposes. When a validation set is supplied, the unassigned pool augments
training. Otherwise the scheduler assigns the pool to training and validation by
declared family using the configured share. Record IDs must be unique. Each
accepted task retains its own scoring weight.

`questions` is the number of **additional generated questions** when imports exist.
Use zero when the imported tasks cover both splits after review and assignment.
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
entries in `data_issues`. The scheduler checks conversion fidelity before review
and again before publication.
Unusable scoring or missing fields block evaluation. Retained records require
executable scoring controls, including records with a semantic review objection.
The controls check the preserved scoring rule, and generated draft questions
require approval before publication.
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

Raw imported originals and their declared input files are protected evaluator paths.
A Harness runtime declaration that would expose them is rejected.

### Batched construction and verification

`batch_size` limits the cases per job. Imports default to batches of eight, matching
the default number of mapping examples. The import cursor advances after the
batch completes, so recovery can read the same original records or start at the
next batch. Planned construction uses the Agent's ordered construction batches
and per-scenario checkpoints described in
[Initial coverage planning](#initial-coverage-planning).
Only independently approved generated questions enter the published dataset.
Initial measurements start after publication. Verifier receives the evidence
cited by the current batch. It can request a separate blind trial using only
opaque IDs and the prompts visible to the answering Harness. Review decisions
and trial answers are saved per scenario. A missing or malformed decision leaves
only that scenario pending, with its review feedback available on retry.

Scoring controls run against the scorer referenced by each reviewed task. The
worker checkpoints each completed control. For a file scorer, at least one
below-full-score control supplies every required output so it exercises the
content scoring script. Invalid fixtures or inconsistent expected scores
produce a typed issue for the affected question. Main can select
`recheck_scenarios` to keep those drafts for another independent check, or
`repair_scenarios` to redraft selected generated tasks. A rubric
model's configuration, request failure, or disagreement is recorded separately
with the affected task and control. Completed controls remain available to resume
under matching scoring settings.

Main receives program-derived counts of completed training/validation construction
attempts and diagnostics, with attempted and approved counts for each publication.
An expansion with no approved questions retains the existing data, phase and
valid measurements. Initial publication requires both training and validation.
When generated data outside a coverage plan cannot be published, Main can
explicitly rebuild the unpublished batch and the program records the discarded
draft digest.
Main also receives published category counts per partition, without validation
question text. An explicit delivery target such as 120 approved questions with at
least 8 per category can justify further construction; this differs from completing
one scoped construction attempt. These are decision inputs, not a guarantee that
every model will choose the right recovery or ending.

Builder receives the previous generated batch's questions, independent solutions and
review reasons on its next construction request. This closes the data-repair loop:
it can address the verifier's actual objection instead of inferring it from counts.
Detailed feedback stays with the data roles. Main and Analyst receive only counts
of allowlisted issues (reference error, ambiguity, unsupported content,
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

When an unusable model reply cannot be repaired, the job records the failure. Failed-job receipts retain known
usage and safe structural diagnostics: response length, JSON envelope type, parse
position, an allowlisted JSON syntax-error category, a local extraction failure
category when applicable, and a known finish reason.
The private `activity.jsonl` journal retains the received reply text before
parsing and the resulting diagnostics. It records conversation events at the
Agent level. For native Responses requests, the JSON parser receives only the
selected final assistant message. The journal's `native_response` event records
the ordered output item types and the selected message index. Search results are
recorded independently. Authorization headers and provider HTTP response
envelopes stay outside the journal. `json_error=extra_data` identifies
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
  "id": "q1", "family": "independent-family-1", "category": "distance",
  "sources": [], "evidence": "One-way distance is half the round-trip distance: 2.4 × 1500 ÷ 2 = 1800 m.",
  "turns": [{
    "prompt": "A pulse travels for 2.4 seconds round-trip at 1500 m/s. Give the one-way distance as a number in meters.",
    "scoring": {"kind": "numeric", "value": 1800, "absolute_tolerance": 0, "relative_tolerance": 0}
  }]
}
```

Choose a scoring rule that can check the answer required by the public question.
`exact` compares the answer to a list of literal alternatives, such as a single
choice letter. `numeric` compares a scalar number within the declared tolerances.
A question that requires both a number and a unit needs a rule that checks both.
Use a rubric when grading depends on criteria that require judgment.

For a group of tasks that needs Python scoring, Builder can declare each shared
scorer once in the top-level `scorers` map of its reply. Each entry maps an ID to
`{kind, code}`, where `kind` is `text` or `files`. Reuse an existing scorer by ID
and supply the parameters needed for each task. A text turn can use
`{"kind":"command","scorer":"quantity-meters","params":{"value":1800,"unit":"m","absolute_tolerance":0}}`.
The Python function is `score(answer, params) -> float`. A file task uses
`verifier: {scorer, reference}` and the function `score(workdir, reference)`.
Changing the code requires a new scorer ID. The shared definitions and per-task
parameters are part of the evaluation data. Authored or imported text records
can also carry an inline `score(answer)` script. The workflow takes checks for
inline scripts from Verifier's review as well.

Scorer code runs in an isolated evaluation environment. An existing benchmark
scorer can be adapted when its inputs, outputs, and runtime match the task.

For literal, numeric, and Python scoring rules, Verifier supplies
`scorer_tests` keyed by zero-based turn index. Each control contains an
`answer` and an expected `score`. Include correct answers, equivalent forms
allowed by the task, and representative wrong answers. When a format is required,
include a correct result written in a forbidden format. The evaluator runs these
controls through the same scorer used for measurement and compares scores. For a
task that requires meters and permits any decimal precision, a valid scorer
accepts `1800 m` and `1800.00 m` and rejects `1800 s` and bare `1800`.
Whether it accepts `1.8 km` follows the task's unit policy. A failed control
prevents publication of the affected task until the question, scoring rule, or
shared implementation passes review and calibration.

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
publication. Controls remain separate audit material. Imported references and
declared scoring ranges are preserved.

Uncertain judgments, structurally repaired judgments, and a deterministic sample of
normal judgments receive a fresh independent review without the first verdict. Set
`execution.judge_audit_fraction` in [0,1] before initialization (default 0.1). Review
uses the customization rubric scoring profile by default. Set a separate profile
in **Settings → Models → Customize Harness → Review model**, or set
`HG_CUSTOMIZATION_JUDGE_REVIEW_MODEL`, `HG_CUSTOMIZATION_JUDGE_REVIEW_BASE_URL`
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

Validation is development data. Data roles can see existing validation questions
when preparing or reviewing new tasks. Main, Improve and Analyst receive
aggregate validation feedback and category counts. New validation coverage starts
a new phase, with the then-current adopted version measured on the expanded set as
the new phase reference. Training additions alone do not switch phase. Cross-phase
raw scores are not a same-condition improvement.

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
python -m harnessgrad.cli customize workflow pause --run-dir /absolute/path/domain-run-001
```

`init` prepares the starting state without starting model work. `step`, `run --detach`
and `resume --detach` each advance the workflow once and return. That step can
submit a job, inspect an existing job, or update run state. Workers have their own
process identity and lock. Restarting the CLI can reconnect to a live job.
A queued job receives its first launch when execution can proceed. A failed
spawn or a worker exit before the start record produces a saved startup failure.
The receipt includes the original job, a path to its private `worker.log`, and
the exit code when observed. Main can request a new, linked attempt for ordinary
jobs. A failure to start Main's worker puts the workflow in `main_blocked`.
Resuming an unfinished run checks the recorded model profiles and the workflow
and scorer implementation. Console identifies the role whose pinned settings
changed. Credential rotation keeps the same model identity. A pending evaluation
or scorer-calibration job pins the execution implementation. Resume it with
that implementation. At an idle boundary before the first successful rubric
calibration or valid observation, resume can record an implementation correction.
Subsequent implementation changes require a new run. `resume --recovery-note`
supplies new evidence about external state to Main.
At an idle boundary before rubric scoring profiles are pinned, use `resume
--change-workflow-model` or **Switch workflow model and resume** in Console to
confirm the model configured for future workflow jobs. Answer-model settings
and previous evaluation evidence remain pinned to the run.

Console groups the current workflow stage, the controller status and available
actions at the top of a run. Active jobs show elapsed time when a worker start
time is available. Jobs with measurable progress show completed and total work.
A pause request stops new jobs. Active workers stop at a safe boundary after
saving completed work. Console shows when it is waiting for that checkpoint
and when the run is paused. Resume keeps saved work.

Run history can be searched by title or ID. Its status filter shows the count
for each status. Console uses the first usable line of the task brief when
naming a new run. Untitled records show a short ID in the list. Use the rename
button in a history row to edit its title in place. Use **Retry** if the list
could not be loaded.
The run history and progress polling read a compact published summary.
**Task input** previews the original description. Select **View full text**
to read and copy the entire input, including its Markdown text.

The run activity timeline shows when work starts, finishes or fails. It follows
scheduler jobs, model requests and tool use, evaluation, candidate decisions,
and packaging. The run overview shows the latest action and links to **Run process**.
**Key progress** groups activity by job. Expand a job to inspect its steps.
Switch to **All details** for individual events. Search loaded records by
keyword or task ID, or filter by the roles present and the recorded anomalies.
Loading older activity extends the records available to those filters.
**Load older activity** adds records without replacing the ones already visible.
**Jump to latest activity** appears when new events arrive while browsing older work.
Runs with no timeline still show their saved status and observations.
For an active request, the overview shows elapsed time. The timeline shows
recorded durations for completed actions. Web fetch activity identifies the
active network stage and reports received bytes when the server is sending a
response. Retry events identify the earlier job when there is one.
The timeline shows event types, times, progress and structured outcomes. Original
model replies, tool output, downloaded sources and task answers stay in private
run records.

**Run process** is the default tab. Frozen runs with recorded deliverables open
on **Deliverables**. The work area also shows candidate comparisons and the
training and validation question bank when available. The full plugin manifest
is included in the downloadable bundle.
For model configuration issues that can be addressed in Console, use **Open
model settings** in the error message.

The details view shows each reference's load status and sanitized failure reason,
with a file name or hostname when available. At an idle or parked construction
checkpoint, add reference text, a server file path, or a public HTTPS URL with
**Add reference** or `add-reference --run-dir DIR --path PATH` (also `--text`
or `--url`). A failed reference can be retried by its ID using **Retry reference**
or `retry-reference --run-dir DIR --id REFERENCE_ID`. Provide a replacement
when the reference has no saved snapshot. Select **Resume** when ready to continue.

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
partial coverage. If a worker exits after starting work and leaves no result,
Main receives an explicit interrupted operation. Previously completed observations
remain available.

When a candidate's formal validation or comparison fails and its job has stopped,
Main can choose `abandon_candidate`. The workflow records the attempt, validation
version and job reference in `abandoned_candidates`. It keeps the candidate snapshot,
private failure and partial trial receipts for inspection. The adopted version and
its existing measurements stay available. The failed attempt adds no comparison
or score, and Main can plan another candidate against the adopted version. Use
`retry` for a recoverable failure of the same candidate.

Artifacts live under the user-selected run directory:

- `state.json`: scheduler state, phase, decisions and development records.
  Includes the saved initial coverage plan, batch order and scenario checkpoints.
- `timeline.jsonl` holds append-only activity entries from the scheduler and
  workers for the Console timeline.
- `jobs/`: exact assigned inputs, worker progress/results and usage receipts.
  A job's private `activity.jsonl` records model and tool activity in order,
  including rubric calls made by assessment workers. It records tool results
  even when the rolling model context later drops them. Native search events
  link to the full evidence in `search-results/`. Builder jobs record acquired
  source IDs under `acquired-sources/` for later batches in the same planned
  construction phase and for retries. Individually saved drafts are in
  `drafts/` under their job directory.
- `source-snapshots/`: one receipt per successfully loaded declared reference.
  Each receipt holds the loaded source record, which may point to an archived original.
- `tool-environment/`: the per-run Python environment and private agent tool workspaces.
- `research-sources/`: originals and archive records for the run's downloaded and supplied artifacts. This path links to the run's archive when `HG_CUSTOMIZATION_DOWNLOAD_DIR` is configured.
- `versions/`: baseline and immutable candidate snapshots.
- `observations/`: complete task trial measurements with identities.
- `checkpoints/`: private actor results and scores for individual file steps, reused on resume.
- `grading/`: private rubric calibration judgments, controls and failed attempts.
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
bundle. The frozen adoption record identifies the required package content.
Repair can use an exact verified copy from a run pin, delivered ZIP, or approved
package store. The manifest can be reconstructed with those copies. Repair
reuses the frozen result without calling models or rerunning evaluation.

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
  purposes and preservation of original inputs.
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

Acceptance alpha applies to one comparison, not the probability
of any mistaken adoption across an adaptive search. A finite total termination bound
is not promised without a total execution limit. Main's prose remains separate from
authoritative program receipts; partial scored receipts are not a complete aggregate.
Further boundaries are described in the
[design limitations](domain-customization-design.md#limitations).
