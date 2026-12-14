# Quick customization in Console

Pi runs the customization session. Choose **Codex or Pi** separately as the answering harness and pick an installed version. The session can investigate a task, run trials, create Skills with Python helpers, compare combinations and select a version for independent checks. It can also keep the original harness or ask for missing information. Console shows decisions, answers, delivered files and the project ZIP.

- [Methods and experience](MEMORY.md) for the customization agent
- [Public research, downloads and offline analysis](RESEARCH.md)
- [Python helpers](SCRIPTS.md) for the answering harness
- [Skill import, updates and release](catalog/README.md)

## Run locally

Use a Linux host with unprivileged user namespaces, Bubblewrap, a working Console Python environment, Node.js 26 and pnpm 12. The tested combination is Node.js 26.15.0, pnpm 12.29.0, the Pi 1.10.0 npm SDK for customization, and native Pi 1.10.0 and Codex CLI 0.177.3 installations for answering. Keep the Codex vendor directory intact. The isolated runner expects the Linux layout with `/usr/lib`, `/usr/lib64` and common utilities under `/usr/bin`.

From the repository root, set the following environment variables through your process manager or local shell. Credentials belong only on the host. The preview reads its process environment on startup, independently of the full workflow's Console settings.

| Variable | Purpose |
|---|---|
| `HG_CUSTOMIZATION_PI_BIN` | Absolute path to the installed Pi 1.10.0 executable, e.g. the npm prefix's `node_modules/.bin/pi` |
| `HG_CODEX_BIN` | Optional preferred Codex installation. Set the absolute path to the native Linux executable under `vendor/<target>/bin/codex` |
| `HG_CONSOLE_HARNESS_INSTALL_ROOT` | Absolute installation root for Codex and native Pi, with installation receipts. Configure this or `HG_CODEX_BIN` so at least one answering harness is available. The npm SDK alone does not register an answering installation. |
| `HG_PLUGIN_LIBRARY`, `HG_PREVIEW_CATALOG_DIR`, `HG_PREVIEW_LOCAL_CATALOG` | Optional local library and reviewed catalog override. See [catalog configuration](catalog/README.md). |
| `HG_BWRAP_BIN` | Absolute path to Bubblewrap. The launcher uses the bundled `codex-resources/bwrap` when `HG_CODEX_BIN` is set. Set this explicitly for research and analysis on a Pi-only host. |
| `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL`, `HG_CUSTOMIZATION_API_KEY` | Pi uses the DeepSeek Flash Chat Completions profile with high thinking. Use a compatible endpoint. |
| `HG_CUSTOMIZATION_ACTOR_MODEL`, `HG_CUSTOMIZATION_ACTOR_BASE_URL`, `HG_CUSTOMIZATION_ACTOR_API_KEY` | Use the same model for the original and customized versions. Codex uses streaming Responses. Pi uses streaming Chat Completions. The official GLM service's `/api/paas/v4` root maps to `/api/v1/responses` for Codex. |
| `HG_PREVIEW_PYTHON` | Python executable for Console. Defaults to `python3`. |
| `HG_PREVIEW_DIR` | Private state directory. Defaults to `~/.local/share/harnessgrad/preview`. Use a local filesystem that supports SQLite WAL. |
| `HG_PREVIEW_TIMEOUT_SECONDS` | Optional time budget for each start or explicit resume, including model calls, trials, verification and installation. Unset by default. |
| `HG_CUSTOMIZATION_RESEARCH` | By default Pi can query Crossref and download public HTTPS sources over IPv4. Set to `off` to disable network research. The [research guide](RESEARCH.md) covers the optional Brave Web Search API and `HG_PREVIEW_DOWNLOAD_BYTES`. |
| `HG_PREVIEW_ANALYSIS_MEMORY_MIB`, `HG_PREVIEW_ANALYSIS_SCRATCH_MIB` | Address space and scratch space for each isolated Python analysis. Defaults are 256 MiB and 64 MiB. |
| `HG_PREVIEW_ANALYSIS_TIMEOUT_MS`, `HG_PREVIEW_ANALYSIS_OUTPUT_BYTES` | Optional single analysis deadline and combined stdout and stderr limit. Defaults are the remaining workflow time and Node’s binary stream high-water mark. |
| `HG_CONSOLE_RUNS` | Optional existing directory for the legacy experiment browser. Otherwise the launcher provides an empty directory under the preview state directory. |

```sh
pnpm --dir customization install --frozen-lockfile --ignore-scripts
node customization/src/main.ts 4460
```

The launcher starts the local Console and connects it to the TypeScript service over a private Unix socket. Open [Quick customization](http://127.0.0.1:4460/domain.html?preview=1). Starting only `console/server.py` leaves the preview service unavailable. After editing the frontend, rebuild the checked-in assets in `console/frontend` with `npm ci` and `npm run build`.

## What a run means

1. Describe the reusable behavior. A public trial, reference text and separate acceptance checks are optional. Paste text or import UTF-8 TXT, Markdown or CSV into the reference field. The reference can be incorporated into delivered files. Keep anything that must stay out of the plugin in the separate acceptance fields.
2. The main Pi session decides when to request missing rules, consult the Skill library, recall project results, read shared methods, look up literature, retrieve original documents or analyze saved files with isolated Python. Questions stop the current run. A reply creates a linked version. Prior project records remain available.
3. The agent requests a public trial. Separate Pi sessions supply any missing task or expected result and check the case. The original harness runs without project Skills. A disputed user-supplied trial with an explicit expected result can still run. Its review warning prevents automatic recommendation.
4. Based on those results the agent can submit a complete combination, retain or remove components, revise a Skill or its Python helper, add a targeted trial, drop one Skill in a separate comparison or select the original. The service runs the selected harness in a fresh project per answer and returns visible evidence. It reuses completed public results for identical combinations. An earlier candidate must have tried every added public case before selection.
5. For additional generated cases the input writer receives earlier daily requests, the intended variation and any correction hint. The evaluator receives the fixed input and business requirements and cannot edit the input. A separate reviewer checks the evidence, task wording, information provided to the actor, difference from previous cases, expected answer and format. The initial trial may be generated from the requirements when no example is supplied. Model review can miss mistakes. Check which rules actually appeared in the task.
6. Once the agent selects a version, the evaluator uses the private cases supplied by the user or creates a fresh case. The plugin writer never sees the private cases, answers or grades. Previously tried private inputs and checks of the same scenario do not count as fresh evidence. A user-specified check that covers an existing branch still runs. Reusing the same public prompt as a private input is rejected. Similarity beyond normalized text depends on model judgment.
7. Both sides use the same answering model and harness version. Exact text checks compare the complete string. Other text checks use independently graded anonymous answers. File tasks compare the actual output files. Repeated answers can reuse the same grade. Earlier confirmed public examples are checked again when requirements and reference material match. A user can also retry a saved bundle with new input or replay a controlled removal against the complete bundle.
8. A recommendation requires a new validation, determinate grades, all checks passing, no disputed trials and a confirmed Skill read on an improved task. A read alone cannot establish causation. A recommendation does not imply statistical significance or improvement on every new case. Selecting a project version records the choice in Console and leaves the user's installation untouched.
9. A candidate ZIP becomes available after the selected harness recognizes and enables every expected Skill at its intended location in a clean project. It contains `skills/`, installation and removal instructions, provenance, results and limitations. The original needs no ZIP. Review the files before copying them to a project.

## Working with files

In a trial or independent check, enter a prompt and add UTF-8 files. For example, upload `orders.csv` as input and the expected `out.csv` as output. Use distinct relative paths. Place delivery instructions in the prompt and reusable rules in the goal. The actor sees the read-only inputs and requested output names. The expected file contents stay with the evaluator. A chat reply alone cannot satisfy the file check.

The checker compares the exact set of delivered files. CSV checks compare cells in row order, preserving leading zeros. JSON checks compare typed values, ignore object key order and reject duplicate keys. Other UTF-8 files are compared character by character. Use `/tmp` for scratch work. Binary outputs and tasks requiring a running external application need a different evaluator. Open a comparison in Console to download the files on each side and inspect the first mismatch.

When generating a follow-up file task the service separates input variation, expected output and review. Check that the stated rules cover the new records. For tasks with only output files, supply a separate check to demonstrate a new scenario.

## Continuity and sharing

- **Pause** preserves the run. **Continue** requires the same model names and installed harness version. On service restart, recoverable unfinished runs wait for an explicit resume. A user can also resume recoverable failed runs. **Stop** ends the run.
- A checkpoint can contain downloaded sources, public comparisons, candidate files, selection, independent checks and completed answers and grades. Resuming planning starts a new Pi session with the saved public context. A pending validation or reinstall can proceed directly. A request interrupted before its result was saved may be issued and billed again. Time spent paused is excluded from elapsed time.
- The customization agent can save, revise, find and apply text methods or record experience. These stay in the project unless a user approves sharing a specific revision. Updating a shared item makes the new revision private. The separate Skill library stores installable components for answering. Importing a verified delivery creates a draft. Review it before publishing privately or to a project library. Public release export prepares an index and archives for manual hosting.

## Where decisions live

| Module | Responsibility |
|---|---|
| [Coordinator](src/coordinator.ts) and [Pi worker](src/planner-worker.ts) | Run the main session, deliver tool results, reject premature selection and record the decision path. |
| [Trials](src/trials.ts) and [case review](src/task-review.ts) | Separate public feedback, private checks, corrections and requests for business decisions. |
| [Experiments](src/experiment.ts) and [recommendation](src/decision.ts) | Execute the selected harness, grade, detect regressions and state what the evidence supports. |
| [Project memory](src/project-memory.ts) | Search completed public examples and candidate details from the same project. Changes to the rules limit what can be recalled. |
| [Delivery](src/delivery.ts) and [storage](src/records.ts) | Reinstall a bundle and publish its ZIP and result together. |

## Runtime and data

The TypeScript service owns orchestration, the SQLite store and model clients. Console uses a private Unix socket. The main Pi session uses multiple tools. Task writing, review and grading use isolated sessions with restricted submission tools. They may share the same underlying model. Python analysis uses Linux Bubblewrap, system Python 3 and libseccomp, without network or access to project files. Both answering harnesses can run shell tools and Python 3 in an isolated workspace. A fresh home and project are created for each answer. The network namespace only exposes the configured model bridge. No host API key is installed in the project. The provider receives the material required for its role. Model calls can incur charges.

SQLite stores submitted inputs, raw final answers, selected files, visible decisions, tool arguments selected for display, submitted analysis code and results, retained abstracts, command labels, timestamps and ZIP bytes. Private acceptance cases are withheld from the plugin writer. People with Console or storage access can read them. Command labels omit arguments other than recognized bundle paths. Usage covers reported Pi decisions and excludes answering-model usage. The service streams persisted snapshots over SSE. Closing a tab does not cancel a run. Back up the state directory including SQLite databases, the Skill library and `sources/` together when the service is stopped. Back up any external project library separately.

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
