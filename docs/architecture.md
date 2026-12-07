# Repository architecture

This is the repository map for the current source tree. Start with the
[area map](#area-map), then follow the links to implementation files. The
[interface specification](../INTERFACE.md) defines the measurement contract;
this page describes where its implementation lives and which way dependencies
should point.

Navigate: [areas](#area-map) · [execution runtime](#runtime-navigation) ·
[datasets](#dataset-navigation) · [import edges](#observed-import-edges-and-exceptions) ·
[known structural problems](#known-structural-problems).

`A -> B` means **A depends on B**, not that data flows from A to B. A
**leaf/contract** provides shared definitions or low-level helpers without
importing repository consumers. A **consumer** composes those definitions or
executes work. These are module-level roles: a package name alone does not
establish a boundary. The allowed directions below are maintenance rules;
[observed exceptions](#observed-import-edges-and-exceptions) are called out
explicitly rather than presented as a clean, enforced layering.

Platform consumers use the canonical `harnessgrad.core.components`, `harnessgrad.evidence_reports`, `harnessgrad.provenance`, `harnessgrad.execution` coordination and Python runtime utilities, and `tools.analysis` paths; some original paths remain temporary compatibility entry points; removed imports are listed in the [migration guide](import-migration.md). Dataset scaffolds, some operator tools and checkpoint helpers retain selected aliases where execution and file-mount boundaries need separate review.

The enforced dependency directions, the observed import edges and their reviewed
exceptions are recorded separately in [import direction](import-direction.md),
with an automated guard in `tests/quality/test_import_direction.py`.

## Area map

| Area | Purpose and entry points | Role | Allowed dependency direction |
| --- | --- | --- | --- |
| [Root entry points](../driver.py) | `driver.py` delegates argument parsing and selected-dataset planning, then composes scheduling, measurement and recording. [install.sh](../install.sh) provisions/checks prerequisites. | Consumers/composition roots. | `driver -> harnessgrad` orchestration/loops, `eval`, dataset registry, `ckpt` and operational helpers. Lower layers must not depend on the driver to implement ordinary execution. |
| [harnessgrad/core/](../harnessgrad/core/) | Workflow-neutral harness declarations and edit attribution in [components.py](../harnessgrad/core/components.py), a read-only [harness description](../harnessgrad/core/harness.py), static code diagnostics in [code_metrics.py](../harnessgrad/core/code_metrics.py), portable source snapshots in [snapshot.py](../harnessgrad/core/snapshot.py), and scoped readiness facts in [readiness.py](../harnessgrad/core/readiness.py). The old `harnessgrad.components` import is refused with migration guidance. | Leaf/contracts. | Workflow code -> core; core does not import experiment orchestration, scorers, datasets, methods or Console. Declared components and environment kinds are not runtime capability evidence or permissions. |
| [harnessgrad/improvement/](../harnessgrad/improvement/) | Explicit feedback and text-surface contracts and the generic in-memory text-edit proposal stage. | Shared proposal primitives, not a workflow or evaluator. | Workflow -> independent improvement contracts/stages; callers own evidence and adoption. |
| [harnessgrad/customization/text_edit/](../harnessgrad/customization/text_edit/) | Input collection, proposal review and standalone text proposals for selected files. | Standalone editing tools. | Text editing -> independent improvement contracts and stages. The CLI loads the model transport only when generating a proposal. |
| [harnessgrad/customization/workflow/](../harnessgrad/customization/workflow/) | Persistent multi-agent domain customization. Builds or imports development tasks, assembles candidates through plugin changes, evaluates file submissions, and manages recovery and delivery. [Domain customization](domain-customization.md) | Workflow composition above plugin assembly and shared execution. | Domain entrypoint -> workflow -> plugin library and assembly, shared model transport, core snapshots, execution validation and `eval.run.runner.run_one`. Roles receive explicit contexts, and evaluator data stays outside candidate sources. |
| [harnessgrad/runtime/](../harnessgrad/runtime/) | Eight-stage event types, recording, schema/semantic validation and the legacy-method compatibility wrapper; start at [events.py](../harnessgrad/runtime/events.py) and [validator.py](../harnessgrad/runtime/validator.py). | Leaf/contracts, despite the word “runtime.” | Consumers -> these contracts; their modules may use sibling definitions and external libraries, never `eval`, driver, tools or method implementations. The parent initializer resolves its execution facade lazily. |
| [harnessgrad/execution/](../harnessgrad/execution/) | Candidate-owned runtime bindings, Bubblewrap selection, shared slot coordination, run-namespace reservations, trusted budget dispatch, method execution and sandboxing, Harness validation and the explicit tool-call endpoint probe. The old top-level imports are refused with migration guidance. | Execution infrastructure; not scheduling or scoring. | Execution and orchestration -> these utilities. Isolated scorer source files `harnessgrad/paths.py` and `harnessgrad/env_file.py` remain at their original paths. |
| [harnessgrad/execution/python_runtime/](../harnessgrad/execution/python_runtime/) | Managed Python artifact helpers and harness runtime preparation, including container placement. The old top-level imports are refused with migration guidance. | Trusted preparation and admission support. | Runtime orchestration -> these utilities; data-path and sandbox boundaries remain owned by their existing modules. |
| [harnessgrad/datasets/](../harnessgrad/datasets/) | Trusted dataset runtime preparation, provider coordination, provisioning normalization, task-owned Python binding and runtime identity, including H0 preflight. The former top-level runtime import refuses with migration guidance. | Dataset-facing consumer, not a benchmark implementation. | Registry/tools -> provider -> declared dataset runtime and worker protocol; private results stay outside actor input. |
| [harnessgrad/experiment/](../harnessgrad/experiment/) | Experiment recipe parsing, completion classification, split commands, record writing, method-attempt accounting, method-facing evidence projection and recorded scoring/comparability policies. Former top-level paths refuse with migration guidance. | Experiment-specific inputs and reporting; not a generic improvement policy. | Experiment entrypoints and orchestration -> these modules; dataset selection and actual execution remain with their established owners. |
| [harnessgrad/orchestration/](../harnessgrad/orchestration/) | Experiment readiness, environment preparation, dataset selection and run coordination. | Workflow composition, above execution and shared contracts. | Driver and Console -> orchestration -> dataset, execution and provenance services. |
| [harnessgrad/entrypoints/](../harnessgrad/entrypoints/) | Run argument declarations/syntax in [run_parser.py](../harnessgrad/entrypoints/run_parser.py); experiment expansion and configuration help in [experiment_config.py](../harnessgrad/entrypoints/experiment_config.py). | CLI configuration consumers, without execution orchestration. | Driver -> parser -> experiment configuration -> config/experiments; no imports of driver, datasets, runtime or console. |
| [harnessgrad/config/](../harnessgrad/config/) | Typed configuration declarations in [areas.py](../harnessgrad/config/areas.py), loading/snapshots in [loader.py](../harnessgrad/config/loader.py). | Leaf/contracts. | Runtime and orchestration -> config; config -> its own declarations and standard library. No imports back into runtime consumers. |
| [Top-level harnessgrad/*.py](../harnessgrad/) | Platform integration helpers; the former `environments.py` import directs callers to the orchestration layer; the former `methods.py` import now directs callers to the execution layer. | Consumers of `eval/` as an area, with contract aliases and standalone helpers mixed in. **Not a leaf package.** | Orchestration -> `eval`, config/contracts, `ckpt`, dataset registry and lower-level orchestration helpers. Do not infer permission for `eval ->` these orchestration modules. |
| [harnessgrad/orchestration/treatment_workflow.py](../harnessgrad/orchestration/treatment_workflow.py) | Early treatment commitment and runtime-configuration projection. | Run identity coordination, separate from method execution. | Driver -> treatment workflow -> treatment identity and declared improver settings; resume metadata remains caller-supplied. |
| [harnessgrad/orchestration/execution_policy.py](../harnessgrad/orchestration/execution_policy.py) | Direct Harness execution options and staged diagnostic-policy validation. | Run admission coordination, separate from task execution and scoring. | Driver -> execution policy -> existing diagnostic policy and explicit evidence. |
| [harnessgrad/orchestration/preflight.py](../harnessgrad/orchestration/preflight.py) | `--check-only` and `--prepare-only` workflow, with driver-owned callback bindings. | Run readiness and explicit preparation, separate from experiment execution. | Driver -> preflight -> readiness, configuration, namespace and selected metadata; no task execution. |
| [harnessgrad/loops/](../harnessgrad/loops/) | Scheduling in [mode_a.py](../harnessgrad/loops/mode_a.py) and [eval_side.py](../harnessgrad/loops/eval_side.py); Mode B coordination also lives in `driver.py`. There is no `loops/mode_b.py`. | Consumers. | Driver -> loops -> orchestration helpers, `eval.run.runner`, candidate validation and `ckpt`. Runtime primitives must not import schedules. |
| [harnessgrad/provenance/](../harnessgrad/provenance/) | Measurement, baseline, scorer, judge and verification-context identities. The previous top-level imports are refused; dataset runtime identity lives under `harnessgrad.datasets`. | Identity and provenance consumers. | Orchestration/evidence -> provenance; existing data and validation dependencies remain as documented. Directory grouping does not change the measurement contract. |
| [harnessgrad/evidence_reports/](../harnessgrad/evidence_reports/) | Evidence manifest checks, receipt verification, statistics, run summaries and export. The old top-level module imports are refused with migration guidance. | Evidence consumers; not execution or scoring. | Console/tools -> evidence reports -> receipt/schema contracts and selected identity readers. Existing measurement and privacy rules are unchanged. |
| [harnessgrad/store/](../harnessgrad/store/) | Run-record validation, reading and certification in [schema.py](../harnessgrad/store/schema.py). | Leaf/record contract and reader. | Record consumers, validators and web read API -> store; store -> standard library, not execution/scheduling code. |
| [eval/](../eval/) | **Platform execution runtime, despite the name**: task execution, environments, model gateway, verification/scoring, admission, progress and traces. Start at [runner.py](../eval/run/runner.py). | Consumer of low-level contracts/helpers; provider to orchestration. Not a test suite. | Orchestration -> `eval`; `eval` -> runtime peers, config, `ckpt` and external execution backends. Keep method algorithms and scheduling above it. Existing imports from `tools` are listed below. |
| [data/](../data/) | dataset adapters with private assets, platform fixtures, and a separate **scaffolds/** directory for shared platform code. Start at [registry.py](../data/scaffolds/registry.py) and [qa/](../data/scaffolds/qa/). | Mixed: scaffold/contracts, adapter consumers and runtime-consuming controls. **Not a leaf directory.** | Driver/tools -> registry -> selected `data.datasets.<name>` adapter; adapters -> shared scaffolding. Native research conversion is owned by its scaffold and executed in an admitted worker when required. Controls may call `eval`; existing adapter/reporting coupling is listed below. Runtime should consume task/verifier declarations instead of discovering datasets itself. |
| [methods/](../methods/) | External improvement methods and controls, plus shared [protocol.py](../methods/protocol.py), editor/application helpers and per-method `run.py` entry points. | Consumers of method/harness exchange contracts; supplies candidates, not platform scores. | Platform invokes methods through subprocess entry points and JSON/artifacts. Methods -> their own helpers, supplied workspace/channel and declared model/tool dependencies; shared runtime compatibility contracts are available. Do not import method algorithms into the referee. |
| [base_harness/](../base_harness/) | Runnable starting artifacts and the adapters for external harnesses: `loop` (the starting point a method improves), `codex`, `deepseek-harness`, `opencode`, `miniswe`, `openclaw`, `claude-code`, `pi`, `oh-my-pi`, `hermes-agent`, and `oracle` (control). Each has `harness.json` and `agent.py`; [launchable.json](../base_harness/launchable.json) names the subset a study may start from. The platform's **test instruments** are not here: `loop_plain` (the deterministic floor) and `cli_agent` (the generic CLI wrapper) live in [tests/fixtures/base_harness/](../tests/fixtures/base_harness/), since neither is a harness a study may start from and `driver.py:_harness_roots` is what keeps their names resolvable for the tests. See [writing a harness](writing_a_harness.md). | Consumers of task/model/file contracts; measured artifacts, not platform libraries. | Platform stages and executes manifest entry points; harnesses use their own code/dependencies and supplied task/environment contracts. No platform imports of harness implementation code. |
| [eval/ckpt/](../eval/ckpt/) | [git_state.py](../eval/ckpt/git_state.py) stages, commits, restores and materializes harness states and manifests. | Low-level helper leaf, inside the runtime since 2026-10-27 (it was a top-level `ckpt/`). | Driver, orchestration and execution -> `eval.ckpt` -> standard library/external Git. No reverse imports into runtime or orchestration. |
| [tools/](../tools/) | Operator CLIs/services for validation, datasets, model services, setup, reporting and inspection. Result readers and component/benchmark reports live in [tools/analysis/](../tools/analysis/), and optional figure renderers in [tools/visualization/](../tools/visualization/); their former top-level scripts were removed. Harness and runtime preparation tools live in [tools/harness_setup/](../tools/harness_setup/); test selection, execution and quality receipts live in [tools/testing/](../tools/testing/), including `scope.py` and `lane.py`. Some other old script paths remain as compatibility entrypoints; removed paths are listed in the migration guide. [serve_ui.py](../tools/serve_ui.py) is the retained operations service; the UI is [`console/`](../console/). | Mostly consumers, with shared runtime helpers mixed in. Not a leaf area. | Tools -> platform APIs/contracts and artifacts; services may launch driver subprocesses. Runtime reuse of selected helpers already exists, so do not assume a strict one-way `tools -> eval` boundary. |
| [tools/dataset_maintenance/](../tools/dataset_maintenance/) | Dataset scaffold creation, taxonomy, declaration lint, download management, runtime preparation and generated inventory and split documentation. Their original top-level commands remain available; imports are being migrated to the canonical package. | Dataset maintenance, separate from task execution and scoring. | Explicit operators and tests -> maintenance helpers and dataset runtime; downloads and preparation require explicit commands. |
| [tools/diagnostics/](../tools/diagnostics/) | First-use and model tool-call diagnostics. | Explicit operator checks. | First-use uses a mock control; tool-call probing contacts the configured endpoint only when invoked. |
| [tools/validation/](../tools/validation/) | Read-only checks for recorded runs and Harness traces. | Validation tools, not scoring or execution. | Callers provide records or traces; these checks do not launch experiments. |
| [tools/registry_ops/](../tools/registry_ops/) | Dataset blocker registry validation, reviewed proposal application and semantic merge. Existing top-level command and import paths remain available. | Maintenance tools, separate from experiment execution. | Registry maintenance -> registry files and historical evidence; validation is read-only and application is explicit. |
| [tools/studies/](../tools/studies/) | Task-difficulty analysis and task-sensitivity study commands. | Research study tools, separate from result reporting. | Difficulty reads recorded measurements; sensitivity may invoke the experiment evaluator and must be explicitly run. |
| [harnessgrad/improvers/](../harnessgrad/improvers/) | [resolver.py](../harnessgrad/improvers/resolver.py) resolves improver configuration; [improvers.json](../harnessgrad/improvers/improvers.json) catalogs declarations and [skill.md](../harnessgrad/improvers/skill.md) provides default guidance. | Improver configuration, discovery and explicit probes. | Workflow and CLI -> resolver -> configuration and sandbox helpers; declaration files do not execute code. |
| `adapters/`, `web/` | Absent from this checkout. The current operator interface is [console/](../console/). | No current areas to classify. | Execution does not depend on the console frontend. |
| [docs/archive/site-redirect/](archive/site-redirect/) | Historical redirect pages. Pages builds the separate [website branch](https://github.com/zjunlp/HarnessGrad/tree/website) and stages the platform contributor record and experiment preview. | Archived static artifacts. | The experiment runtime is independent of the website. |
| [tests/](../tests/) | [quality/](../tests/quality/) covers platform boundaries/integrations; [runtime/](../tests/runtime/) covers event/budget APIs; [blockers/](../tests/blockers/) and [fixtures/](../tests/fixtures/) hold focused checks and test material. Web also has colocated tests. | Test consumers. | Tests -> subjects under test and fixtures. Production code should not import test helpers; one existing tooling exception is listed below. |
| Historical reports | Operational review and experiment receipts are archived outside the public checkout. | Historical evidence, not executable libraries. | Missing historical receipts must remain explicitly unverified, not treated as current measurements. |
| [docs/](./) and root documentation | Architecture, setup, contributor guidance, contract proposals and onboarding/audit material; [README](../README.md), [INTERFACE](../INTERFACE.md), [DOWNLOADS](../DOWNLOADS.md) and [AGENTS](../AGENTS.md) are root references. | Documentation/reference contracts and evidence. | Readers/contributors -> documentation; documentation links to source/evidence. Schemas and evidence loaded as files are explicit artifact contracts, not executable dependencies. |
| `legacy/` | **Absent in this checkout.** Compatibility wrappers are under `harnessgrad/runtime/`. | No current area to classify. | Do not invent a dependency or migration destination under this name. |

## Runtime navigation

Dataset adapters may opt into a statically declared provider runtime. For this route,
`data/datasets/<name>/runtime.json` is read before importing the adapter;
`harnessgrad/datasets/runtime.py` prepares and verifies its dependency artifact, and
`harnessgrad/datasets/provider.py` launches the trusted
`data/scaffolds/provider_worker.py` under that interpreter. The registry keeps its
existing public API and validators. The QA provider returns public tasks separately
from private answers and resolves only selected execution declarations. This is
dependency isolation for trusted adapter code, not a new security sandbox. Adapters
without a descriptor retain their existing path.

Trusted Python services and scorers can separately opt into
`data/datasets/<name>/execution-runtime.json`. The same stdlib-only
`harnessgrad/datasets/runtime.py` prepares and verifies these artifacts without
importing `eval` or `tools`. CostBench static/dynamic share one execution artifact
for their service and verifier; their loading code stays in platform Python.
`SETUP.tool_relay.python_runtime` and `VERIFY.python_runtime` bind the exact
physical artifact manifest, interpreter and role. Launches resolve the recorded execution artifact and check its interpreter and
configuration. Package inventories are captured at preparation and during legacy migration.
[`python_service.py`](../eval/containers/python_service.py) provides the bound
service's read-only dependencies and private state/environment; the verifier
reuses `runtime_paths` and the existing sandbox. Actor isolation remains separate.
GSM8K's provider descriptor/API and unbound legacy execution routes keep their
existing behavior. Preparation and check commands are documented in
[dataset runtime interfaces](dataset-runtime-interfaces.md#dataset-execution-runtime).
`harnessgrad/datasets/runtime_identity.py` binds the actual loading artifact and
selected task/role execution artifacts into metadata, H0 and curve points.
Cache and progress records use task projections; H0, whole-point reuse and
resume check their recorded identities before accepting old results.
A bounded registry provider session prevents reselecting loading artifacts
between catalog and declaration requests. Legacy records retain their shape;
one missing or mismatched managed identity prevents reuse and paired comparison.
This does not migrate τ³ to managed artifacts or claim system-library closure.

Harness-owned Python dependencies have a separate opt-in path:
`harnessgrad/execution/python_runtime/python_harness_runtime.py` prepares dependency-only, immutable
artifacts from a flat complete lock, using a wheel-only bubblewrap builder.
It reads installed metadata as data and never executes package startup on the
host. `harnessgrad/execution/candidate_runtime.py` binds owned source and dependencies,
controls per-candidate preparation, and admits cache, H0 and resume operations.
`harnessgrad/execution/python_runtime/python_exec_runtime.py` adds explicitly declared image placements:
each pinned image uses its own Python executable bytes and a separate locked venv,
or the bound native artifact when the image explicitly has no Python. The driver
prepares after staging and committing a candidate; native and container
actors launch the selected exact interpreter with isolated startup, read-only runtime
mounts and private task state. Actor paths are not passed to trusted scorers or
services. Dependencies are editable Harness state, so their identity stays
separate from the fixed dataset identity. Every checkpoint keeps its own actor
binding, including all original image placements. Loop and MiniSWE use both routes. Legacy overlays and Bun behavior remain
available to unopted Harnesses.
See [the Harness author contract](writing_a_harness.md#21-managed-python-dependencies)
for supported routes and configuration.

The top-level package remains `eval`. Its implementations are grouped by
concern; package initializers do not import implementations:

| Package | Modules | Responsibility |
| --- | --- | --- |
| [`eval/run/`](../eval/run/) | [`runner.py`](../eval/run/runner.py), [`candidate.py`](../eval/run/candidate.py), [`metrics.py`](../eval/run/metrics.py), [`integrity.py`](../eval/run/integrity.py), [`task_contract.py`](../eval/run/task_contract.py), [`outcomes.py`](../eval/run/outcomes.py) | Task execution, candidate validation, measurement, task contracts and outcome interpretation |
| [`eval/containers/`](../eval/containers/) | [`container.py`](../eval/containers/container.py), [`container_state.py`](../eval/containers/container_state.py), [`sandbox.py`](../eval/containers/sandbox.py), [`harness_runtime.py`](../eval/containers/harness_runtime.py), [`python_service.py`](../eval/containers/python_service.py) | Container execution/state, host sandbox, harness dependency overlays and explicitly bound trusted Python services |
| [`eval/admission/`](../eval/admission/) | [`pilot_admission.py`](../eval/admission/pilot_admission.py), [`artifact_admission.py`](../eval/admission/artifact_admission.py), [`runner_admission.py`](../eval/admission/runner_admission.py), [`scorer_admission.py`](../eval/admission/scorer_admission.py), [`scorer_bundle.py`](../eval/admission/scorer_bundle.py), [`scorer_backend.py`](../eval/admission/scorer_backend.py), [`lifecycle_receipt.py`](../eval/admission/lifecycle_receipt.py) | Pilot, artifact, runner and scorer admission evidence and lifecycle receipts |
| [`eval/service/`](../eval/service/) | [`services.py`](../eval/service/services.py), [`modelgate.py`](../eval/service/modelgate.py), [`unix_model_relay.py`](../eval/service/unix_model_relay.py), [`separated_stdio.py`](../eval/service/separated_stdio.py), [`stepwise_transport.py`](../eval/service/stepwise_transport.py), [`web_gateway.py`](../eval/service/web_gateway.py) | Service lifecycle, model and Web gateways, relay and stepwise/stdio transports |
| [`eval/observe/`](../eval/observe/) | [`console.py`](../eval/observe/console.py), [`progress.py`](../eval/observe/progress.py), [`trace.py`](../eval/observe/trace.py), [`tracing.py`](../eval/observe/tracing.py), [`phases.py`](../eval/observe/phases.py) | Phase vocabulary, console/progress reporting and trace writing/reading |
| [`eval/policy/`](../eval/policy/) | [`diagnostic_policy.py`](../eval/policy/diagnostic_policy.py), [`runtime_policy.py`](../eval/policy/runtime_policy.py), [`appworld_reporting.py`](../eval/policy/appworld_reporting.py), [`gaia_preflight.py`](../eval/policy/gaia_preflight.py), [`gaia_snapshot_attestation.py`](../eval/policy/gaia_snapshot_attestation.py) | Diagnostic/runtime policies, AppWorld reporting and GAIA metadata review |
| [`eval/verification/`](../eval/verification/) | [`verifier.py`](../eval/verification/verifier.py) | Execute declared checks and interpret verdicts |

The grouping follows explicit runtime responsibilities:
`phases` is a dependency-free vocabulary consumed by observation modules;
`harness_runtime` depends on container execution; `stepwise_transport` is a
transport helper; `verifier` composes environment, service and runtime-policy
helpers. `runner` remains the execution composition root. Package-level cycles
still reflect existing cross-concern imports, especially container state using
run contracts and verification. This move does not impose a new dependency DAG.

### Compatibility import paths

All production importers use canonical implementation paths. Former top-level
`eval` imports now refuse with migration guidance. The four retained command
entrypoints listed below still delegate to their canonical implementations.

The former `eval.runner` import now refuses with its `eval.run.runner` replacement; its path remains present for GAIA source-identity-v1 validation. The former `eval.container` import now refuses with its `eval.containers.container` replacement; its path remains present for GAIA source-identity-v1 validation. The former `eval.verifier` import now refuses with its `eval.verification.verifier` replacement; its path remains present for GAIA source-identity-v1 validation. The former `eval.container_state` and `eval.sandbox` imports now refuse with their `eval.containers` replacements; the former path remains present for GAIA source-identity-v1 validation. The former `eval.candidate`, `eval.metrics`, `eval.integrity` and `eval.task_contract` imports now refuse with their `eval.run` replacement paths. The former admission and service module imports without standalone CLIs now refuse with their `eval.admission` or `eval.service` replacement paths. The former top-level policy imports `eval.diagnostic_policy`, `eval.runtime_policy`, `eval.appworld_reporting` and `eval.gaia_snapshot_attestation` now refuse with their `eval.policy` replacement paths. The former top-level observation imports `eval.console`, `eval.progress`, `eval.trace`, `eval.tracing` and `eval.phases` now refuse with their `eval.observe` replacement paths. The existing `trace` adapter itself is unchanged in `eval.observe.trace` and
continues to re-export the canonical reader in `eval.observe.tracing`.
The former imports `eval.gaia_preflight`, `eval.harness_runtime`, `eval.scorer_bundle` and `eval.separated_stdio` also refuse with migration guidance. The four old module CLIs (`eval.gaia_preflight`, `eval.harness_runtime`,
`eval.scorer_bundle`, `eval.separated_stdio`) delegate to their canonical modules
when invoked with `python -m`. `eval/diagnostic_receipt.schema.json` keeps its
artifact path. GAIA's source-identity-v1 required-path set keeps its historical
paths: those files still exist, and full tree manifests include both old paths
and implementations without changing historical-manifest validation.

The separate eight-stage runtime guide describes the
event protocol implemented by `harnessgrad/runtime/`. That contract layer is
distinct from the execution engine in `eval/`.

## Dataset navigation

Dataset declarations live in `data/datasets/*.py`; the authoritative catalog is
[registry.published()](../data/scaffolds/registry.py). It includes unavailable
integrations, so publication does not imply readiness. The adapter set changes;
consult the registry rather than a fixed count or manually maintained list.

Shared infrastructure is separated under `data/scaffolds/`: registry/split handling,
[dataset.schema.json](../data/dataset.schema.json), [qa/base.py](../data/scaffolds/qa/base.py)
and QA verification/prediction helpers, [command_control.py](../data/scaffolds/command_control.py),
and the [command oracle harness](../data/scaffolds/command_oracle_harness/).
[demo.py](../data/demo.py), [probe_set.py](../data/probe_set.py) and
[broken_service.py](../data/broken_service.py) explicitly declare fixtures.
Shared code belongs only in `data/scaffolds/`; adapters may import it and their own assets, never another adapter. Same-stem directories such as `data/datasets/gaia/` contain supporting assets/scripts;
their presence does not add another dataset to the module count.

## Observed import edges and exceptions

The source tree was checked using Python AST imports (including relative and
function-local imports), with dynamic dataset loading and subprocess/file
boundaries inspected separately. The following concrete edges explain why a
single directory-level dependency DAG would be misleading:

- **Execution consumers:** `harnessgrad/orchestration/environments.py -> eval.containers.container` and
  `eval.containers.harness_runtime`; `harnessgrad/experiment/records.py -> eval.run.metrics` and
  `eval.observe.tracing`; `harnessgrad/experiment/channel.py -> eval.observe.tracing`.
  Loops call `eval.run.runner`. These modules are above execution, not leaves.
- **Package initialization:** [harnessgrad/__init__.py](../harnessgrad/__init__.py)
  defines version/path constants and lazily resolves the three trusted-runner exports
  through `__getattr__`. Importing config or entrypoint helpers no longer eagerly
  imports `trusted_runner`; requesting a trusted-runner export still does. This
  does not make all top-level `harnessgrad` modules execution-free.
- **Top-level exceptions:** `protocol.py`, `events.py`, `validator.py` and
  `compat.py` re-export `harnessgrad.runtime` APIs; experiment-specific scoring policies live under `harnessgrad.experiment`. Treating all
  `harnessgrad/*.py` as consumers or all as contracts would both be inaccurate.
- **Runtime/tool back-edges:** Other tools still import runtime APIs; review each execution and mount contract before moving those paths. The improver resolver itself now has a canonical `harnessgrad.improvers` owner.
- **Dataset/runtime coupling:** `data/datasets/appworld.py -> eval.policy.appworld_reporting`;
  `data/scaffolds/command_control.py` and several dataset `control.py` scripts call
  `eval.run.runner`. The registry dynamically imports `data.datasets.<name>`. Thus neither
  all of `data/` nor the whole adapter/control surface is a leaf.
- **Methods and tests:** method scripts use shared local modules via their
  script search paths; `methods/compatibility.py` imports the runtime contract
  wrapper. [tools/validate_method.py](../tools/validate_method.py) imports
  `methods.protocol`, not a method algorithm.
  [tools/check_triviaqa_provenance.py](../tools/check_triviaqa_provenance.py)
  imports a test helper, an existing exception to the test-consumer direction.
- **Console boundary:** the console reads platform records and exposes operator
  APIs; execution remains independent of the frontend.

[Boundary tests](../tests/quality/test_boundaries.py) check specific platform
rules, including avoiding imports of method/harness implementations. They do
not establish every architectural direction in this map.

## Known structural problems

- **`data/` separation:** shared registry/QA/control code lives in `data/scaffolds/`;
  fixtures stay at the top level; adapters and their private assets live in `data/datasets/`.
  Moving or classifying the directory as a unit obscures their different roles
  and the existing control/reporting dependencies on runtime.
- **`eval/` naming and cross-concern dependencies:** seven subpackages now
  separate the implementations; old import paths provide migration errors, and selected
  command entrypoints remain available.
  The package name still suggests evaluation-only code although it contains the
  execution engine; the move preserves existing cross-concern dependencies.
- **Trace compatibility names:** `eval.observe.trace` remains the existing
  compatibility adapter for `eval.observe.tracing`; its old top-level path
  now refuses with migration guidance. New callers should use `eval.observe.tracing`.
- **`harnessgrad` half-leaf, half-consumer naming:** contracts/configuration
  and orchestration share one package; public aliases further blur the roles.
  The parent initializer now resolves trusted-runner exports lazily; this does not
  remove the source-level mix of contracts and orchestration.
- **Evidence location:** historical operational receipts are archived outside the
  public checkout. Generated `runs/`, dataset payloads and frontend build output
  are separate from this source map; see [.gitignore](../.gitignore).

## Small-unit extraction stage and remaining responsibilities

The helper stage is followed by selected-dataset planning, evaluator admission
and cache decisions, and Console query services. These have canonical owners
while the three composition roots retain execution and publication. This does
not establish a fully acyclic architecture. See [Linux remaining work](linux-runtime-remaining.md) for
acceptance scope and [the development verification guide](test-suite.md#working-on-the-composition-roots)
for focused checks.

| Canonical owner | Responsibility and allowed dependency | Compatibility |
| --- | --- | --- |
| `harnessgrad.entrypoints.run_parser` | `build_parser` declares flags; `parse_run_args` expands configuration, validates syntax/reviewed-source duplicate and abbreviation rules, fills caller-supplied scenario defaults, and returns parser, Namespace and explicit-field set. Depends on `experiment_config` and stdlib. | Driver retains CLI/main and calls this owner; syntax parsing does not perform scenario admission, select tasks, claim a run or stage a workspace. |
| `harnessgrad.entrypoints.experiment_config` | `expand_experiment_argv` preserves explicit CLI precedence without changing `sys.argv`; `config_help` reads declared configuration descriptions. Depends on `harnessgrad.config`, `harnessgrad.experiment.config` and stdlib. | Driver's `_expand_experiment_argv` and `_config_help` names alias canonical functions. |
| `eval.run.outcomes` | Provider-error, signal, invalid-result, timeout, spread and harness-failure interpretation; `_PROVIDER_FAILURES` belongs here. Its only repository dependency is `eval.observe.tracing`. | Runner re-exports the same functions; `eval.run.runner` is the supported import path. |
| `console.runs.record_reader` | JSON/curve parsing, scalar/unknown projections, run-name parsing and `run_row`. Only stdlib imports; caller supplies run path, optional parsed curve and live-process observations. | Server re-exports the same helpers; query services consume them. |
| `harnessgrad.orchestration.selected_dataset` | Catalogue/partition, side and sampling selection, selected lazy declarations, model/environment admission and identity capture. Registry and reporter are explicit ports. | Driver retains provider/ExitStack lifetime and handles the same refusal channels. The planner neither mutates CLI/environment state nor claims/stages a run. |
| `harnessgrad.orchestration.source_lease` | Source selection, reviewed snapshots, link and bytecode handling, and explicit-root Harness lookup. | The driver's outer `ExitStack` owns the lease; source stays available until later acquired resources close. Operator source directories are never adopted as workspaces. |
| `harnessgrad.orchestration.candidate_stage` | Owned staging, fixed-source commit, runtime preparation/admission and canonical preparation journals. | Only stage and commit are mutation ports. Commit precedes preparation; driver updates argument bindings before metadata publication. Resume publication and H0 remain outside this owner. |
| `harnessgrad.orchestration.historical_evidence` and `resume` | Shared historical measurement/trace/progress decoding; resume evidence admission, owned temporary workspace and deferred publication. | Historical readers have no loop or resume dependency. Driver keeps readiness and the final current-context check before publication. Rename failure restores the original workspace; cancellation removes only owned temporary state. Raw metadata read/parse failures retain their original exception boundary. |
| `harnessgrad.orchestration.h0` | Donor loading/admission, trace materialization, one fresh measurement, score-based selection and point assembly. | Resume bypasses fresh H0 and reselection. Driver retains publication/refusal gates, current-run counters and final writers. Donor measurement identity and historical cost remain intact; current-run cost is recorded separately. |
| `harnessgrad.orchestration.run_metadata` and `run_completion` | Pure prepared/planned record projections and separate train/eval completion/reporting. | Root observes configuration, budget and paths at their original points. Canonical writers retain merge semantics; summary failures remain soft while cancellation propagates. |
| `harnessgrad.orchestration.scenario_config`, `run_configuration`, `improver_readiness` and `boundary_readiness` | Scenario/pool/model policy, selected improver configuration, tool-support gates and boundary observations. | Root retains process writes and resource ownership. Probes use only the declared CLI credential; missing credentials remain unprobed. |
| `eval.run.evaluation_plan` and `measurement_cache` | Current identity checks, per-task admission/refusal metadata, measurement keys and cache-hit decisions. | Runner retains native FD lifetime and composes task workers and result reduction. Public `run_one` and policy callbacks remain bound at call time. |
| `eval.run.trial_worker` | Per-task trial admission, actor calls, result classification, evidence journals and completion checks through explicit task inputs and measurement/progress ports. | Public `run_one` remains bound at each call. Rejected results retain observed spend and runtime diagnostics while contributing no score or cache entry. Actors never receive private archives. |
| `eval.run.scheduling` | Task ordering, shared slots, parallel dispatch and cancellation. | One-job execution stays ordered. On `BaseException`, queued work is cancelled, running cleanup finishes, then the exception propagates. |
| `eval.run.aggregation` and `evaluation_usage` | Score/test-rate summaries, outcome coverage, ordered runtime/trial evidence, report assembly and usage projections. | Runner consumes outcomes in task order and owns cache writes and integrity timing. Only eligible measured results are published to cache. Usage arithmetic remains in the canonical tracing helpers. |
| `eval.run.actor_environment`, `actor_spec` and `actor_execution` | Actor-role environment and interpreter selection, pure backend payload builders and invocation through existing backend ports. | Driver-side resource acquisition and cleanup remain in runner. The actor payload contains public launch inputs and private-path masks, not verifier data or credentials. Registry credential-name lookup stays in the composition root and is passed as a call-time capability. |
| `eval.run.task_workspace`, `task_session`, `task_output` and `task_verification` | Owned temporary directories, acquired handles, safe output capture, trusted verification inputs and ordered cleanup. | Session contains acquired state rather than task configuration. Cleanup preserves receipt references, original exception boundaries and the explicit capture/tool/model/web/network/service/directory order. Borrowed networks, checkpoints and archives remain outside its ownership. |
| `console.runs.run_query` and `comparison` | Record/history/trace queries, study/coverage projections, and a single `ListCache` owner. | Server supplies authorized lookup, roots, live observations and clock. Existing query APIs delegate; package, direct-file and spec-loaded servers remain supported. |
| `console.common.path_policy`, `serialization`, `console.runs.snapshots` | Containment, finite JSON/display values and the configured platform's snapshot reader. | Shared primitives have one implementation; query modules do not import `server`. |
| `console.common.settings` and `console.experiments.catalogue` | Settings persistence and UI redaction. Dataset, Harness, editor and method choices. Paths, environment and lazy catalogue callbacks are explicit inputs. | Settings writes merge under a lock and atomically replace the private JSON file. Readers can use legacy aliases and read without creating state roots. |
| `console.experiments.launch` | Ordered preflight checks, argv/environment construction, scope preview and one detached launch. | Public server delegates bind invocation ports per request. Preview creates no run or lease; start does not retry spawning or cancel the detached child when the HTTP response fails. |
| `console.harness.candidates` and `candidate_trial` | Descriptor-relative candidate reads, bounded save/archive, provenance, private round recovery and trial namespace reservations. | Existing trusted-root assumptions and inode-aware cleanup remain. Reopening publishes a separate candidate without overwriting edits. Trials preserve blocking invocation and both reserved namespaces after launch failure or timeout. |
| `console.harness.workbench` and `assistant_drivers` | Request-local edits, declared editor protocol selection, private per-request DSH state and scoped session storage. | Codex and DSH use their actual protocols. Unsupported choices fail before copying. Sessions bind to driver/runtime/configuration, with locked atomic migration and the existing four positional arguments preserved; see the [migration guide](../console/WORKBENCH.md). |
| `console.runs.explanation` | Explanation input projection, configured chat transport and one memory/order/lock/disk cache owner. | Public delegates bind query, configuration and chat ports. Cache keys, limits, redaction and ordering remain compatible. |
| `console.submission.controller` and `console.web.submission` | Submission admission, environment resolution, backend initialization and HTTP token/response cleanup. | The canonical `SubmissionService` still owns its queue and worker. Each listener has one backend; initialization and shutdown serialize, and backend errors cannot prevent socket closure. |
| `console.experiments.artifact_catalogue` | Read-only method, baseline and dataset artifact inspection. | The server binds the platform root and bounded file reads. |
| `console.domain.workflow` and `console.domain.model_probe` | Domain run creation, detached control and aggregate status. Resolve role profiles for customization and test models on explicit requests. | The server binds the private run root, operator environment and Console profiles. Preflight and the started worker share the resolved environment. The canonical workflow owns candidate execution, scoring and acceptance. |
| `console.web.transport`, `routes`, `console.runs.health` and `console.harness.snapshot_restore` | HTTP framing/origin/path enforcement, named endpoint adapters, health projection and legacy snapshot checkout. | The server owns the listener lifetime, configuration and request-time bindings for active routes. |

Aliases preserve function identity and normal calls, not the old location of a
function's globals. Patch `outcomes.process_outcome` for classifier behavior,
`record_reader.read_curve` for row projection, and `run_parser.config_help` for
parser help. Patching `server.read_curve` still intercepts direct server calls;
it does not replace the reader's own dependency. Tests should target the owner
or an explicit dependency port. Do not synchronize globals or copy mutable state
through compatibility facades. The static import guard pins the dependencies of
these modules and scans `console/` too; dynamic imports and subprocess/file
boundaries still require review.

The composition roots intentionally retain these responsibilities:

- **`driver.py`:** CLI adaptation, explicit process-state/budget installation,
  namespace and lease lifetime, phase sequencing, final context/publication gates,
  canonical record writes and loop dispatch.
- **`console/server.py`:** state roots and settings/launch composition;
  authorized query, candidate, workbench and domain workflow composition;
  explanation/submission/HTTP endpoint capabilities and listener lifecycle.
- **`eval/run/runner.py`:** observation cache and runtime-policy admission;
  specialized cooperative/container dispatch; composition of admitted actor,
  task session, output and trusted verifier operations;
  progress serialization and resume; ordered result-fold composition, cache
  publication, isolation receipts and platform-integrity snapshots.

The extracted owners have focused interfaces and explicit dependency guards.
Historical migration counts and test attempts remain in validation receipts;
line counts alone do not establish correct ownership or behavior equivalence.
Functional corrections were reviewed separately from structural moves.

Shared H0 preserves donor cost/cumulative values and adds a strict
`current_run_cost` projection for the new run's zero H0 execution. Summary readers
retain historical references and leave malformed or missing projections unknown.

The [first-wave validation receipt](../.github/assets/architecture-wave1-validation-20261107.json)
records the fixed production snapshot and the later test-only IPC-path repair.
The 86-file run passed 1882 cases and exposed two overlong fixture socket paths;
after repair, that entire 26-case file passed at the same production source.
The reconciled per-file result is 1884 passed and eight skipped, with 14 installed
wheel steps passed after build-source removal. These are selected controls;
the receipt retains the original failure and repair separately.

Later extraction must preserve the following partial order. The early namespace
availability check is read-only; durable claim follows selected identity/admission.
Candidate-owned runtime identity requires staged, committed source. Select diagnostic/pilot/random
IDs before reading lazy setup/verifier/environment declarations. Resolve scoring
and capture dataset runtime identity, check environment capabilities, resolve the
selected environments/images, then capture verification context. Resume must
compare metadata, points, progress and retained candidate bindings before staging
or publication; recheck verification context before publishing the deferred resume.
Fresh candidates stage owned source, commit fixed source, prepare/admit the runtime,
then commit H0 and either admit donor identities or evaluate. Score-based sampling
still selects after H0. Evaluation re-admits task, dataset, candidate and scorer
artifacts before accepting cache hits; trials and receipt coverage remain bound.

Actor launch must never receive private verifier artifacts or archived trial
records, including on resume when evidence tasks have already completed. Resource
cleanup and evidence capture remain in the owning task's `finally` on partial
startup, timeout and exceptions. Missing spend remains unknown; cache-only reuse
must not invent fresh usage. Historical records, score interpretation and identity
projections are separate contracts, not migration conveniences. Move these closures
only after their applicable Linux lifecycle/privacy/resume gates have receipts;
passing helper or synthetic tests alone does not authorize the next migration.
