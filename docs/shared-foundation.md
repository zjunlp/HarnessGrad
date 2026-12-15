# Shared foundation for harness workflows

Experiments, standalone text proposals and test-time evolving use Python modules
from the shared foundation. [Harness customization](customization/README.md) runs
as a separate TypeScript service with its own model clients and project records.

## Workflow responsibilities

Each workflow controls its inputs, execution and decisions about candidates.

| Concern | Experiments | Standalone proposals | Harness customization | Test-time evolving |
| --- | --- | --- | --- | --- |
| Input and feedback | Study channel and measured history | Selected text and caller-labeled feedback | Goal, optional references, public trials and separate acceptance checks | Selected project instructions, session excerpts and explicit corrections |
| Proposal mechanisms | Method entry points and experiment-specific selection | Shared stages composed for supplied text surfaces | Pi creates, adapts or combines project components using public results | A model plans a change and proposes edits to the frozen instruction text |
| Execution and evaluation | Experiment sandbox, datasets, scoring and receipts | Candidate text and diff | The same Codex or Pi version and answering model run both sides of a comparison | A supported offline check compares the original and candidate instructions |
| Candidate adoption | Experiment measurement and selection | Caller reviews the diff | The user reviews results under the selected acceptance policy and chooses a project version | User reviews the proposal and any comparison receipt |

The [text editing guide](harness-text-editing.md) covers `inspect`, `collect`, `propose`,
`review` and `patch` under `harnessgrad customize`. For customization, choose
an [acceptance policy](customization/README.md#what-a-run-means) in Console or
the [CLI](customization/CLI.md). The [test-time evolving guide](personal-evolution.md)
describes how to select feedback, inspect a diff and resume a local review.

The [repository map](architecture.md#area-map) identifies the current module owners. Remaining module aliases support existing callers during migration; removed imports are listed in the [migration guide](import-migration.md). Experiment provenance remains bound to the platform content that produced it.

## Shared Harness mechanisms

`harnessgrad.core.components` owns the existing component declaration and change-attribution implementation. The former `harnessgrad.components` import now fails with migration guidance; use the core path. A refusal guard prevents fallback to a stale editable installation. Attribution reports paths a manifest cannot place; it does not grant or restrict edits.

`harnessgrad.core.harness.describe_harness` reads a harness manifest without executing it and returns a description of declared identity, environment kinds and component-to-file mappings. `attribute_changes` applies the existing attribution rules. This API does not admit a harness, establish that a runtime loaded a component, or prove any improvement. Identity and components come from the same parsed manifest read. A caller must still supply a trusted directory and manage concurrent changes; a filesystem read is not an authenticated snapshot.

`harnessgrad.core.snapshot` owns the existing portable Harness snapshot format and verification. It can be reused independently of experiment scheduling; adoption and recovery remain workflow decisions.

`harnessgrad.core.code_metrics.measure` provides the existing static Python diagnostics to any workflow without executing a Harness. Its output is a name-based approximation, not evidence that code ran or that a candidate improved.

## Method declarations

`harnessgrad.core.methods.discover_methods(methods_root)` inspects existing `method.json` declarations and `run.py` presence without importing methods, contacting models or invoking experiments. `describe_method` inspects one directory. Missing or malformed metadata is reported, and absent `requires` remains unknown rather than being treated as no requirements. A declaration records what the current method port says, not whether it can operate in a new workflow. In particular it does not express every method's scored-history requirements. The existing Console catalogs and experiment selection path are unchanged. `harnessgrad method list`, `harnessgrad method list --json`, and `harnessgrad method show dgm` expose the same read-only declarations for any workflow; they do not launch a method or validate model credentials.

## Method exchange

`harnessgrad.core.method_transport` is the workflow-neutral JSON wire encoding and exited-process response decoder used by the existing experiment method caller. It accepts a request already assembled by its caller and a completed process result; it neither launches a process nor provides access to evidence. Each workflow must define its own request projection, executor, isolation, timeout, and candidate validation. The experiment caller still owns its existing sandbox, credential handling, runtime preparation, protected-file checks and error handling. Successful JSON values and error truncation retain the legacy behavior, including non-object JSON; workflows must validate outputs before use.

## Shared text proposals

`harnessgrad.improvement.stages.text_edit_proposal` validates bounded exact edits
to caller-selected existing text files. The standalone command
`harnessgrad customize propose --stage text-edit-v1` selects this stage.
Personal text editing uses the same primitive. Each caller owns its data access,
execution and adoption policy.

## Shared JSON model interface

`harnessgrad.improvement.model.JsonModel` supplies strict JSON calls, logical call
limits and observed transport usage. Standalone proposals and personal model
sessions reuse it with their own prompts and configuration.
`harnessgrad.customization.text_edit.model.ProposalModel` retains the proposal-specific wrapper.
The shared model interface does not select evidence, schedule work or adopt candidates;
those decisions remain with its caller.

## Dataset runtime paths retained as contracts

The dataset provider, runtime preparation and runtime identity live at
`harnessgrad.datasets.provider`, `harnessgrad.datasets.runtime` and
`harnessgrad.datasets.runtime_identity`. These modules track the declared data
source, loader and scorer separately for supported adapters. Older combined
identities remain historical records. See the
[import migration guide](import-migration.md) and the current
[dataset catalog](../DATASETS.md).

The provider's import change alters its source bytes and thus ChessBench's loader fingerprint. It does not by itself indicate a changed CSV or scoring algorithm; H0 and cache admission still conservatively treat the changed loader as a different component. The old dataset-runtime import now refuses with migration guidance; other adapters without separated identities do not gain a comparability claim from the import change.

## Measurement identity during refactoring

The experiment platform content digest includes paths and bytes under `harnessgrad/`, `tools/`, `docs/` and other protected roots. Refactoring these files changes that identity even when execution and scoring semantics are preserved. Historical receipts remain unchanged, and a refactored checkout must not silently reuse an old baseline, cached score or checkpoint whose existing admission checks reject its provenance. A fresh compatible baseline or explicitly verified migration is necessary; passing focused offline tests does not establish comparability across platform identities. The integrity controls check that the relocated implementations themselves, as well as the retained compatibility files, remain inside the platform snapshot; a change to a relocated implementation changes the content digest.

## Workflow boundaries

- **Experiments** retain the current driver, method subprocess protocol, isolated feedback channel, scoring and receipts. Historical runs must not be rewritten.
- **Standalone proposals** return unevaluated text edits for the caller to review.
- **Harness customization** keeps private acceptance cases out of the component writer's context. Selecting a version records the choice in the project. [Installing a delivery](customization/DELIVERY.md) is a separate step.
- **Personal integration** provides a local service, persistent records, bounded model sessions and selected-surface candidate rendering. Automatic history discovery and the feedback-to-edit-to-apply/rollback loop remain unconnected; native Harness loading is not established by rendering a candidate.
- A method's proposal logic is distinct from its selection strategy. Existing methods may require staged, scored experiment history. Do not invent scores, pass private data or advertise a partial method execution as the full published algorithm.
- Methods currently run with only `methods/` and explicitly declared files visible in their sandbox. Moving their dependencies into `harnessgrad.core` requires an explicit packaging, sandbox visibility and compatibility design; importing the package from a method directly would break that boundary.

## References examined

- [Harness² Substrate](https://github.com/google-research/harness2/blob/6868817518876de8fd170c6a8354daca273b6191/harness2/substrate/base.py): separates editable surface, materialization, execution and trajectory reading. Its contracts are a design reference, not a dependency.
- [Harbor agent capabilities](https://github.com/laude-institute/harbor/blob/main/src/harbor/agents/capabilities.py): declares capabilities separately from the execution of a trial. A declaration should not be treated as an observed result.
- [PluginRSI plugin contracts](https://github.com/syr-cn/PluginRSI/blob/bafab39e4c62b7f0aa252f2ffd891886b45c82f8/src/pluginrsi/contracts.py): separates role, skill, tool and memory interfaces. HarnessGrad's current component attribution does not imply these interfaces exist in every external harness.
