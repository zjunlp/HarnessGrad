# Quick customization in Console

A Pi session can investigate a task, try Codex, choose or write Skills, add tests, remove a component, compare versions and select one for independent checks. It can also keep the original Codex or ask for missing information. Console displays each decision, the actual answers and the files in a tested project ZIP.

## Run locally

Use a Linux host with unprivileged user namespaces, Bubblewrap, a working Console Python environment, Node.js 26 and pnpm 12. The tested combination is Node.js 26.15.0, pnpm 12.29.0, Pi 1.10.0 from npm and the native Codex CLI 0.177.3 distribution. Keep the Codex vendor directory intact. The isolated runner expects the Linux layout with `/usr/lib`, `/usr/lib64` and common utilities under `/usr/bin`.

From the repository root, set the following environment variables through your process manager or local shell. Credentials belong only on the host. The preview reads its process environment on startup, independently of the full workflow's Console settings.

| Variable | Purpose |
|---|---|
| `HG_CUSTOMIZATION_PI_BIN` | Absolute path to the installed Pi 1.10.0 executable, e.g. the npm prefix's `node_modules/.bin/pi` |
| `HG_CODEX_BIN` | Absolute path to the native Linux executable under `vendor/<target>/bin/codex` |
| `HG_CONSOLE_HARNESS_INSTALL_ROOT` | Optional directory containing installed Codex versions and installation receipts. The UI lists usable versions, preferring `HG_CODEX_BIN`. |
| `HG_PLUGIN_LIBRARY`, `HG_PREVIEW_CATALOG_DIR`, `HG_PREVIEW_LOCAL_CATALOG` | Optional local library and reviewed catalog override. See [catalog configuration](catalog/README.md). |
| `HG_BWRAP_BIN` | Optional absolute path to Bubblewrap. Defaults to Codex's adjacent `codex-resources/bwrap` |
| `HG_CUSTOMIZATION_MODEL`, `HG_CUSTOMIZATION_BASE_URL`, `HG_CUSTOMIZATION_API_KEY` | Pi uses the DeepSeek Flash Chat Completions profile with high thinking. Use a compatible endpoint. |
| `HG_CUSTOMIZATION_ACTOR_MODEL`, `HG_CUSTOMIZATION_ACTOR_BASE_URL`, `HG_CUSTOMIZATION_ACTOR_API_KEY` | Both Codex instances use the same streaming Responses service. The official GLM service's `/api/paas/v4` root maps to `/api/v1/responses`. |
| `HG_PREVIEW_PYTHON` | Python executable for Console. Defaults to `python3`. |
| `HG_PREVIEW_DIR` | Private state directory. Defaults to `~/.local/share/harnessgrad/preview`. Use a local filesystem that supports SQLite WAL. |
| `HG_PREVIEW_TIMEOUT_SECONDS` | Optional time budget per full run, including model calls, trials, verification and the installation check. If unset, there is no added workflow deadline. Use Cancel to stop the run. |
| `HG_CUSTOMIZATION_RESEARCH` | Set to `off` to omit the two [Crossref tools](RESEARCH.md). The default permits direct IPv4 requests to Crossref. Queries may reveal sensitive details. |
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
2. The main Pi session decides when to ask for missing business rules, consult the [Skill catalog](catalog/README.md), look up previous public results from the same project, search Crossref for abstracts or run isolated Python. Questions stop the current run. A reply creates a linked version. Prior project records remain available.
3. The agent requests a public trial. Separate Pi sessions supply any missing task or expected result and check the case. The selected Codex runs without project Skills. A disputed user-supplied trial with an explicit expected result can still run. Its review warning prevents automatic recommendation.
4. Based on those results the agent can submit a complete combination, retain or remove components, revise a text Skill, add a targeted trial, drop one Skill in a separate comparison or select the original. The service runs Codex in a fresh project per answer and returns visible evidence. It reuses completed public results for identical combinations. An earlier candidate must have tried every added public case before selection.
5. For additional generated cases the input writer receives earlier daily requests, the intended variation and any correction hint. The evaluator receives the fixed input and business requirements and cannot edit the input. A separate reviewer checks the evidence, task wording, information provided to the actor, difference from previous cases, expected answer and format. The initial trial may be generated from the requirements when no example is supplied. Model review can miss mistakes. Check which rules actually appeared in the task.
6. Once the agent selects a version, the evaluator uses the private cases supplied by the user or creates a fresh case. The plugin writer never sees the private cases, answers or grades. Previously tried private inputs and checks of the same scenario do not count as fresh evidence. A user-specified check that covers an existing branch still runs. Reusing the same public prompt as a private input is rejected. Similarity beyond normalized text depends on model judgment.
7. Selected and original Codex use the same answering model and version. Exact checks compare the complete string. Other checks use independently graded anonymous answers. Repeated answers can reuse the same grade. Earlier confirmed public examples are checked again when requirements and reference material match. A user can also retry a saved bundle with new input or replay a controlled removal against the complete bundle.
8. A recommendation requires a new validation, determinate grades, all checks passing, no disputed trials and a confirmed Skill read on an improved task. A read alone cannot establish causation. A recommendation does not imply statistical significance or improvement on every new case. Selecting a project version records the choice in Console and leaves the user's installation untouched.
9. A candidate ZIP becomes available after the selected Codex recognizes and enables every expected Skill at its intended location in a clean project. It contains `skills/`, installation and removal instructions, provenance, results and limitations. The original needs no ZIP. Review the files before copying them to a project.

## Where decisions live

| Module | Responsibility |
|---|---|
| [Coordinator](src/coordinator.ts) and [Pi worker](src/planner-worker.ts) | Run the main session, deliver tool results, reject premature selection and record the decision path. |
| [Trials](src/trials.ts) and [case review](src/task-review.ts) | Separate public feedback, private checks, corrections and requests for business decisions. |
| [Experiments](src/experiment.ts) and [recommendation](src/decision.ts) | Execute Codex, grade, detect regressions and state what the evidence supports. |
| [Project memory](src/project-memory.ts) | Search completed public examples and candidate details from the same project. Changes to the rules limit what can be recalled. |
| [Delivery](src/delivery.ts) and [storage](src/records.ts) | Reinstall a bundle and publish its ZIP and result together. |

## Runtime and data

The TypeScript service owns orchestration, the SQLite store and model clients. Console uses a private Unix socket. The main Pi session uses multiple tools. Task writing, review and grading use isolated sessions with restricted submission tools. They may share the same underlying model. Python analysis uses Linux Bubblewrap, system Python 3 and libseccomp, without network or access to project files. Answering Codex can run shell tools and Python 3 in an isolated workspace. A fresh home and project are created for each answer. The network namespace only exposes the configured model bridge. No host API key is installed in the project. The provider receives the material required for its role. Model calls can incur charges.

SQLite stores submitted inputs, raw final answers, selected files, visible decisions, tool arguments selected for display, submitted analysis code and results, retained abstracts, command labels, timestamps and ZIP bytes. Private acceptance cases are withheld from the plugin writer. People with Console or storage access can read them. Command labels omit arguments other than recognized bundle paths. Usage covers reported Pi decisions and excludes answering-model usage. The service streams persisted snapshots over SSE. Closing a tab does not cancel a run. After a service restart, interrupted work is marked failed and no paid requests are silently replayed.

Use a private port and trusted single-user Linux deployment. Do not submit secrets or untrusted executable material. The local answer profile mounts the Skill tree read-only and provides a 64 MiB temporary filesystem each for `/work`, `/home` and `/tmp`. The `prlimit` process ceiling of 2048 counts the real user ID. These deployment limits provide neither multi-tenant isolation nor a CPU or spending quota. The preview handles text inputs and text answers. It does not provide public plugin publishing, arbitrary website or PDF retrieval, standalone script generation, arbitrary file scoring or other base harnesses.

## Checks

From a temporary directory outside the checkout, with `repo` set to the absolute checkout path, run the following.

```sh
pnpm --dir "$repo/customization" typecheck
node --test "$repo"/customization/test/*.test.ts
npm --prefix "$repo/console/frontend" test
npm --prefix "$repo/console/frontend" run typecheck
```

Tests use synthetic inputs and local provider fixtures. Set `HG_CODEX_BIN` and `HG_CUSTOMIZATION_PI_BIN` to include the native runtime tests. Otherwise the corresponding native checks are skipped.
