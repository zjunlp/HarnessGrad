# Harness customization

Pi runs the customization session. Choose **Codex, Pi, OpenCode or DeepSeek Harness** separately as the answering harness and pick an installed version. The session can investigate a task, run trials, combine project components and select a version for independent checks. It can also keep the original harness or ask for missing information. Console shows decisions, answers, delivered files and the project ZIP.

| What you want to do | Guides |
| --- | --- |
| Start a project | [Run locally](#run-locally), [deployment checks](DEPLOYMENT.md), [CLI and headless service](CLI.md) |
| Configure the planner | [Pi model, search, recovery and request limits](PLANNER.md) |
| Follow a run | [Console activity, versions and evidence](PROCESS.md), [questions and changes](RECOVERY.md#messages-and-revisions) |
| Define tasks | [Trial and acceptance process](#what-a-run-means), [file inputs and outputs](FILE-TASKS.md), [local service operations](FILE-TASKS.md#local-service-operations), [scoring](SCORING.md) |
| Integrate another environment | [Compose and register task environments](ENVIRONMENTS.md), [Git](REPOSITORY-COMPONENT.md), [web](WEB-COMPONENT.md), [simulation](SIMULATION-COMPONENT.md), [tools and dependencies](RUNTIME-COMPONENT.md) |
| Find or create plugins | [Catalog and publishing](CATALOG.md), [discovery and dependencies](LIBRARY.md), [authoring components](SCRIPTS.md) |
| Give the agent more context | [Methods and memory](MEMORY.md), [research and offline analysis](RESEARCH.md) |
| Assess the result | [Failure diagnosis](DIAGNOSIS.md), [component comparisons](CONTRASTS.md), [acceptance evidence](EVIDENCE.md) |
| Use a project | [Installation, smoke checks and removal](DELIVERY.md) |
| Manage the service | [Queue](QUEUE.md), [recovery](RECOVERY.md), [backup and restore](BACKUP.md) |

Console can combine a written reply, files and an isolated local service in one attempt. Choose direct operations or a [Chromium page](BROWSER.md) for the service. The service records each successful action, so placing an order fails the task even with a correct CSV. Select a registered task environment to combine a writable repository, read-only tools, an interactive website, an authenticated service and a simulator within one answer. Trials and private checks can select different environments. The operator supplies the allowed resources.

Run the commands in these guides from the [repository root](../../) unless a different directory is specified.

**Upgrading an existing service?** Stop the service and create an [offline backup](BACKUP.md) before starting the new version. Opening the run database upgrades it to [schema 8](RECOVERY.md#schema-upgrades). The [method database](MEMORY.md) upgrades to version 5 and withdraws global sharing and external script permissions. Choose each recipient project explicitly. Older versions cannot open the upgraded database.

## Run locally

Use a Linux host with unprivileged user namespaces, Bubblewrap, a working Console Python environment, Node.js 26 and pnpm 12. Example versions are Node.js 26.15.0, pnpm 12.29.0, the Pi 1.10.0 npm SDK for customization, and native Pi 1.10.0, OpenCode 2.5.1, Codex CLI 0.178.0 or DeepSeek Harness 0.3.0-rc.3 for answering. Keep the Codex vendor directory intact when using Codex. The isolated runner expects the Linux layout with `/usr/lib`, `/usr/lib64` and common utilities under `/usr/bin`.

**Planner.** Install `@earendil-works/pi-coding-agent@1.10.0` with npm and set `HG_CUSTOMIZATION_PI_BIN` to its executable. The planner loads this SDK for every project, including those that use Pi itself for answering.

**Answering harness.** Choose at least one verified CLI. The service discovers verified fixed runtimes in the [shared installation store](../getting-started.md#install-and-check-base-harnesses), including those already installed for experiments. To add one with the [HarnessGrad CLI](../getting-started.md#install-the-platform), run the command in the corresponding row.

| Answering harness | Install the runtime alone | Answer model protocol |
| --- | --- | --- |
| Pi | `harnessgrad harness install pi --runtime-only` | Streaming Chat Completions |
| OpenCode v2 on Linux x86-64 | `harnessgrad harness install opencode --runtime-only` | Streaming Chat Completions |
| Codex | `harnessgrad harness install codex --runtime-only` | Streaming Responses |
| [DeepSeek Harness](DEEPSEEK_HARNESS.md) 0.3.0-rc.3 on Linux x86-64 | `harnessgrad harness install deepseek-harness --version 0.3.0-rc.3 --runtime-only` | Streaming Chat Completions (default) or Responses |

Use `harnessgrad harness list --available` to find a release and append `--version` to the install command to pin it. For example, `harnessgrad harness install opencode --version 2.5.1 --runtime-only` installs OpenCode 2.5.1. Each runtime must pass the service's isolated version probe. Editable source installations, the planner's Pi npm SDK and an OpenCode npm installation do not register an answering runtime.

After moving a compatible schema 2 installation, set the store path below and rerun the deployment check. Customization reads the native CLI directly. Console experiments also need a local adapter. A fresh `--runtime-only` installation has no saved adapter template. Install the same version normally to prepare one before [moving an experiment installation](../getting-started.md#rebuild-an-experiment-adapter-offline).

Set deployment paths and optional defaults through your process manager or local shell. The Node.js process reads its launch environment. To load a local file explicitly, start it with `node --env-file=.env customization/src/main.ts 4460`. Console and CLI runs on the same service share this configuration.

| Variable | Purpose |
|---|---|
| `HG_CUSTOMIZATION_PI_BIN` | Absolute path to the planner's Pi 1.10.0 npm executable, e.g. the npm prefix's `node_modules/.bin/pi` |
| `HG_CODEX_BIN` | Optional preferred Codex installation. Set the absolute path to the native Linux executable under `vendor/<target>/bin/codex` |
| `HG_HARNESS_INSTALL_ROOT` | Optional absolute path to the shared store. If unset or empty, the service checks the legacy `HG_CONSOLE_HARNESS_INSTALL_ROOT`, then `${XDG_DATA_HOME:-$HOME/.local/share}/harnessgrad/base-harnesses`. If you passed `--install-root`, use that same root here. The printed runtime directory is inside the store. |
| `HG_CUSTOMIZATION_CATALOG_DIR` | Optional trusted [catalog](CATALOG.md) directory. A clean installation includes no business components. For examples, set this to `"$PWD/customization/examples/catalog"` from the repository root. |
| `HG_CUSTOMIZATION_SKILLNET_URL` | Optional SkillNet HTTPS API base, without `/v1/search`. The published HTTP endpoint is available only through an explicit manual Console search. See [external sources](LIBRARY.md#发现第三方插件). |
| `HG_CUSTOMIZATION_SKILL_PACKAGES` | Optional absolute path to a dedicated, trusted directory of dependencies for answering plugins. See [library and runtime checks](LIBRARY.md). |
| `HG_BWRAP_BIN` | Optional absolute path to Bubblewrap. Pi, OpenCode and DeepSeek Harness use this path first, then the launcher bundled with the preferred or discovered Codex installation, then `/usr/bin/bwrap` on a host without Codex. An invalid explicit path fails the probe. [Check support for Python isolation](DEPLOYMENT.md#configure-the-host). |
| `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL`, `HG_CUSTOMIZATION_API_KEY` | Pi uses the configured customization model for planning, review and model-based grading. |
| `HG_CUSTOMIZATION_THINKING_LEVEL` | Requested thinking level for all customization model calls, including grading and independent review. Defaults to `default`. |
| `HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL` | Independent setting for the answering model. Applies to original, candidate, comparison and reinstallation trials. Defaults to `default`. |
| `HG_CUSTOMIZATION_PI_WIRE_API` | Use `openai-completions` (default) or `openai-responses` for customization and review sessions. This setting has no effect on the answering harness. |
| `HG_CUSTOMIZATION_PI_CONTEXT_WINDOW`, `HG_CUSTOMIZATION_PI_MAX_TOKENS` | Optional token limits for the [planner SDK](PLANNER.md). |
| `HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API` | Default protocol for DeepSeek Harness. Set to `openai-completions` or `openai-responses`. |
| `HG_CUSTOMIZATION_ACTOR_MODEL`, `HG_CUSTOMIZATION_ACTOR_BASE_URL`, `HG_CUSTOMIZATION_ACTOR_API_KEY` | Use the same answer model for the original and customized versions. Match its endpoint to the protocol in the table above. The official GLM service's `/api/paas/v4` root maps to `/api/v1/responses` when using Responses. |
| `HG_CUSTOMIZATION_PYTHON` | Python executable for Console. Defaults to `python3`. |
| `HG_CUSTOMIZATION_DIR` | Private state directory, owned by the service account with permissions 0700. Defaults to `~/.local/share/harnessgrad/customization`. Use a local filesystem that supports SQLite WAL. |
| `HG_CUSTOMIZATION_CONCURRENCY` | Optional positive limit shared by runs and manual regrades. Runs queue when full. Regrades require a free slot. |
| `HG_CUSTOMIZATION_TIMEOUT_SECONDS` | Optional time budget for each start, explicit resume or manual regrade. Includes model calls, trials, verification and installation. No overall deadline by default. Console shows [time remaining and queue time](RECOVERY.md#waiting-for-a-slot) separately. |
| `HG_CUSTOMIZATION_RESEARCH` | By default Pi can query Crossref and download public HTTPS sources over IPv4. Set to `off` to disable network research. The [research guide](RESEARCH.md) covers `HG_CUSTOMIZATION_DOWNLOAD_BYTES`. |
| `HG_CUSTOMIZATION_WEB_PROXY` | Optional HTTP(S) proxy origin for public downloads. The agent chooses direct or proxied access per download. |
| `HG_CUSTOMIZATION_SEARCH_PROVIDER` | Choose a [standalone API or model-native search](RESEARCH.md#selecting-web-search). Inspect the selection in Console under **Web search** or with `status` in the CLI. |
| `HG_CUSTOMIZATION_ANALYSIS_PYTHON`, `HG_CUSTOMIZATION_ANALYSIS_PACKAGES` | Optional read-only analysis interpreter and installed wheels. See the [scientific profile](RESEARCH.md#preparing-a-scientific-python-environment). |
| `HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB`, `HG_CUSTOMIZATION_ANALYSIS_SCRATCH_MIB` | Address space and scratch space for each isolated Python analysis. Defaults are 256 MiB and 64 MiB. |
| `HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS`, `HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES` | Optional single analysis deadline and combined stdout and stderr limit. Defaults are the remaining workflow time and Node’s binary stream high-water mark. |
| `HG_CONSOLE_RUNS` | Optional existing directory for the experiment browser. Otherwise the launcher provides an empty directory under the customization state directory. |

```sh
pnpm --dir customization install --frozen-lockfile --ignore-scripts
node customization/src/main.ts 4460
```

The launcher starts the local Console and connects it to the TypeScript service over a private Unix socket. Open [Customize Harness](http://127.0.0.1:4460/domain.html). Starting only `console/server.py` leaves the customization service unavailable. After editing the frontend, rebuild the checked-in assets in `console/frontend` with `npm ci` and `npm run build`.

Choose the answering harness and version when starting a run. From another terminal, use `node customization/src/cli.ts status` to see the service's choices. For example, pass `--harness pi --version 1.10.0` or `--harness opencode --version 2.5.1` to [`start`](CLI.md) if that version is available. The same selection applies to trials, acceptance and [delivery checks](DELIVERY.md).

## Discover plugins

Open [Plugin library → Discover plugins](http://127.0.0.1:4460/plugins.html?discover=1). Search by public keyword or paste a GitHub URL. Select components to inspect and import as drafts. **Plugin sources** controls which directories and marketplaces can be queried. The customization agent can independently inspect and try eligible versions in its own run. Agent imports never publish a library entry. See [sources, eligibility and recovery](LIBRARY.md#发现第三方插件).

## Configure models and network

Open [Customization settings](http://127.0.0.1:4460/domain.html?settings=1) through **Settings → Customize Harness** or **Models & network** in the composer. Each tab can be restored to the service startup values. Save applies the edited tabs together. Active or queued runs must finish or pause before saving. A stale tab must reload the settings before saving.

- The customization model uses the selected Chat Completions or Responses protocol. In the answer model settings, select Pi or OpenCode to test Chat Completions, or Codex to test Responses. DeepSeek Harness lets you choose either protocol. Save the default in settings or override it for one run. This checks the model endpoint. Use the [deployment check](DEPLOYMENT.md) to check the local installation.
- **Test** sends a small request with the current draft. It can incur charges. Testing a model requires a complete streamed function call. No function executes. With Pi configured, the [planner test](PLANNER.md) builds the payload through the installed SDK. Testing search uses the selected search API or checks for native search activity in a model response. No task content goes into these probes. Testing does not save changes or guarantee that an entire harness run will succeed.
- **Model-native search** can be tried through a relay with a known model and protocol. **Unverified** lets you run directly or test the exact configuration first. [Search states and examples](RESEARCH.md#model-native-search)
- **Network & proxy** controls online research. Turning off web search alone leaves public downloads and literature lookup available. The proxy field checks syntax only. A blank value selects direct access. Model calls and independent search APIs keep their own connections.
- Saved overrides live in `HG_CUSTOMIZATION_DIR/settings.json` (owner only, `0600`). The service stores explicitly entered keys in plaintext in this file, keeps inherited keys in the launch environment and returns only key presence to the browser. Changing service addresses requires providing the appropriate key. A service restart reapplies the overrides. The [backup](BACKUP.md) excludes this file.

### Thinking levels

Choose **Thinking level** separately under **Customization model** and **Answer model**. The menu uses the model name and the selected protocol. The answer model has one saved setting. The harness selected in the settings dialog determines the test protocol. Starting a run checks that setting against the harness actually selected for the run.

- `default` leaves the choice to the provider or native client. An empty environment variable selects `default`. To require high thinking on a supported model, set `high` explicitly.
- `off` requests that thinking be disabled. `on` requests thinking for a model with a simple switch. Models with adjustable effort expose the applicable subset of `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. An unrecognized model only offers `default`.
- For example, `gpt-6.2-sol` offers `low`, `medium`, `high`, `xhigh` and `max`. For `glm-5.3-flash`, choose `high` or `max` on Codex. The Chat Completions route also offers `low`. See the [model and protocol table](../../customization/src/thinking.ts), [OpenAI reasoning guide](https://developers.openai.com/api/docs/guides/reasoning), [GLM Chat Completions](https://docs.bigmodel.cn/api-reference/模型-api/对话补全) and [GLM Responses](https://docs.bigmodel.cn/cn/guide/develop/responses/introduction).
- **Test model** and native search tests send the selected setting. A successful response cannot establish how much reasoning the provider performed or whether a relay honored the setting. Run details record the requested levels. Choose explicit levels when you need to reproduce a comparison across changes to provider defaults.

The settings API stores protocol defaults in `actor.wireApis`, keyed by harness ID. A run records the selected `actorWireApi`. Changing protocols requires a fresh comparison. The settings API accepts `planner.thinkingLevel` and `actor.thinkingLevel` in their respective model sections. Each saved section overrides its startup configuration until restored. Run and status responses expose `plannerThinkingLevel` and `actorThinkingLevel`.

Treat the Console as a trusted single-user interface. Anyone able to use this service can configure it and make billable calls. Keep it private.

## Choosing components

The sidebar and command palette open the [plugin library](http://127.0.0.1:4460/plugins.html) for customization. Browse files and notices, or choose **Import & manage** to inspect a source, check dependencies, import drafts and publish reviewed versions. Pick a run to include components shared with that project. The [standalone package browser](http://127.0.0.1:4460/plugins.html?library=standalone) shows the packages used by the [standalone plugin CLI](../harness-plugins.md).

Open **Available components** below the prompt to filter the catalog by type. The answering harness determines which components the agent can use. The agent can select a published version, adapt it or create a component for the task. Console shows the version, entry file, dependencies and observed use. Use **Compare without this component** for a separate check when no other component requires it.

| Component | What changes in the project | Answering harness |
| --- | --- | --- |
| Skill (`skill`) | Task-specific procedure, optionally with Python helpers or imported Node.js helpers | Codex, Pi, OpenCode, DeepSeek Harness |
| Shared tool (`tool`) | A Python command other components can depend on | Codex, Pi, OpenCode, DeepSeek Harness |
| Project instruction (`instruction`) | A standing rule loaded from the project's `AGENTS.md` at startup | Codex, Pi, OpenCode, DeepSeek Harness |
| Reference (`reference`) | A read-only lookup file under `references/` | Codex, Pi, OpenCode, DeepSeek Harness |
| Template (`template`) | A reusable output layout under `assets/` | Codex, Pi, OpenCode, DeepSeek Harness |
| Local MCP server (`mcp`) | A Python stdio service called through the selected CLI's native MCP client | Codex, Pi, OpenCode, DeepSeek Harness |

For example, a project rule can preserve the leading zeros of a station ID while the [UTC service](CATALOG.md#try-the-examples) converts timestamps. The same [local MCP component](SCRIPTS.md#local-mcp-services) can serve all four harnesses when `runtime.harness` is omitted. Each run packages the configuration for its selected CLI. Review the scripts and [project settings](DELIVERY.md#安装本地-mcp-服务) before granting project access. Remote services and arbitrary upstream launch commands are unsupported.

## What a run means

1. Describe the reusable behavior. A public trial, reference text and separate acceptance checks are optional. Paste text or import UTF-8 TXT, Markdown or CSV into the reference field. The reference can be incorporated into delivered files. Keep anything that must stay out of the plugin in the separate acceptance fields.
2. The main Pi session decides when to request missing rules, consult the component library, recall project results, read shared methods, look up literature, retrieve original documents or analyze saved files with isolated Python. You can also [send messages during a run](RECOVERY.md#messages-and-revisions). A progress question keeps the same version. A requirements change or a reply to a pending clarification creates a linked revision. If previous expectations may conflict, review them before proceeding.
3. The agent can draft a component before requesting a public trial. In `specified` or `trial` mode it can explicitly prepare the task with `baseline=false` and test only the candidate. A repair or a comparison needs a measured starting version. Separate Pi sessions supply missing inputs or expectations and review generated cases. In specified mode the service executes user-supplied exact answers and file checks directly. The starting harness uses the selected baseline or a fresh project. A disputed user-supplied trial with an explicit expected result can still run. Its review warning prevents automatic recommendation.
4. [Trial diagnostics and independent implementation review](DIAGNOSIS.md) separate observations, predictions and counterexamples. The agent can revise components, add a targeted trial or retain the original. A [controlled comparison](CONTRASTS.md) can remove several components together or swap catalog versions. Each new answer runs in a fresh project. The service can reuse completed public results for identical combinations. Required cases must be measured. Console lists unmeasured supplemental probes separately.
5. For additional generated cases the input writer receives earlier daily requests, the intended variation and any correction hint. The evaluator receives the fixed input and business requirements and cannot edit the input. A separate reviewer checks the evidence, task wording, information provided to the actor, difference from previous cases, expected answer and format. The initial trial may be generated from the requirements when no example is supplied. Model review can miss mistakes. Check which rules actually appeared in the task.
6. Select the acceptance goal in Console or set `policy` on the request. The service uses the same answering model and harness version on both sides. As a baseline you can choose a reinstalled delivery for the same project, harness and version. Keeping that baseline preserves its existing ZIP.
7. A [scoring plan](SCORING.md) can combine text, structured data, file comparisons, anonymous model reviews and [isolated Python evaluators](SCRIPT-EVALUATION.md). The service checks control submissions and freezes a version before using it. Earlier confirmed public tasks can be replayed when their requirements still match.

| Goal | What the service checks |
|---|---|
| `trial` | Display the result for inspection. No recommendation. A trial with no reference answer can be shown without grading. |
| `specified` | Pass all applicable user checks. Report generated probes separately. This makes no claim about unseen inputs. |
| `repair` | Reproduce and fix the original failure, preserve a different previously passing case and pass the other included checks. |
| `independent` (default) | Check each version against the required conditions. Compare matched inputs to establish the benefit of switching. A public improvement and an independent tie can support a change within the measured scope. |

Read the [decision](EVIDENCE.md#reading-a-decision) in four parts. Check which versions met the requirements, what changed, which version is recommended and who acts next. For example, if both versions pass and the change offers no measured benefit, the service can recommend keeping the starting version. A run may also finish without a recommendation.

**Independent** normally uses two case plans. The main agent plans [public trials](DIAGNOSIS.md#planning-public-trials) to develop the components. A separate Pi session plans [private checks](EVIDENCE.md#planning-independent-cases) against the original requirements. It can prepare while the author works. The other modes follow their stated scope without requiring both plans.

The agents choose the number of distinct inputs from the capabilities and risks to check. Early passes leave the remaining plan in place. An agent can add a group to investigate a specific gap or explain why work stopped short. A missing check can block a recommendation even when all measured cases passed. [Follow the plan in Console](PROCESS.md#read-the-case-plans) to see which inputs compare both versions and how many extra repeats are planned.

Generated trials record what information each version should receive and how to compare results. The case reviewer distinguishes the conditions exercised, those supported by independent material and those involving a new scenario. Console exposes the [grading evidence, disputed criteria and reasons for revision](EVIDENCE.md) after completion.

In a diagnostic round the reviewer can return a verified, actionable failure to the main agent. Only the original public requirement and a predefined category accompany that request. Final acceptance uses fresh independent evidence and sends no repair hints to the author. Diagnostic cases can serve as regression checks. A pass alone does not establish improvement or identify its cause. No automatic statistical threshold is applied.

To check how a different scoring plan would assess saved public answers, run `node customization/src/cli.ts regrade "$RUN" --input regrade.json --json` or call `POST /api/customization/runs/{id}/regrade`. The [CLI example](CLI.md#手动复评公开案例) shows the JSON request. [Manual reports](RECOVERY.md#manual-regrades) leave the original grades, adoption decision and ZIP intact.

[Independent evidence](EVIDENCE.md) links requirements to the cases that tested them. It also distinguishes component inspections, private calculations, observed execution and source checks. A [controlled comparison](CONTRASTS.md) keeps the checks, harness and model fixed while changing components. A required dependency must remain available. The report shows per-case changes and which affected components were observed.

[Delivery checks](DELIVERY.md) read the ZIP back, verify all installed components on the selected harness, rerun each passing public trial when available and check removal. A failed check blocks publication. Use [Retry delivery](RECOVERY.md#retrying-delivery) to repeat the delivery steps while keeping the assessment. Missing replay evidence is marked explicitly. Review the actual answers, files, limitations and dependencies before choosing a version. Selection records the choice in this project and leaves the user's installed harness untouched.

For small fixes the main agent can [edit exact fragments and compare revisions](DIAGNOSIS.md#revising-a-small-part-of-a-component). The reviewer can compare a selected component against the [originals inspected in that run](EVIDENCE.md). The [comparison view](CONTRASTS.md) distinguishes individual changes from combined changes and shows disagreement across measured replays.

## Working with files

In a trial or independent check, enter a prompt and add UTF-8 or binary files. For example, upload `orders.csv` as input and the expected `out.csv` as output. Use distinct relative paths. Place delivery instructions in the prompt and reusable rules in the goal. The actor sees the read-only inputs and requested output names. Expected contents and scoring rules stay out of its prompt and workspace. A chat reply alone cannot satisfy a file check.

Tasks can request only a reply, only files, or both. The reply can be required, optional or forbidden. For file checks the checker requires the exact set of requested files. Choose a [comparison rule for each output](FILE-TASKS.md). CSV and JSON support an optional unique key and numeric tolerances. Other text defaults to character-by-character comparison. Binary files such as PNG are compared byte for byte. Keep terminal scratch files in `/tmp`. Pi’s file tools can access that directory. OpenCode’s file tools operate inside the project. Open a comparison in Console to download both sets of outputs and locate the first mismatch in each failed file.

When generating a follow-up text file task the service separates input variation, expected output and review. Check that the stated rules cover the new records. A new prompt can exercise different behavior even when the task has only output files. For binary files, supply a separate check to demonstrate a new scenario.

## Continuity and sharing

- **Pause** preserves the run. **Continue** checks model names, service endpoints, customization protocol and installed harness version. After an unexpected exit, [queued work](QUEUE.md) that was never claimed resumes in order. Claimed work waits for an explicit resume. A normal shutdown pauses both. A user can also resume recoverable failed runs. **Stop** ends the run.
- A checkpoint can contain downloaded sources, public comparisons, candidate files, selection, independent checks and completed answers and grades. Resuming planning starts a new Pi session with the saved public context. A pending validation or reinstall can proceed directly. A request interrupted before its result was saved may be issued and billed again. Time spent paused is excluded from elapsed time.
- The customization agent can save, revise, find and apply methods with instructions or optional offline Python scripts, or record experience. Scripts require a successful example on each approved version and project. Changed requirements trigger review of rule-dependent entries. These stay in the project unless a user approves sharing a specific revision. Updating a shared item makes the new revision private. The agent can use `list_plugins` to discover methods and answering components together. Methods have their own project permissions. The component library stores installable components for answering. Importing a verified delivery creates a draft. Review it before publishing privately or to a project library. Public release export prepares an index and archives for manual hosting.

## Where decisions live

| Module | Responsibility |
|---|---|
| [Conversation](../../customization/src/conversation.ts) and [project records](../../customization/src/project-journal.ts) | Preserve user requirements separately from generated inputs, link subsequent work and retain completed execution receipts. |
| [Execution identity](../../customization/src/execution.ts) | Check the actor input, environment, ordered components, result and purpose before reusing a submission. |
| [Coordinator](../../customization/src/coordinator.ts) and [Pi worker](../../customization/src/planner-worker.ts) | Run the main session, deliver tool results, reject premature selection and record the decision path. |
| [Trials](../../customization/src/trials.ts) and [case review](../../customization/src/task-review.ts) | Separate public feedback, private checks, corrections and requests for business decisions. |
| [Experiments](../../customization/src/experiment.ts), [assessment](../../customization/src/decision.ts) and [selection](../../customization/src/acceptance/decision/selection.ts) | Execute the selected harness, grade, detect regressions and state what the evidence supports. |
| [Project memory](../../customization/src/project-memory.ts) | Search completed public examples and candidate details from the same project. Changes to the rules limit what can be recalled. |
| [Delivery](../../customization/src/delivery.ts) and [storage](../../customization/src/records.ts) | Reinstall a bundle and publish its ZIP and result together. |

## Runtime and data

The TypeScript service owns orchestration, the SQLite store and model clients. Console uses a private Unix socket. The main Pi session uses multiple tools. Task writing, review and grading use isolated sessions with restricted submission tools. They may share the same underlying model. Python analysis uses Linux Bubblewrap, the configured Python 3 runtime and libseccomp, without network or access to project files. All four answering harnesses can run shell tools and Python 3 in an isolated workspace. A fresh home and project are created for each answer. The network namespace only exposes the configured model bridge. No host API key is installed in the project. The provider receives the material required for its role. Model calls can incur charges.

SQLite stores submitted inputs, raw final answers, selected files, visible decisions, tool arguments selected for display, retained successful analysis code and results, retained abstracts, command labels, timestamps and ZIP bytes. The plugin writer cannot access private acceptance cases. Console shows progress while the review runs and releases completed review material when the run finishes with a delivery or retains the starting version. The database contains private work in progress. Command labels omit arguments other than recognized bundle paths. Usage covers reported Pi decisions and excludes answering-model usage. The service streams saved activity and changed fields to Console over SSE. Each answering-model request reports the wait for a response, first received data and transport end. These events omit the streamed text. A closed stream alone does not establish that the harness finished the task. Closing a tab does not cancel a run. Use the [offline backup command](BACKUP.md) while the service is stopped. Back up any external project library separately.

Use a private port and trusted single-user Linux deployment. Do not submit secrets or untrusted executable material. The local answer profile mounts the Skill tree read-only. With a [compatible Bubblewrap launcher](DEPLOYMENT.md#configure-the-host), it provides a 64 MiB temporary filesystem each for `/work`, `/home` and `/tmp`. The `prlimit` process ceiling of 2048 counts the real user ID. These deployment limits provide neither multi-tenant isolation nor a CPU or spending quota. Review generated code before running a downloaded bundle outside the sandbox.

## Checks

From a temporary directory outside the checkout, with `repo` set to the absolute checkout path, run the following.

```sh
pnpm --dir "$repo/customization" typecheck
node --test "$repo"/customization/test/*.test.ts
npm --prefix "$repo/console/frontend" test
npm --prefix "$repo/console/frontend" run typecheck
```

Tests use synthetic inputs and local provider fixtures. For full native coverage, set `HG_CODEX_BIN` to the native Codex executable, `HG_CUSTOMIZATION_PI_BIN` to the planner's npm executable and `HG_HARNESS_INSTALL_ROOT` to a store containing all four verified fixed releases. Check the test summary for skipped native cases.
