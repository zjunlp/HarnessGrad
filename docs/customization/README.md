# Harness customization

Pi runs the customization session. Choose **Codex, Pi, OpenCode or DeepSeek Harness** separately as the answering harness and pick an installed version. The session can investigate a task, run trials, combine project components and select a version for independent checks. A work goal is enough to start. The agent can ask for missing information, keep the starting version or stop with the evidence it has. Console shows the answers, any missing checks, each author’s comments and available downloads.

| What you want to do | Guides |
| --- | --- |
| Start a project | [Run locally](#run-locally), [deployment checks](deployment.md), [CLI and headless service](cli.md) |
| Configure the planner | [Pi model, search, recovery and request limits](planner.md) |
| Follow a run | [Console activity, versions and evidence](process.md), [questions and changes](recovery.md#messages-and-revisions) |
| Define tasks | [Trial and acceptance process](#what-a-run-means), [file inputs and outputs](file-tasks.md), [local service operations](file-tasks.md#local-service-operations), [operation rules, layout and interpretation revisions](service-rules.md), [scoring](scoring.md) |
| Integrate another environment | [Compose and register task environments](environments.md), [Git](repository-component.md), [web](web-component.md), [simulation](simulation-component.md), [tools and dependencies](runtime-component.md) |
| Find or create plugins | [Catalog and publishing](catalog.md), [discovery and dependencies](library.md), [authoring components](scripts.md) |
| Give the agent more context | [Methods and memory](memory.md), [research and offline analysis](research.md) |
| Assess the result | [Failure diagnosis](diagnosis.md), [component comparisons](contrasts.md), [acceptance evidence](evidence.md) |
| Use a project | [Open the delivery workbench](workbench.md), [try a delivered plugin against your own private service or page](tryout.md), [installation, smoke checks and removal](delivery.md) |
| Manage the service | [Queue](queue.md), [recovery](recovery.md), [backup and restore](backup.md) |

Console can combine a written reply, files and an isolated local service in one attempt. Choose direct operations or a [Chromium page](browser.md) for the service. The service records each successful action, so placing an order fails the task even with a correct CSV. Select a registered task environment to combine a writable repository, read-only tools, an interactive website, an authenticated service and a simulator within one answer. Each development case can specify its own environment. The operator supplies the allowed resources.

Run the commands in these guides from the [repository root](../../) unless a different directory is specified.

## Run locally

Use a Linux host with unprivileged user namespaces, Bubblewrap, a working Console Python environment, Node.js 26 and pnpm 12. Example versions are Node.js 26.15.0, pnpm 12.29.0, the Pi 1.12.0 npm SDK for customization, and native Pi 1.12.0, OpenCode 2.6.7, Codex CLI 0.180.0 or DeepSeek Harness 0.3.0-rc.5 for answering. Keep the Codex vendor directory intact when using Codex. The isolated runner expects the Linux layout with `/usr/lib`, `/usr/lib64` and common utilities under `/usr/bin`.

**Planner.** Install `@earendil-works/pi-coding-agent@1.12.0` with npm and set `HG_CUSTOMIZATION_PI_BIN` to its executable. The planner loads this SDK for every project, including those that use Pi itself for answering.

**Answering harness.** Choose at least one verified CLI. The service discovers verified fixed runtimes in the [shared installation store](../getting-started.md#install-and-check-base-harnesses), including those already installed for experiments. To add one with the [HarnessGrad CLI](../getting-started.md#install-the-platform), run the command in the corresponding row.

| Answering harness | Install the runtime alone | Answer model protocol |
| --- | --- | --- |
| Pi | `harnessgrad harness install pi --runtime-only` | Streaming Chat Completions |
| OpenCode v2 on Linux x86-64 | `harnessgrad harness install opencode --runtime-only` | Streaming Chat Completions |
| Codex | `harnessgrad harness install codex --runtime-only` | Streaming Responses |
| [DeepSeek Harness](deepseek-harness.md) 0.3.0-rc.5 on Linux x86-64 | `harnessgrad harness install deepseek-harness --version 0.3.0-rc.5 --runtime-only` | Streaming Chat Completions (default) or Responses |

Use `harnessgrad harness list --available` to find a release and append `--version` to the install command to pin it. For example, `harnessgrad harness install opencode --version 2.6.7 --runtime-only` installs OpenCode 2.6.7. Each runtime must pass the service's isolated version probe. Editable source installations, the planner's Pi npm SDK and an OpenCode npm installation do not register an answering runtime.

After moving a compatible schema 2 installation, set the store path below and rerun the deployment check. Customization reads the native CLI directly. Console experiments also need a local adapter. A fresh `--runtime-only` installation has no saved adapter template. Install the same version normally to prepare one before [moving an experiment installation](../getting-started.md#rebuild-an-experiment-adapter-offline).

Set deployment paths and optional defaults through your process manager or local shell. The Node.js process reads its launch environment. To load a local file explicitly, start it with `node --env-file=.env customization/src/main.ts 4461`. Console and CLI runs on the same service share this configuration.

| Variable | Purpose |
|---|---|
| `HG_CUSTOMIZATION_PI_BIN` | Absolute path to the planner's Pi 1.12.0 npm executable, e.g. the npm prefix's `node_modules/.bin/pi` |
| `HG_CODEX_BIN` | Optional preferred Codex installation. Set the absolute path to the native Linux executable under `vendor/<target>/bin/codex` |
| `HG_HARNESS_INSTALL_ROOT` | Optional absolute path to the shared store. If unset or empty, the service checks `HG_CONSOLE_HARNESS_INSTALL_ROOT`, then `${XDG_DATA_HOME:-$HOME/.local/share}/harnessgrad/base-harnesses`. If you passed `--install-root`, use that same root here. The printed runtime directory is inside the store. |
| `HG_CUSTOMIZATION_CATALOG_DIR` | Optional trusted [catalog](catalog.md) directory. A clean installation includes no business components. For examples, set this to `"$PWD/customization/examples/catalog"` from the repository root. |
| `HG_CUSTOMIZATION_SKILLNET_URL` | Optional SkillNet HTTPS API base, without `/v1/search`. The published HTTP endpoint is available only through an explicit manual Console search. See [external sources](library.md#发现第三方插件). |
| `HG_CUSTOMIZATION_ONLINE_PACKAGES` | Set to `1` to enable PyPI for [Python dependencies](scripts.md#dependency-scope-and-probes). The service defaults to local resources. Online requests also require permission to send the declarations. |
| `HG_CUSTOMIZATION_WHEELHOUSE` | Absolute path to a trusted wheel directory. This selects offline resolution even if PyPI is enabled. Supply compatible wheels for all dependencies. Install `uv` on the host PATH for local or online resolution. |
| `HG_BWRAP_BIN` | Optional absolute path to Bubblewrap. Pi, OpenCode and DeepSeek Harness use this path first, then the launcher bundled with the preferred or discovered Codex installation, then `/usr/bin/bwrap` on a host without Codex. An invalid explicit path fails the probe. [Check support for Python isolation](deployment.md#configure-the-host). |
| `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL`, `HG_CUSTOMIZATION_API_KEY` | Pi uses the customization model for planning and independent review. Model-based grading shares this configuration by default. |
| `HG_CUSTOMIZATION_THINKING_LEVEL` | Requested thinking level for the customization model. Defaults to `default`. |
| `HG_CUSTOMIZATION_GRADER_MODEL`, `HG_CUSTOMIZATION_GRADER_BASE_URL`, `HG_CUSTOMIZATION_GRADER_API_KEY` | To use a separate model for [model-based criteria](scoring.md), supply all three. Any nonempty grading setting enables separate configuration. Leave all five grading settings unset to share the customization model. |
| `HG_CUSTOMIZATION_GRADER_WIRE_API`, `HG_CUSTOMIZATION_GRADER_THINKING_LEVEL` | The separate grading model uses `openai-completions` by default or `openai-responses`. Its thinking level defaults to `default`. |
| `HG_CUSTOMIZATION_ACTOR_THINKING_LEVEL` | Independent setting for the answering model. Applies to original, candidate, comparison and reinstallation trials, and to the delivery workbench and [simulated tryouts](tryout.md). Defaults to `default`. |
| `HG_CUSTOMIZATION_PI_WIRE_API` | Use `openai-completions` (default) or `openai-responses` for customization and review sessions. This setting has no effect on the answering harness. |
| `HG_CUSTOMIZATION_PI_CONTEXT_WINDOW`, `HG_CUSTOMIZATION_PI_MAX_TOKENS` | Optional token limits for the [planner SDK](planner.md). |
| `HG_CUSTOMIZATION_ACTOR_DEEPSEEK_HARNESS_WIRE_API` | Default protocol for DeepSeek Harness. Set to `openai-completions` or `openai-responses`. |
| `HG_CUSTOMIZATION_ACTOR_MODEL`, `HG_CUSTOMIZATION_ACTOR_BASE_URL`, `HG_CUSTOMIZATION_ACTOR_API_KEY` | Use the same answer model for the original and customized versions. Match its endpoint to the protocol in the table above. The official GLM service's `/api/paas/v4` root maps to `/api/v1/responses` when using Responses. |
| `HG_CUSTOMIZATION_PYTHON` | Python executable for Console. Defaults to `python3`. |
| `HG_CUSTOMIZATION_DIR` | Optional path to the private service data directory. Defaults to `~/.local/share/harnessgrad/customization-v2`. Use a local filesystem with SQLite WAL support. The service account must own the directory and have exclusive access (0700). |
| `HG_CUSTOMIZATION_CONCURRENCY` | Optional positive limit on simultaneous runs. New runs queue when all slots are occupied. |
| `HG_CUSTOMIZATION_EXPERIMENT_CONCURRENCY`, `HG_CUSTOMIZATION_BROWSER_CONCURRENCY`, `HG_CUSTOMIZATION_REVIEW_CONCURRENCY` | Optional service-wide capacities for answer executions, browser jobs and reviews. See [scheduling](queue.md) for defaults and serialization of shared environments. |
| `HG_CUSTOMIZATION_TIMEOUT_SECONDS` | Optional time budget for each start or explicit resume. Also applies to each simulated tryout and each turn in the Pi, OpenCode and DeepSeek Harness workbench. Includes model calls, trials, review and installation. No overall deadline by default. Console shows [time remaining and queue time](recovery.md#waiting-for-a-slot) separately. |
| `HG_CUSTOMIZATION_RESEARCH` | By default Pi can query Crossref and download public HTTPS sources over IPv4. Set to `off` to disable network research. The [research guide](research.md) covers `HG_CUSTOMIZATION_DOWNLOAD_BYTES`. |
| `HG_CUSTOMIZATION_WEB_PROXY` | Optional HTTP(S) proxy origin for public downloads. The agent chooses direct or proxied access per download. |
| `HG_CUSTOMIZATION_SEARCH_PROVIDER` | Choose a [standalone API or model-native search](research.md#selecting-web-search). Inspect the selection in Console under **Web search** or with `status` in the CLI. |
| `HG_CUSTOMIZATION_ANALYSIS_PYTHON`, `HG_CUSTOMIZATION_ANALYSIS_PACKAGES` | Optional read-only analysis interpreter and installed wheels. See the [scientific profile](research.md#preparing-a-scientific-python-environment). |
| `HG_CUSTOMIZATION_ANALYSIS_MEMORY_MIB`, `HG_CUSTOMIZATION_ANALYSIS_SCRATCH_MIB` | Address space and scratch space for isolated analysis. Defaults are 256 MiB for Python and 2048 MiB for Node.js diagnostics to allow V8 to reserve virtual address space. Scratch space defaults to 64 MiB. An explicit memory setting applies to both runtimes. |
| `HG_CUSTOMIZATION_ANALYSIS_TIMEOUT_MS`, `HG_CUSTOMIZATION_ANALYSIS_OUTPUT_BYTES` | Optional single analysis deadline and combined stdout and stderr limit. Defaults are the remaining workflow time and Node’s binary stream high-water mark. |
| `HG_CONSOLE_RUNS` | Optional directory for the experiment browser. Console uses `$HG_CUSTOMIZATION_DIR/runs` by default and creates it if missing. |
| `HG_CONSOLE_DIST_DIR` | Optional directory containing the built Console frontend (`index.html` and `assets/`). The v2 launcher defaults to `console/static/dist-v2` so the v2 Console stays isolated from `console/static/dist`. |

The service creates its data directory if needed. Reuse the same path across restarts to keep your projects, settings and queue. Each database must match its [required format](recovery.md#database-formats) when opened. The CLI uses the same directory to find the running service.

```sh
pnpm --dir customization install --frozen-lockfile --ignore-scripts
npm --prefix console/frontend run build:v2
node customization/src/main.ts 4461
```

The launcher starts the local Console with `HG_CONSOLE_DIST_DIR` pointing to `console/static/dist-v2` (unless explicitly overridden) and connects it to the TypeScript service over a private Unix socket. Open [Customize Harness](http://127.0.0.1:4461/domain.html). Starting only `console/server.py` without `HG_CONSOLE_DIST_DIR` serves `console/static/dist` and leaves the customization service unavailable. After editing the frontend for v2, rebuild the isolated assets with `npm --prefix console/frontend run build:v2` without overwriting `console/static/dist`.

Choose the answering harness and version when starting a run. From another terminal, use `node customization/src/cli.ts status` to see the service's choices. For example, pass `--harness pi --version 1.12.0` or `--harness opencode --version 2.6.7` to [`start`](cli.md) if that version is available. The same selection applies to trials, acceptance and [delivery checks](delivery.md).

## Discover plugins

Open [Plugin library → Discover plugins](http://127.0.0.1:4461/plugins.html?discover=1). Search by public keyword or paste a GitHub URL. Select components to inspect and import as drafts. **Plugin sources** controls which directories and marketplaces can be queried. The customization agent can independently inspect and try eligible versions in its own run. Agent imports never publish a library entry. See [sources, eligibility and recovery](library.md#发现第三方插件).

## Configure models and network

Open [Customization settings](http://127.0.0.1:4461/domain.html?settings=1) through **Settings → Customize Harness** or **Models & network** in the composer. **Save changes** applies the edited tabs together. Pause or finish active and queued runs before saving. To change the answer model, also stop active workbenches and simulated tryouts on the delivery page. Reload stale settings before saving.

- **Customization model** and **Grading model** support Chat Completions and Responses. To use a separate grader, clear **Use the customization model and its API key for grading** and enter the model, address, protocol and API key. Select the checkbox again to share the current customization settings. **Restore startup settings** restores that tab's launch configuration, which may specify a separate grader.
- Under **Answer model**, select Pi or OpenCode for Chat Completions or Codex for Responses. DeepSeek Harness supports both. Save its default protocol here or override it for one run.
- **Test model API** checks for a complete streamed tool call without executing the tool or scoring an answer. With Pi configured, the [planner test](planner.md) builds the payload through the installed SDK.
- To check the installed answering harness, choose **Test harness** and an installed version under **Answer model**, then select **Run a trial**. The harness reads a temporary file and must return its random value. This exercises the chosen version and answer model together. It can make multiple model requests and does not validate project plugins or task quality.
- These tests use the current form, omit project inputs and can incur charges. They leave saved settings unchanged. Use the [offline deployment check](deployment.md) to inspect the local installation without model requests.
- **Test web search** queries the selected search API or checks for native search activity in a model response. **Model-native search** can be tried through a relay with a known model and protocol. **Unverified** lets you run directly or test the exact configuration first. [Search states and examples](research.md#model-native-search)
- **Network & proxy** controls online research. Turning off web search alone leaves public downloads and literature lookup available. The proxy field checks syntax only. A blank value selects direct access. Model calls and independent search APIs keep their own connections.
- Saved overrides live in `HG_CUSTOMIZATION_DIR/settings.json` (owner only, `0600`). The service stores explicitly entered keys in plaintext in this file, keeps inherited keys in the launch environment and returns only key presence to the browser. Changing service addresses requires providing the appropriate key. A service restart reapplies the overrides. The [backup](backup.md) excludes this file.

Direct outbound tightening, material revocation, and publication blocking are available independently of the settings lock through the run controls, CLI (`restrict-outbound`, `revoke-material`, `block-publish`), and HTTP API (`POST /api/customization/controls/outbound`, `POST /api/customization/runs/{id}/controls`). Live per-hop outbound policy checks (`remoteModel`, `toolNetwork`, `research`, `hostedSearch`) apply across web research, plugin discovery, settings tests, registry remote HTTP imports, local tryouts, workbenches, and multi-turn actor requests (`beforeSend`).

### Thinking levels

Choose **Thinking level** separately under **Customization model**, **Answer model** and, when configured separately, **Grading model**. The menu uses the model name and the selected protocol. The answer model has one saved setting. The harness selected in the settings dialog determines the test protocol. Starting a run checks that setting against the harness actually selected for the run.

- `default` leaves the choice to the provider or native client. An empty environment variable selects `default`. To require high thinking on a supported model, set `high` explicitly.
- `off` requests that thinking be disabled. `on` requests thinking for a model with a simple switch. Models with adjustable effort expose the applicable subset of `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. An unrecognized model only offers `default`.
- For example, `gpt-6.2-sol` offers `low`, `medium`, `high`, `xhigh` and `max`. For `glm-5.3-flash`, choose `high` or `max` on Codex. The Chat Completions route also offers `low`. See the [model and protocol table](../../customization/src/thinking.ts), [OpenAI reasoning guide](https://developers.openai.com/api/docs/guides/reasoning), [GLM Chat Completions](https://docs.bigmodel.cn/api-reference/模型-api/对话补全) and [GLM Responses](https://docs.bigmodel.cn/cn/guide/develop/responses/introduction).
- **Test model API**, **Run a trial** and native search tests send the selected setting. A successful response cannot establish how much reasoning the provider performed or whether a relay honored the setting. Run details record the requested levels. Choose explicit levels when you need to reproduce a comparison across changes to provider defaults.

The settings API stores protocol defaults in `actor.wireApis`, keyed by harness ID. A run records the selected `actorWireApi`. Changing protocols requires a fresh comparison. Set `thinkingLevel` in the `planner`, `actor` and optional independent `grader` sections. Use `"grader": {"shared": true}` to share the customization model or `"grader": null` to restore the launch configuration. Run and status responses expose `plannerThinkingLevel`, `actorThinkingLevel` and, for a separate grader, `grader` and `graderThinkingLevel`.

Treat the Console as a trusted single-user interface. Anyone able to use this service can configure it and make billable calls. Keep it private.

## Choosing components

The sidebar and command palette open the [plugin library](http://127.0.0.1:4461/plugins.html) for customization. Browse files and notices, or choose **Import & manage** to inspect a source, check dependencies, import drafts and publish reviewed versions. Pick a run to include components shared with that project.

Open **Available components** below the prompt to filter the catalog by type. The answering harness determines which components the agent can use. The agent can select a published version, adapt it or create a component for the task. Console shows the version, entry file, dependencies and observed use. Use **Compare without this component** for a separate check when no other component requires it.

| Component | What changes in the project | Answering harness |
| --- | --- | --- |
| Skill (`skill`) | Task-specific procedure, optionally with Python helpers or imported Node.js helpers | Codex, Pi, OpenCode, DeepSeek Harness |
| Shared tool (`tool`) | A Python command other components can depend on | Codex, Pi, OpenCode, DeepSeek Harness |
| Project instruction (`instruction`) | A standing rule loaded from the project's `AGENTS.md` at startup | Codex, Pi, OpenCode, DeepSeek Harness |
| Reference (`reference`) | A read-only lookup file under `references/` | Codex, Pi, OpenCode, DeepSeek Harness |
| Template (`template`) | A reusable output layout under `assets/` | Codex, Pi, OpenCode, DeepSeek Harness |
| Local MCP server (`mcp`) | A Python stdio service called through the selected CLI's native MCP client | Codex, Pi, OpenCode, DeepSeek Harness |

For example, a project rule can preserve the leading zeros of a station ID while the [UTC service](catalog.md#try-the-examples) converts timestamps. The same [local MCP component](scripts.md#local-mcp-services) can serve all four harnesses when `runtime.harness` is omitted. Each run packages the configuration for its selected CLI. Review the scripts and [project settings](delivery.md#安装本地-mcp-服务) before granting project access. Remote services and arbitrary upstream launch commands are unsupported.

## What a run means

1. Describe the reusable behavior. When everyday wording matters, enter the exact request in the [everyday request field](process.md#everyday-requests-and-evidence). Choose [online research permissions](research.md#network-and-data-boundaries) in Console, with `--research off|selected|all`, or in JSON. You can disable research, select specific clues or authorize all listed development inputs including answers and scoring. You can include a trial, reference text and additional development cases. Paste text or import UTF-8 TXT, Markdown or CSV into the reference field. The reference can be incorporated into delivered files.
   Submit extra cases in [`materialGroups`](cli.md#创建项目与跟踪) with `"purpose": "development"`. The main agent and the acceptance agent can use them within the granted permissions. Choose `searchInputs` to authorize specific clues or `allowOutboundSearch` for the whole group.
   Check `materialReceipt` for the roles, models and services that can receive each input. Reading restricted material closes direct search, downloads and hosted search for that session. The agent can use `run_public_research` to search from a separate session using only authorized originals and clues.
2. The main Pi session decides when to request missing rules, consult the component library, discover and isolate-try third-party plugins, recall project results, read shared methods, look up literature, retrieve original documents or analyze saved files with isolated Python. You can also [send messages during a run](recovery.md#messages-and-revisions), optionally marking a message as an outbound research clue (`allowOutboundSearch` / `--allow-outbound-search`) or sending a background note while waiting without unlocking clarification (`resolvesClarification: false` / `--background`). The main Pi session receives messages in order. It can explain how multiple notes affected its work in a single action. Use **Reply and continue** to answer an outstanding question. For changes to the harness, official baseline, comparison task or required criteria, the agent can request a revision. The user submits the new commission. Right before locking the target for evaluation, review, or packaging (and at submit time for fixed replay/contrast runs), the service freezes `closingCutoffSequence`; messages arriving after that cutoff are preserved as follow-up requests without cancelling the locked run.
3. The agent can draft a component before requesting a public trial, test one case or a batch (`add_probe` with `cases[]`) and recompute authorized records offline (`recompute_records`). Use `observeOnly: true` for ungraded observations. Otherwise, `add_probe` and `run_probe` execute supplied checks or delegate case design if no check was supplied. A list of [delivery paths](file-tasks.md#combining-files-and-replies) alone provides no check. An absolute goal can use a candidate-only trial. A repair or improvement claim requires a measured starting version.
4. The agent can [compare versions](contrasts.md), ask the reviewer for help or finish with a diagnosis. It can test a single version or run a comparison on the same input. Earlier authorized examples are available for reference. Only the tasks and conditions in the current request count toward its requirements.
5. A [scoring plan](scoring.md) can combine text, structured data, file comparisons, anonymous model reviews and [isolated Python evaluators](script-evaluation.md). The service records the criteria, answers, outputs, execution receipts and grading results. An observation preserves the actual answer without a grade.

Console choices and the HTTP `policy` field provide shortcuts when submitting a request. Check the resulting assignments for each case.

| Shortcut | Default assignment |
|---|---|
| `trial` | Observe the requested answer when no grading reference is supplied. Omit advice on switching versions. |
| `specified` | Check the submitted list. Mark examples optional when they are only for reference. |
| `repair` | Identify the fault by case ID. Test the same input on the starting version and the candidate. Report preservation checks separately. |
| `independent` (default) | Start from a goal. The agent decides which exploratory work can support its advice. Use `deliveryReview: true` to request a separate review of the locked version. |

For the main trial, `trialMode` selects observation or grading, `trialSide` selects the version or both versions and `trialRepeats` specifies extra attempts after the first answer. Additional cases use `mode`, `side` and `repeats`. A single commission can include both observations and graded tasks.

Use `recommendationRequest` to decline advice (`none`), leave it to the agent (`optional`) or request it explicitly (`required`). The main agent answers during normal development. A fixed bundle has no main agent. [Request an independent review](field-study.md#request-a-delivery-review) when requiring advice on that bundle. Component comparisons cannot require advice.

Read the [measurements](evidence.md) alongside each author's assessment, the supporting answers and any counterexamples. The service identifies failed checks and missing evidence. Only the user can select a version for the project. Check the target, prior selection and limitations in `selectionReview` before confirming. The project choice leaves the local installation unchanged.

The main agent can stop with `finish({stop: true, reason})` and preserve completed work without locking a version. Choosing `candidate: 0` locks the starting version. When a required measurement cannot be completed, the agent can give a `stopReason` with the target and explain the gap. An explicit `no_selection` records the author's view that no version should be recommended. The remaining work and any recommendation are reported separately.

Add a correction or dissent with `POST /api/customization/runs/:id/opinions` or `add-opinion`. The service records your entry as yours. Correct a current entry of your own with `supersedes`, or challenge another author’s view with `rebuts`. Each author’s position stays visible with its evidence and current limitations. The lead’s recommendation and the reviewer’s assessment remain separate. Your notes are private by default. Specify `audience: "shared"` to let the agents and delivery report use a note. When correcting a shared note, specify the same audience. Keep private details out of shared text.

During development, the main agent can use [`request_review`](diagnosis.md) to ask a question, supply authorized files or examples and follow up in the same conversation. The reviewer can inspect originals, run a counterexample, research a question and record its own advice. Both agents use the same execution and grading code.

An explicit `deliveryReview: true` or `--delivery-review` requests an assessment in a separate context after the target is locked. This works with fixed bundles too. The reviewer sees known counterexamples and disputes and can retrieve authorized development discussions. It decides what to reuse or test and reports directly to the user. A separate context alone does not establish that a test input was unseen. On a successor, `priorDeliveryReview` identifies an earlier review that applies only to the previous target.

View active runs at `GET /api/customization/operations`. To cancel one, use `POST /api/customization/operations/{operationId}/cancel`. Closing a client leaves it running.

Check `commissionProgress` against the user's request. Inspect the [evidence](evidence.md) in `evidenceReport` by case and execution, including missing attempts and work with no grade. A [controlled comparison](contrasts.md) keeps the checks, harness and model fixed while changing components.

[Delivery checks](delivery.md) install the delivered ZIP into a clean project, inspect the loaded components and check removal. The report identifies the tested harness, environment and installation steps. For Python plugins, the installation instructions describe how to restore the locked dependencies on a compatible machine. To request business trials after installation, set `installationTrials` to an array of development case IDs and sample counts, e.g. `[{"caseId":"example-a","samples":2}]`. Use `[]` to decline all such trials. If omitted, the main agent may select public cases to support a claim about the installed version. When no business trial is requested or selected, `report.task` is `not-applicable`. The report separates planned samples, fresh answers, reused results, observations, failures and gaps. Authorized users may download a package that failed a business trial for repair if its identity, installation, permissions and required technical checks are verified. `operationPermissions` applies to both display and execution across Console, CLI, HTTP, reports, tryout and workbench.
- `block_publication` (`publicationBlocked`) blocks ZIP download (`selfDownload`) and project/public release (`shareProject`, `releasePublic`), while allowing isolated tryout/workbench (`isolatedUse`), local project selection (`selectForProject`), and read-only reports (`reportDownload` via `?format=report`, available for all completed `ready` and `unchanged` runs including bare, no-package, archived, and `publicationBlocked` runs).
- Material groups marked `allowDistribution: false`, `trialOnly` runs, or final candidates that select an external plugin lacking [a license for the requested use](library.md#隔离试用与许可证) still allow internal packaging and reinstall checks while blocking external ZIP download. Trying and discarding a `trialOnly` plugin does not taint compliant candidates.
- [Snapshot restores](backup.md) preserve historical results and empty the queue. You can tighten permissions, read reports and explicitly request reuse subject to current checks. The service excludes archived runs from automatic recall and default baseline selection.

ZIP files include stable installation, component, dependency and environment facts. The separate JSON report (`?format=report`) includes current evidence, visible opinions and your private notes. Review it before sharing. Both the CLI and Console verify the `X-HarnessGrad-SHA256` response header against the downloaded bytes. See [delivery details](delivery.md) for the scope of each operation, [delivery recovery](recovery.md#retrying-delivery) for retries and [project selection](process.md#select-or-install-a-version) for confirmation.

For small fixes the main agent can [edit exact fragments and compare revisions](diagnosis.md#revising-a-small-part-of-a-component). The reviewer can compare the target with [the original components](evidence.md#comparing-a-component-with-its-original). In the [comparison view](contrasts.md), check which components changed and whether the two versions were measured on the same inputs.

## Working with files

For a trial, enter a prompt and add UTF-8 or binary files. For example, upload `orders.csv` as input and `out.csv` as a reference. Use distinct relative paths. The harness receives the read-only inputs. Instructed tasks include collection paths and reply instructions. Daily requests keep those details private unless the user includes them in the request. References and grading rules stay with the evaluator.

For [file tasks](file-tasks.md), list required paths in `deliverables` or provide references in `outputs`. Mark paths needing no separate content check with `presenceOnly`. If checking a written reply as well, specify `reply` as `required` or `optional`. CSV and JSON references support keys and numeric tolerances. Other text defaults to exact comparison and binary references to byte comparison. Keep scratch files in `/tmp`. Pi’s file tools can access that directory. OpenCode’s file tools operate inside the project. In Console, open the comparison to download the submissions and inspect mismatches.

When generating a follow-up text file task the service separates input variation, expected output and review. Check that the stated rules cover the new records. A new prompt can exercise different behavior even when the task has only output files. For binary files, include a development case with a different input to demonstrate a new scenario.

## Continuity and sharing

- **Pause** preserves the run. **Continue** checks model names, service endpoints, customization protocol and installed harness version. After an unexpected exit, [queued work](queue.md) that was never claimed resumes in order. Claimed work waits for an explicit resume. A normal shutdown pauses both. A user can also resume recoverable failed runs. **Stop** ends the run.
- A checkpoint can contain downloaded sources, public comparisons, candidate files, independent checks and completed answers and grades. On resume the host rebuilds the available context from authorized work. A request interrupted before its result was saved may have reached the provider. Check the receipt before retrying.
- Use [`recall_project`](memory.md#在原运行中核对结果) to inspect a version's earlier trials and corrections. Plugin search returns current results. The agent can use `list_plugins` to find reusable methods and answering components. Methods have their own sharing permissions. A new revision of a shared method starts private. Importing a delivery into the [component library](library.md) creates a draft for review.

## Where decisions live

| Module | Responsibility |
|---|---|
| [Conversation](../../customization/src/conversation.ts) and [project records](../../customization/src/project-journal.ts) | Preserve user requirements separately from generated inputs, link subsequent work and retain completed execution receipts. |
| [Execution identity](../../customization/src/execution.ts) | Check the actor input, environment, ordered components, result and purpose before reusing a submission. |
| [Coordinator](../../customization/src/coordinator.ts) and [Pi sessions](../../customization/src/cooperation.ts) | Run the main session, deliver tool results, reject premature selection and record the decision path. |
| [Trials](../../customization/src/trials.ts) and [case review](../../customization/src/task-review.ts) | Record development trials, review cases and track requests for business decisions. |
| [Experiments](../../customization/src/experiment.ts), [assessment](../../customization/src/decision.ts) and [opinions](../../customization/src/opinions.ts) | Run the selected harness, grade answers, report changes and display attributed opinions with supporting evidence. |
| [Project memory](../../customization/src/project-memory.ts) | Search completed public examples and candidate details from the same project. Changes to the rules limit what can be recalled. |
| [Delivery](../../customization/src/delivery.ts) and [storage](../../customization/src/records.ts) | Reinstall a bundle and publish its ZIP and result together. |

## Runtime and data

The TypeScript service owns orchestration, the SQLite store and model clients. Console uses a private Unix socket. The main Pi session uses multiple tools. Task writing, review and grading use isolated sessions with restricted submission tools. They may share the same underlying model. Python analysis uses Linux Bubblewrap, the configured Python 3 runtime and libseccomp, without network or access to project files. All four answering harnesses can run shell tools and Python 3 in an isolated workspace. A fresh home and project are created for each answer. The network namespace only exposes the configured model bridge. No host API key is installed in the project. The provider receives the material required for its role. Model calls can incur charges.

See [database versions](recovery.md#database-formats) for the required format of each store. Large file values are stored once per run and checked on read. Each use retains its own name, encoding, source and access rules. The normal run API returns complete file values. Console and CLI request `files=1` on the event stream to send repeated large values once per event. Each event is self-contained and includes only the data visible to that reader.

SQLite stores submitted inputs, raw final answers, selected files, visible decisions, tool arguments selected for display, retained successful analysis code and results, retained abstracts, command labels, timestamps and ZIP bytes. Critical write/storage failures abort affected work immediately and return HTTP 503 (`storage_unavailable`) without pretending a failure was persisted. The plugin writer has no access to the independent reviewer’s workspace. Console shows progress while the review runs and releases completed review material when the run finishes with a delivery or retains the starting version. The database contains private work in progress. Command labels omit arguments other than recognized bundle paths. [Customization usage](planner.md#reading-usage) separates peer consultation, independent review and grading work from the answering harness. The service streams saved activity (with transactional `seq` assigned inside SQLite transactions) and changed fields to Console over SSE (`id: <viewSeq>`, supporting `Last-Event-ID` reconnect). Each answering-model request reports the wait for a response, first received data and transport end. These events omit the streamed text. A closed stream alone does not establish that the harness finished the task. Closing a tab does not cancel a run. Use the [offline backup command](backup.md) while the service is stopped. Back up any external project library separately.

Use a private port and trusted single-user Linux deployment. Do not submit secrets or untrusted executable material. The local answer profile mounts the Skill tree read-only. With a [compatible Bubblewrap launcher](deployment.md#configure-the-host), it provides a 64 MiB temporary filesystem each for `/work`, `/home` and `/tmp`. The `prlimit` process ceiling of 2048 counts the real user ID. These deployment limits provide neither multi-tenant isolation nor a CPU or spending quota. Review generated code before running a downloaded bundle outside the sandbox.

## Checks

From a temporary directory outside the checkout, with `repo` set to the absolute checkout path, run the following.

```sh
pnpm --dir "$repo/customization" typecheck
(unset HG_CUSTOMIZATION_DIR HG_CUSTOMIZATION_PROJECT_LIBRARY
 HOME="$(mktemp -d)" node --test "$repo"/customization/test/*.test.ts)
npm --prefix "$repo/console/frontend" test
npm --prefix "$repo/console/frontend" run typecheck
```

Tests use synthetic inputs and local provider fixtures. For full native coverage, set `HG_CODEX_BIN` to the native Codex executable, `HG_CUSTOMIZATION_PI_BIN` to the planner's npm executable and `HG_HARNESS_INSTALL_ROOT` to a store containing all four verified fixed releases. Check the test summary for skipped native cases.

## Experiments

The [independent field study](field-study.md) can replay different acceptance questions over one set of observations. The reviewer can answer a question directly and give separate opinions on the current batch, future use and switching versions.
