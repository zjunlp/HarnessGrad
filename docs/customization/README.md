# Harness customization

Pi runs the customization session. Choose **Codex or Pi** separately as the answering harness and pick an installed version. The session can investigate a task, run trials, create and combine six types of project components, compare combinations and select a version for independent checks. It can also keep the original harness or ask for missing information. Console shows decisions, answers, delivered files and the project ZIP.

| What you want to do | Guides |
| --- | --- |
| Start a project | [Run locally](#run-locally), [deployment checks](DEPLOYMENT.md), [CLI and headless service](CLI.md) |
| Follow a run | [Console activity, versions and evidence](PROCESS.md) |
| Define tasks | [Trial and acceptance process](#what-a-run-means), [file inputs and outputs](FILE-TASKS.md) |
| Find or create plugins | [Catalog and publishing](CATALOG.md), [discovery and dependencies](LIBRARY.md), [authoring components](SCRIPTS.md) |
| Give the agent more context | [Methods and memory](MEMORY.md), [research and offline analysis](RESEARCH.md) |
| Assess the result | [Failure diagnosis](DIAGNOSIS.md), [component comparisons](CONTRASTS.md), [acceptance evidence](EVIDENCE.md) |
| Use a project | [Installation, smoke checks and removal](DELIVERY.md) |
| Manage the service | [Queue](QUEUE.md), [recovery](RECOVERY.md), [backup and restore](BACKUP.md) |

Run the commands in these guides from the [repository root](../../) unless a different directory is specified.

## Run locally

Use a Linux host with unprivileged user namespaces, Bubblewrap, a working Console Python environment, Node.js 26 and pnpm 12. The tested combination is Node.js 26.15.0, pnpm 12.29.0, the Pi 1.10.0 npm SDK for customization, and native Pi 1.10.0 and Codex CLI 0.177.3 installations for answering. Keep the Codex vendor directory intact. The isolated runner expects the Linux layout with `/usr/lib`, `/usr/lib64` and common utilities under `/usr/bin`.

Set deployment paths and optional defaults through your process manager or local shell. The Node.js process reads its launch environment. To load a local file explicitly, start it with `node --env-file=.env customization/src/main.ts 4460`. Console and CLI runs on the same service share this configuration.

| Variable | Purpose |
|---|---|
| `HG_CUSTOMIZATION_PI_BIN` | Absolute path to the installed Pi 1.10.0 executable, e.g. the npm prefix's `node_modules/.bin/pi` |
| `HG_CODEX_BIN` | Optional preferred Codex installation. Set the absolute path to the native Linux executable under `vendor/<target>/bin/codex` |
| `HG_CONSOLE_HARNESS_INSTALL_ROOT` | Absolute installation root for Codex and native Pi, with installation receipts. Configure this or `HG_CODEX_BIN` so at least one answering harness is available. The npm SDK alone does not register an answering installation. |
| `HG_CUSTOMIZATION_CATALOG_DIR` | Optional trusted replacement for the [built-in catalog](CATALOG.md). The ten bundled components and the new registry work on a clean installation. |
| `HG_CUSTOMIZATION_SKILLNET_URL` | Optional SkillNet HTTPS API base, without `/v1/search`. The published HTTP endpoint is available only through an explicit manual Console search. See [external sources](LIBRARY.md#发现第三方插件). |
| `HG_CUSTOMIZATION_SKILL_PACKAGES` | Optional absolute path to a dedicated, trusted directory of dependencies for answering plugins. See [library and runtime checks](LIBRARY.md). |
| `HG_BWRAP_BIN` | Absolute path to Bubblewrap. By default each Codex installation uses its own bundled `codex-resources/bwrap`. Set this explicitly for research and analysis on a Pi-only host. |
| `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL`, `HG_CUSTOMIZATION_API_KEY` | Pi uses the configured customization model. The default DeepSeek profile enables high thinking. |
| `HG_CUSTOMIZATION_PI_WIRE_API` | Use `openai-completions` (default) or `openai-responses` for customization and review sessions. This setting has no effect on the answering harness. |
| `HG_CUSTOMIZATION_ACTOR_MODEL`, `HG_CUSTOMIZATION_ACTOR_BASE_URL`, `HG_CUSTOMIZATION_ACTOR_API_KEY` | Use the same model for the original and customized versions. Codex uses streaming Responses. Pi uses streaming Chat Completions. The official GLM service's `/api/paas/v4` root maps to `/api/v1/responses` for Codex. |
| `HG_CUSTOMIZATION_PYTHON` | Python executable for Console. Defaults to `python3`. |
| `HG_CUSTOMIZATION_DIR` | Private state directory, owned by the service account with permissions 0700. Defaults to `~/.local/share/harnessgrad/customization`. Use a local filesystem that supports SQLite WAL. |
| `HG_CUSTOMIZATION_CONCURRENCY` | Optional positive number of concurrent runs. Waiting in the queue consumes no execution time. |
| `HG_CUSTOMIZATION_TIMEOUT_SECONDS` | Optional time budget for each start or explicit resume, including model calls, trials, verification and installation. No overall deadline by default. Console shows [time remaining and queue time](RECOVERY.md#waiting-for-a-slot) separately. |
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

## Discover plugins

Open [Plugin library → Discover plugins](http://127.0.0.1:4460/plugins.html?discover=1). Search by public keyword or paste a GitHub URL. Select components to inspect and import as drafts. **Plugin sources** controls which directories and marketplaces can be queried. The customization agent can independently inspect and try eligible versions in its own run. Agent imports never publish a library entry. See [sources, eligibility and recovery](LIBRARY.md#发现第三方插件).

## Configure models and network

Open [Customization settings](http://127.0.0.1:4460/domain.html?settings=1) through **Settings → Customize Harness** or **Models & network** in the composer. Each tab can be restored to the service startup values. Save applies the edited tabs together. Active or queued runs must finish or pause before saving. A stale tab must reload the settings before saving.

- The customization model uses the selected Chat Completions or Responses protocol. The answer model uses Codex's Responses endpoint or Pi's Chat Completions endpoint. Select the intended harness for the test.
- **Test** sends a small request with the current draft. It can incur charges. Testing a model checks for a complete streamed response. Testing search uses the selected search API or checks for native search activity in a model response. No task content goes into these probes. Testing does not save changes or guarantee that an entire harness run will succeed.
- **Model-native search** can be tried through a relay with a known model and protocol. **Unverified** lets you run directly or test the exact configuration first. [Search states and examples](RESEARCH.md#model-native-search)
- **Network & proxy** controls online research. Turning off web search alone leaves public downloads and literature lookup available. The proxy field checks syntax only. A blank value selects direct access. Model calls and independent search APIs keep their own connections.
- Saved overrides live in `HG_CUSTOMIZATION_DIR/settings.json` (owner only, `0600`). The service stores explicitly entered keys in plaintext in this file, keeps inherited keys in the launch environment and returns only key presence to the browser. Changing service addresses requires providing the appropriate key. A service restart reapplies the overrides. The [backup](BACKUP.md) excludes this file.

Treat the Console as a trusted single-user interface. Anyone able to use this service can configure it and make billable calls. Keep it private.

## Choosing components

The sidebar and command palette open the [plugin library](http://127.0.0.1:4460/plugins.html) for customization. Browse files and notices, or choose **Import & manage** to inspect a source, check dependencies, import drafts and publish reviewed versions. Pick a run to include components shared with that project. The [standalone package browser](http://127.0.0.1:4460/plugins.html?library=standalone) shows the packages used by the [standalone plugin CLI](../harness-plugins.md).

Open **Available components** below the prompt to filter the catalog by type. The answering harness determines which components the agent can use. The agent can select a published version, adapt it or create a component for the task. Console shows the version, entry file, dependencies and observed use. Use **Compare without this component** for a separate check when no other component requires it.

| Component | What changes in the project | Answering harness |
| --- | --- | --- |
| Skill (`skill`) | Task-specific procedure, optionally with Python helpers or imported Node.js helpers | Codex and Pi |
| Shared tool (`tool`) | A Python command other components can depend on | Codex and Pi |
| Project instruction (`instruction`) | A standing rule loaded from the project's `AGENTS.md` at startup | Codex and Pi |
| Reference (`reference`) | A read-only lookup file under `references/` | Codex and Pi |
| Template (`template`) | A reusable output layout under `assets/` | Codex and Pi |
| Local MCP server (`mcp`) | A Python stdio service called through the native MCP client | Codex |

For example, a project rule can require preserving the leading zeros of a station ID. A separate service can convert a local timestamp to UTC. This keeps the site's policy separate from a reusable calculation. Check the [installation instructions](DELIVERY.md) when transferring a project to another machine.

## What a run means

1. Describe the reusable behavior. A public trial, reference text and separate acceptance checks are optional. Paste text or import UTF-8 TXT, Markdown or CSV into the reference field. The reference can be incorporated into delivered files. Keep anything that must stay out of the plugin in the separate acceptance fields.
2. The main Pi session decides when to request missing rules, consult the component library, recall project results, read shared methods, look up literature, retrieve original documents or analyze saved files with isolated Python. Questions stop the current run. A reply creates a linked version. Prior project records remain available.
3. The agent requests a public trial. Separate Pi sessions supply missing inputs or expectations and review generated cases. In specified mode the service executes user-supplied exact answers and file checks directly. The starting harness uses the selected baseline or a fresh project. A disputed user-supplied trial with an explicit expected result can still run. Its review warning prevents automatic recommendation.
4. [Trial diagnostics and independent implementation review](DIAGNOSIS.md) separate observations, predictions and counterexamples. Based on those results the agent can submit a complete combination, retain or remove components, revise a component, add a targeted trial, remove several components together or swap catalog versions in a controlled comparison or select the original. The service runs the selected harness in a fresh project per answer and returns visible evidence. It reuses completed public results for identical combinations. An earlier candidate must have tried every added public case before selection.
5. For additional generated cases the input writer receives earlier daily requests, the intended variation and any correction hint. The evaluator receives the fixed input and business requirements and cannot edit the input. A separate reviewer checks the evidence, task wording, information provided to the actor, difference from previous cases, expected answer and format. The initial trial may be generated from the requirements when no example is supplied. Model review can miss mistakes. Check which rules actually appeared in the task.
6. Select the acceptance goal in Console or set `policy` on the request. The service uses the same answering model and harness version on both sides. As a baseline you can choose a reinstalled delivery for the same project, harness and version. Keeping that baseline preserves its existing ZIP.
7. Text grading uses either exact matching or independent grading of anonymous answers. File checks use the submitted files. Earlier confirmed public tasks are also replayed when the requirements match and their evidence is available. Repeated answers can reuse a grade.

| Goal | What permits a positive decision |
|---|---|
| `trial` | Display the result for inspection. No recommendation. A trial with no reference answer can be shown without grading. |
| `specified` | Pass all applicable user checks. Report generated probes separately. This makes no claim about unseen inputs. |
| `repair` | Reproduce and fix the original failure, preserve a different previously passing case and pass the other included checks. |
| `independent` (default) | Pass the public and reserved checks, account for each identified condition, show an improvement with confirmed component use on a fresh independent task and have determinate, undisputed results. |

In independent mode the main agent can request background preparation while developing plugins. A separate Pi session uses a private workspace to collect evidence, compute expectations and fill specific gaps. The reviewer saves per-condition opinions and checks the main agent's research separately from the answering harness's actions. Console groups its findings by the user's original requirements. Checks that need more evidence stay with the evaluator. A failed private check or regression can return control to the main agent. The author receives a failure category, the affected goal excerpt when available, previous plugin versions and public results. Private prompts, individual answers and grading notes stay with the evaluator. Pi may design a new public probe, change the combination, ask a question or keep an earlier version. Selecting a reviewed version again reuses its locked checks. Revisions keep old misses as private regression cases. Independent acceptance also requires fresh evidence. Inputs already tried in the project cannot count as new evidence. An exact replay has the same prompt, input file paths and bytes. The task reviewer identifies disguised replays and records which requirements a held-out task checks. A fixed rule can be checked independently on a different input. New branches and boundary cases guide further testing. The evaluator records what information both versions receive and which knowledge the plugin should supply. The reviewer also checks that the raw materials support the task without giving away the solution. No automatic statistical threshold is applied.

[Independent evidence](EVIDENCE.md) links requirements to the cases that tested them. It also distinguishes component inspections, private calculations, observed execution and source checks. A [controlled comparison](CONTRASTS.md) keeps the checks, harness and model fixed while changing components. A required dependency must remain available. The report shows per-case changes and which affected components were observed.

[Delivery checks](DELIVERY.md) read the ZIP back, verify all installed components on the selected harness, rerun each passing public trial when available and check removal. A failed check blocks publication. Missing replay evidence is marked explicitly. Review the actual answers, files, limitations and dependencies before choosing a version. Selection records the choice in this project and leaves the user's installed harness untouched.

For small fixes the main agent can [edit exact fragments and compare revisions](DIAGNOSIS.md#revising-a-small-part-of-a-component). The reviewer can compare a selected component against the [originals inspected in that run](EVIDENCE.md). The [comparison view](CONTRASTS.md) distinguishes individual changes from combined changes and shows disagreement across measured replays.

## Working with files

In a trial or independent check, enter a prompt and add UTF-8 or binary files. For example, upload `orders.csv` as input and the expected `out.csv` as output. Use distinct relative paths. Place delivery instructions in the prompt and reusable rules in the goal. The actor sees the read-only inputs and requested output names. Expected contents and scoring rules stay out of its prompt and workspace. A chat reply alone cannot satisfy a file check.

The checker requires the exact set of delivered files. Choose a [comparison rule for each output](FILE-TASKS.md). CSV and JSON support an optional unique key and numeric tolerances. Other text defaults to character-by-character comparison. Binary files such as PNG are compared byte for byte. Use `/tmp` for scratch work. In a Pi trial, the file tools and shell share that task’s scratch files. Open a comparison in Console to download both sets of outputs and locate the first mismatch in each failed file.

When generating a follow-up text file task the service separates input variation, expected output and review. Check that the stated rules cover the new records. A new prompt can exercise different behavior even when the task has only output files. For binary files, supply a separate check to demonstrate a new scenario.

## Continuity and sharing

- **Pause** preserves the run. **Continue** checks model names, service endpoints, customization protocol and installed harness version. After an unexpected exit, [queued work](QUEUE.md) that was never claimed resumes in order. Claimed work waits for an explicit resume. A normal shutdown pauses both. A user can also resume recoverable failed runs. **Stop** ends the run.
- A checkpoint can contain downloaded sources, public comparisons, candidate files, selection, independent checks and completed answers and grades. Resuming planning starts a new Pi session with the saved public context. A pending validation or reinstall can proceed directly. A request interrupted before its result was saved may be issued and billed again. Time spent paused is excluded from elapsed time.
- The customization agent can save, revise, find and apply methods with instructions or optional offline Python scripts, or record experience. Scripts require a successful example on each approved version and project. Changed requirements trigger review of rule-dependent entries. These stay in the project unless a user approves sharing a specific revision. Updating a shared item makes the new revision private. The separate component library stores installable components for answering. Importing a verified delivery creates a draft. Review it before publishing privately or to a project library. Public release export prepares an index and archives for manual hosting.

## Where decisions live

| Module | Responsibility |
|---|---|
| [Coordinator](../../customization/src/coordinator.ts) and [Pi worker](../../customization/src/planner-worker.ts) | Run the main session, deliver tool results, reject premature selection and record the decision path. |
| [Trials](../../customization/src/trials.ts) and [case review](../../customization/src/task-review.ts) | Separate public feedback, private checks, corrections and requests for business decisions. |
| [Experiments](../../customization/src/experiment.ts) and [recommendation](../../customization/src/decision.ts) | Execute the selected harness, grade, detect regressions and state what the evidence supports. |
| [Project memory](../../customization/src/project-memory.ts) | Search completed public examples and candidate details from the same project. Changes to the rules limit what can be recalled. |
| [Delivery](../../customization/src/delivery.ts) and [storage](../../customization/src/records.ts) | Reinstall a bundle and publish its ZIP and result together. |

## Runtime and data

The TypeScript service owns orchestration, the SQLite store and model clients. Console uses a private Unix socket. The main Pi session uses multiple tools. Task writing, review and grading use isolated sessions with restricted submission tools. They may share the same underlying model. Python analysis uses Linux Bubblewrap, the configured Python 3 runtime and libseccomp, without network or access to project files. Both answering harnesses can run shell tools and Python 3 in an isolated workspace. A fresh home and project are created for each answer. The network namespace only exposes the configured model bridge. No host API key is installed in the project. The provider receives the material required for its role. Model calls can incur charges.

SQLite stores submitted inputs, raw final answers, selected files, visible decisions, tool arguments selected for display, retained successful analysis code and results, retained abstracts, command labels, timestamps and ZIP bytes. The plugin writer cannot access private acceptance cases. Console shows progress while the review runs and releases completed review material when the run finishes with a delivery or retains the starting version. The database contains private work in progress. Command labels omit arguments other than recognized bundle paths. Usage covers reported Pi decisions and excludes answering-model usage. The service streams saved activity and changed fields to Console over SSE. Each answering-model request reports the wait for a response, first received data and transport end. These events omit the streamed text. A closed stream alone does not establish that the harness finished the task. Closing a tab does not cancel a run. Use the [offline backup command](BACKUP.md) while the service is stopped. Back up any external project library separately.

Use a private port and trusted single-user Linux deployment. Do not submit secrets or untrusted executable material. The local answer profile mounts the Skill tree read-only and provides a 64 MiB temporary filesystem each for `/work`, `/home` and `/tmp`. The `prlimit` process ceiling of 2048 counts the real user ID. These deployment limits provide neither multi-tenant isolation nor a CPU or spending quota. Review generated code before running a downloaded bundle outside the sandbox.

## Checks

From a temporary directory outside the checkout, with `repo` set to the absolute checkout path, run the following.

```sh
pnpm --dir "$repo/customization" typecheck
node --test "$repo"/customization/test/*.test.ts
npm --prefix "$repo/console/frontend" test
npm --prefix "$repo/console/frontend" run typecheck
```

Tests use synthetic inputs and local provider fixtures. Set `HG_CODEX_BIN`, `HG_CUSTOMIZATION_PI_BIN` and `HG_CONSOLE_HARNESS_INSTALL_ROOT` to include the native runtime tests. Otherwise the corresponding native checks are skipped.
