# Domain customization workflow

`harnessgrad customize workflow` uses Pi sessions to develop and verify tasks,
review training failures, and improve a prepared Base Harness through plugin
changes. HarnessGrad runs the evaluations, decides adoption under the configured
rules, and packages the adopted plugins. See the
[workflow design](domain-customization-design.md) for module and role boundaries.

Give the workflow a goal, explicit rules, and several representative cases. For
a file task, include an example input and the required output. For instance, a
tide-processing brief can describe the quality flags to trust and the columns and
units to put in a result CSV. The workflow generates development tasks from these
examples and any supplied reference material. Its training tasks support
diagnosis. Its validation tasks compare Harness versions. Evaluate the final
result on external test data separately.

## Start a run

The host that runs the CLI or Console backend needs Python 3.12+, Git, Bubblewrap,
and a [Pi CLI installation](https://docs.pi.dev/latest/quickstart#1-install-pi).
Set `HG_CUSTOMIZATION_PI_BIN` to the absolute path of the executable, or make
`pi` available on the backend's `PATH`. This Pi runs the workflow's agents.
The selected Base Harness and its required runtime are used by the independent
evaluation executor.

```sh
python -m harnessgrad.cli customize workflow run \
  --config /absolute/path/task.json \
  --run-dir /absolute/path/outside-checkout/domain-run-001 \
  --env-file /absolute/path/HarnessGrad/.env
```

In Console, choose the installed Codex version next to the arrow, enter your
brief, and submit. Advanced settings accept reference materials, execution
settings, and optional task counts or validation share. A live Codex answer
model is checked through the selected installation before the Pi workflow
starts. This disposable preflight does not contribute to the run's score.

### Model settings

| Role | Configuration |
| --- | --- |
| Workflow agents | Set `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL`, and `HG_CUSTOMIZATION_API_KEY`. Pi uses Chat Completions by default. Set `HG_CUSTOMIZATION_PI_WIRE_API=openai-responses` for a compatible Responses endpoint. |
| Answer model | Configure the Base Harness to use its evaluation endpoint. Set all three `HG_CUSTOMIZATION_ACTOR_*` fields to provide the customization-specific live answer model. When all are unset, the evaluation uses the shared `HG_AGENT_*` profile. |
| Rubric scoring and arbitration | Use the workflow model by default. Set all three `HG_CUSTOMIZATION_JUDGE_*` fields to use a separate model for both. A separate arbitration request uses the builder's instructions to resolve only disputed criteria. |
| Rubric review | Uses the scoring profile by default. Set all three `HG_CUSTOMIZATION_JUDGE_REVIEW_*` fields to use a distinct review model. |

For server profiles, Console reads the root `.env` of its checkout by default.
An absolute `HG_CONSOLE_DOMAIN_ENV_FILE` selects another file. A saved Console
profile takes precedence for its role. To edit or test profiles, open
**Settings → Models → Customize Harness**. For a custom workflow model profile,
select Chat Completions or Responses in that form. The answer-model test uses a
prepared Codex installation. The workflow model test uses the selected Pi protocol.
Scoring, review, and arbitration use Chat Completions. Once a rubric is
calibrated or used in evaluation, its model, endpoint, and scoring parameters
must stay fixed to resume the same run. API keys can be rotated for the same
profiles.

A custom profile saved in Console uses its own endpoint, model, API key and, for
the workflow model, protocol.
The server profile's `THINKING`, `RESPONSE_FORMAT` and `REASONING_EFFORT`
settings do not carry over. Console does not copy server environment credentials
into saved settings and redacts both server and active profile credentials from
run record text.

The CLI reads the environment of its process and the file selected by
`--env-file`. The Pi model proxy keeps provider credentials on the host.
The run records the selected version and model routing independently of the
Base Harness.

### Example configuration

```json
{
  "schema": "harnessgrad.domain.v1",
  "goal": "Normalize tide readings to the station datum. Case: with a measured height of 2.1 m and a correction of -0.4 m, report 1.7 m.",
  "task_brief_source": true,
  "harness": "/absolute/path/to/prepared-base-harness",
  "sources": [{"id": "tide-guide", "path": "/absolute/path/to/guide.md"}],
  "protocol": {
    "description": "Report the corrected value and its unit.",
    "external_knowledge": false,
    "network": "none",
    "aggregation": "mean_task_score",
    "turn_aggregation": "mean"
  },
  "data": {},
  "execution": {
    "request_timeout_s": 600,
    "actor_timeout_s": 300,
    "verify_timeout_s": 30,
    "trials": 1
  },
  "acceptance": {"alpha": 0.05, "min_gain": 0.0}
}
```

`task_brief_source` makes the brief citeable as `task-brief`. It remains available
to the workflow agents as the user's instructions. `protocol.external_knowledge`
and `protocol.network` govern evaluated Harnesses. Workflow agents use the
separately scoped research tools described below.

`execution.request_timeout_s` bounds a model or research request as applied by
its service. `execution.actor_timeout_s` and `execution.verify_timeout_s` govern
answering and scoring execution. `execution.trials` sets the number of repetitions
for each measured task. The numeric values shown above are an example.

## Responsibilities and execution

The main Agent requests work through tools. HarnessGrad assigns each request a
durable job record, checks permissions and dependencies, and saves the result.
The main Agent decides what to try, change, or retry using those results.

| Role | Work |
| --- | --- |
| Main | Plans the run, requests work, and decides when to propose finishing. |
| Question writing | Plans coverage and difficulty, gathers evidence, and submits task drafts and scoring rules. |
| Independent review | Reviews the task and its evidence, supplies controls for scoring checks, and can request a separate answer-only trial. |
| Improvement | Diagnoses training failures and submits a specific plugin change to evaluate. |
| Finish review | Checks the proposed delivery against the goal, rules, comparison history and adopted Harness. |

Each role has an isolated Pi process and a private workspace. Pi handles
ordinary file operations, local commands, model requests, and conversation
state. Host tools handle versioned submissions, research, and evaluation.
The improvement Agent receives training feedback and aggregate validation
results. Its readable references are user-provided materials and sources
used by published training cases, excluding material associated with
validation or unpublished drafts. It can also fetch public materials for
its own job. If a training response contains sensitive text, its score and status
remain available while the original response, trace, and judgment are withheld
from the Agent. The measured Harness receives the public task and declared
inputs. Private scoring and evaluation artifacts stay outside its workspace.

When a prepared tool environment exists, Pi runs its Python interpreter and
packages under `/hg/python`. The sandbox includes Python console commands from
that environment. Scripts should use `python` on the role's `PATH`.

### Research development sources on the web

References accept inline text, a server file path, or a public HTTPS URL.
Before the main Agent starts, the controller loads the initial references in
parallel and records each outcome. The first writing session can read every
successful source and see which references failed.

In Console, choose **Settings → Network → Search service**. For CLI runs, set
`HG_CUSTOMIZATION_SEARCH_PROVIDER`. The choice applies to the construction and
improvement Agents. It leaves the evaluated Harness's network policy unchanged.

#### Search through the workflow model

Choose **Use workflow model search**, or set `HG_CUSTOMIZATION_SEARCH_PROVIDER=native`.
Configure the workflow model with its provider's official endpoint, a model from
that provider, and a protocol supported for native search. The Pi gateway enables
search in the same model request the Agent uses for its work. This mode uses the
workflow model's API key.

The first-party integrations cover supported routes for OpenAI GPT, DeepSeek,
Qwen, Kimi, GLM, Tencent Hunyuan, Xiaomi MiMo and Ant Ling. Availability depends on
the specific endpoint, model, protocol, and account access. Relay and third-party
model routes are outside this mode.
MiMo users must first activate the [Web Search Plugin](https://mimo.mi.com/docs/en-US/quick-start/usage-guide/text-generation/tool-calling/web-search)
in their MiMo account.

To check the configured route, use **Test web search** next to **Test model**
under **Settings → Models → Customize Harness**. Each test has a separate
result. The web search test sends a small live request with a local function
declaration to check that both tools are accepted together. It may incur a
charge. Saving settings and run preflight do not run this test.

When the provider reports a search, run activity shows its recorded actions and
available sources. Agents can also read their own job's recorded sources through
`read_native_search`. When an Agent needs to cite a source in a task, it opens
and archives the source with `fetch_source` so verification can inspect the same
material.

#### Standalone search services

Choose one of the services below to give the construction and improvement Agents
the `search_web` tool. It uses the selected service independently of the workflow
model and returns the ranked links, excerpts, and metadata the service supplies.
The Agent decides what to open and archive with `fetch_source`.

| Provider setting | Search service | Configuration |
| --- | --- | --- |
| `searxng` | [SearXNG](https://docs.searxng.org/dev/search_api.html) | `HG_CUSTOMIZATION_SEARCH_URL` points to an instance or `/search` endpoint that serves JSON. Set `HG_CUSTOMIZATION_SEARCH_API_KEY` if it expects a bearer token. |
| `tavily` | [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Tavily API key. |
| `brave` | [Brave Search API (Web Search)](https://api-dashboard.search.brave.com/documentation/services/web-search) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Brave Search API subscription token. |
| `brave-context` | [Brave LLM Context](https://api-dashboard.search.brave.com/documentation/services/llm-context) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Brave Search API key with LLM Context access. The tool returns relevant passages grouped by source URL, along with available source metadata. |
| `zhipu` | [智谱网络搜索 (Web Search API)](https://docs.bigmodel.cn/api-reference/工具-api/网络搜索) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a BigModel API key. Use `HG_CUSTOMIZATION_SEARCH_ENGINE` to choose Search-Std (`search_std`, default), Search-Pro (`search_pro`), Search-Pro-Sogou (`search_pro_sogou`), or Search-Pro-Quark (`search_pro_quark`). |
| `deepseek` | [DeepSeek Search API](https://api-docs.deepseek.com/guides/search/) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a DeepSeek API key. |
| `aliyun` | [阿里云 OpenSearch 联网搜索](https://help.aliyun.com/zh/open-search/ai-search-open-platform/web-search) | Set `HG_CUSTOMIZATION_SEARCH_URL` to the official OpenSearch workspace endpoint, `HG_CUSTOMIZATION_SEARCH_WORKSPACE` to the workspace name (blank uses `default`), and `HG_CUSTOMIZATION_SEARCH_API_KEY` to its API key. |
| `tencent` | [腾讯云元宝搜索](https://cloud.tencent.com/document/product/1806/130615) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Yuanbao Search API key. |
| `kimi` | Kimi 联网搜索 [Basic](https://platform.kimi.com/docs/api/tools-search) / [Pro](https://platform.kimi.com/docs/api/tools-search-pro) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Moonshot API key. Use `HG_CUSTOMIZATION_SEARCH_ENGINE=basic` (default) or `pro`. |
| `minimax` | [MiniMax M Plan 网络搜索](https://platform.minimax.cn/docs/m-plan/mcp-guide) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to an M Plan subscription key. Use `HG_CUSTOMIZATION_SEARCH_ENGINE=cn` (default) or `global` to match the key's region. HarnessGrad calls the search endpoint used by the [MiniMax SDK](https://github.com/MiniMax-AI/cli/blob/main/SDK.md#search). |
| `stepfun` | [阶跃星辰网页搜索](https://platform.stepfun.com/docs/zh/api-reference/search/search) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a StepFun Open Platform API key. |
| `doubao-custom` | [豆包搜索 Custom 版](https://docs.volcengine.com/docs/networked-search/networked-search?lang=zh) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Doubao Search API key with Custom access. |
| `doubao-global` | [豆包搜索 Global 版](https://docs.volcengine.com/docs/networked-search/doubao-search-global-edition?lang=zh) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to the pay-as-you-go Doubao Search API key for Global access. |
| `baidu` | [百度搜索](https://cloud.baidu.com/doc/qianfan-api/s/wmwbk70bv) | Set `HG_CUSTOMIZATION_SEARCH_API_KEY` to a Baidu Qianfan API key. Use `HG_CUSTOMIZATION_SEARCH_ENGINE=standard` (default), `turbo`, or `pro` to choose the search edition. |
| `disabled` | Search disabled | A URL can still be opened with `fetch_source`. |

A blank provider uses SearXNG if a search URL is set. Console runs use settings
saved in Console or inherit the server configuration. For standalone search,
**Configured** means the required fields are present. Settings and run preflight
do not call the search service. Previously saved results retain their provider
identity when settings change.

`search_web` and `fetch_source` wait up to 5 seconds by default. A job that
finishes within that time returns its result directly. Otherwise the Agent
gets a job ID and the work continues in the background. The Agent can set
`wait_s` to a different duration or use `wait_s=0` to return immediately.
With `HG_CUSTOMIZATION_WEB_PROXY`
configured, the Agent may choose that proxy for a specific request. The default
route is direct. `HG_CUSTOMIZATION_DOWNLOAD_DIR` can set an absolute download
root. Each run uses its own area within that root.

## Data and scorer adapter

### Initial coverage planning

Use `"data": {}` to let the workflow decide the number and distribution of
development tasks. `data.questions` and `data.validation_fraction` can express
user-specified constraints. A task's `family` groups variations of the same
scenario so they stay in the same training or validation split. The workflow
builds both splits from the brief and references.

### Executable development tasks

Tasks compile to the evaluation executor's file submission interface. Simple
text questions submit `answer.txt`, with the runtime providing the submission
instruction. More general file tasks can stage declared source files and ask
for specific outputs. A multi-turn task keeps the same execution contract
and explicit prior-answer inputs. See the
[evaluation interface](../INTERFACE.md#24-what-a-task-is-an-environment-and-a-verifier).

### Executable records

A draft has an ID, category, family, and any relevant source IDs. Plain
question records declare `turns`, each with a `prompt` and a scoring rule.
An explicit file task declares a goal, inputs, outputs, and verifier under
`case`. Include the facts or data needed to solve the task. When the output
format needs an example, use a separate miniature problem with its own
answer.

The reviewer assesses the prompt, expected answer, supporting evidence, and
scoring criteria. For a text question, the reviewer provides example answers
with expected scores. For a file task, the reviewer provides sample submissions
and expected scores. HarnessGrad executes these controls before the task is
published. Exact, numeric, command, and rubric scoring remain part of the
execution contract. Rubric controls use the pinned grading profile when needed.

When a case needs revision, the next writing session receives the original
draft, review and failed scoring checks in `/inputs/revisions.json`. It can
also call `read_draft` with the case ID. The writer submits the corrected
draft under the same ID and purpose for a fresh review.

To share scoring logic, the writer calls `register_scorer` with a name, a
workspace script and its kind (`text` or `files`). Cases refer to that name and
provide their own parameters or reference. A name identifies one immutable
script within the run. Register changed code under a new name. The reviewer
and the published cases receive the versions used by their assigned tasks.

## Candidate generation

The improvement Agent can search the local and official plugin catalogue,
check out a plugin to its workspace, and submit an installation, removal, or
new version. Draft packages acquire a fixed reference before assembly. The
candidate module assembles the selected changes against the adopted Harness.
See the [plugin library and authoring guide](harness-plugins.md).

HarnessGrad compares the candidate and adopted version on the same validation
tasks with the same scoring rules, answer model, and repetitions. The adoption
rule uses the configured minimum gain, family-level significance criterion,
and any category floors. Changes to validation publish a new validation
version and require matching measurements for that version. Evaluation
receipts identify the exact versions and scoring settings used.

## Inspect a run in Console

Open **Customize Harness → Domain workflow**, then select a run from
**Run history**, which lists runs managed by the Pi workflow. The overview
shows current progress. **Run configuration**
shows recorded Harness versions, model names, and execution settings. The usage
view summarizes recorded Pi operations by role. Token totals cover replies
with reported usage and exclude independent answer and scoring requests.
Parallel operations can overlap in time.

| Tab | What to inspect |
| --- | --- |
| Run process | Switch between key progress and all details. Follow assignments, decisions, and their related jobs. Where recorded, review public Agent replies and tool or command results with sensitive values removed. |
| Sources | Check search queries and results, fetch attempts, saved text previews, and links to cases that cite the source. |
| Questions | Review the coverage and difficulty plan where recorded. Open individual drafts, published cases, scoring checks, and saved revisions. |
| Evaluations | Inspect training runs and validation comparisons, including measurement settings, adoption decisions, and available per-case submissions and scores. |
| Plugin changes | Trace a candidate from its training evidence and proposed changes to recorded file changes and the validation decision. |
| Deliverables | Review the reason for stopping, any independent finish review, unresolved issues, and the installation plan. Download the plugin bundle when it is ready. |

Select a record to open its read-only details alongside the list. Links in the
panel open related records, such as a case's source or a candidate's validation
result. Use **Back** to return to the previous record or **Close details** to
hide the panel. An open question keeps its current version. When a newer draft
is saved, the panel offers a link to open it. The timeline keeps updating
while a detail is open. At the top it follows new activity. When browsing older
activity, use **Jump to latest activity** to follow again.
The timeline search covers loaded entries. The sources, questions, evaluations,
and plugin change lists search record names and summaries across the run and
keep their filters while paging. The sources list also includes user references.
Use its toolbar to add a reference or resolve a failed reference.
If a retry or replacement fails, the dialog shows the error and keeps the
entered details. Loading an earlier activity page can be retried from the
bottom of the timeline.
Only records saved by the run are available. Opening a record uses existing
evidence and makes no model or evaluation requests.

These views are for Console operators and can include task and evaluation
evidence. The record views omit raw Pi session files, internal prompts, and
model reasoning. Console filters credentials and host paths from record text.
The records do not expand what workflow Agents can access.

## Inspect and recover

```sh
harnessgrad customize workflow status --run-dir /absolute/path/domain-run-001
harnessgrad customize workflow pause --run-dir /absolute/path/domain-run-001
harnessgrad customize workflow resume --run-dir /absolute/path/domain-run-001 \
  --env-file /absolute/path/HarnessGrad/.env
```

`init` reserves a run and prepares its baseline without calling a model.
`run` and `resume` keep a controller attached until the run pauses, finishes,
or needs help. Console runs the controller in the background. To pause a CLI
run, use the pause command from another terminal. Pi conversation files and
ordinary draft files let agents continue the same task. Published questions,
measurements, and candidate receipts record completed work independently of
those sessions.

Use `resume --recovery-note` to supply new evidence to the main Agent. During a
pause, `add-reference` and `retry-reference` load the requested reference and
record its outcome before returning. The main workflow stays paused. Give a
replacement a new ID if a published case already relies on the original.
On resume each interrupted Pi session receives a summary that includes
outstanding work and previously unreported results. Console shows the state
of each reference, current activity, and measurement progress. Paused jobs
return to the queue. If a run finishes before a pause takes effect, its final
status is preserved.
An explicit `resume --change-workflow-model` or Console model-switch
confirmation can change the workflow model while retaining the pinned evaluation
profiles.

Existing run reports and frozen plugin bundles remain inspectable through run
history. To run the Pi workflow against a previously used brief, create a new
run with that brief.

### Reinstall a frozen delivery

The final report identifies the adopted version, validation score, and any
unresolved gaps. HarnessGrad checks for complete comparable results and
settled candidates before publishing the delivery. If the target is unmet or
unspecified, independent review evaluates the main Agent's reason for
finishing.

Use **Download plugin bundle** in Console. The bundle includes a plugin lock
manifest and the required packages. See
[how to reinstall a domain plugin bundle](harness-plugins.md#reinstall-a-domain-plugin-bundle).
**Retry packaging** or `harnessgrad customize workflow resume --run-dir ...` repairs
an eligible frozen delivery from the recorded versions without reevaluating them.
