# Documentation map

<a id="get-started"></a>

Start with the [installation and offline checks](getting-started.md), then choose a workflow.

## Run experiments

- [RSI experiments](rsi-experiments.md) — prepare and run a research recipe.
- [PTC-Bench](../data/datasets/ptc_bench/README.md) and its [train, validation, and test partition](../experiments/splits/ptc-bench/README.md).
- [WTM-Bench](../data/datasets/wtm_bench/README.md) and its [workbook-grouped train, validation, and test partition](../experiments/splits/wtm-bench/README.md).
- [Bring your own method](bring-your-own-method.md) and [dataset onboarding](dataset-onboarding.md).

## Customize a harness

- [Customization workflow](customization/README.md) — set up Console or the [CLI](customization/CLI.md), run trials with Codex or Pi and [install a project](customization/DELIVERY.md).
- [Plugin catalog](customization/CATALOG.md) and [plugin discovery](customization/LIBRARY.md) — choose, import and update components.
- [Trial diagnostics](customization/DIAGNOSIS.md), [component comparisons](customization/CONTRASTS.md) and [acceptance evidence](customization/EVIDENCE.md).
- [Harness authoring](writing_a_harness.md) and [bring your own harness](bring-your-own-harness.md).
- [Standalone text editing](harness-text-editing.md) — propose a patch from selected feedback.
- [Standalone plugin CLI](harness-plugins.md) — package and install Skills, tools, hooks and workbenches into a Harness copy.
- [Interactive workbenches](harness-plugins.md#package-a-plugin) — expose a harness capability through a browser interface.
- [Test-time evolving](personal-evolution.md) — select session feedback, inspect the proposed change and review the [baseline and candidate checks](personal-evolution-review.md).

## Architecture and interfaces

- [Architecture map](architecture.md) — current source ownership and compatibility imports.
- [Customization service](customization/README.md#where-decisions-live) — responsibilities, execution and [recovery](customization/RECOVERY.md).
- [Shared foundation](shared-foundation.md) — common harness and method primitives, workflow boundaries and an offline composition example.
- [Import direction](import-direction.md) — enforced and historical dependency edges.
- [Import migration](import-migration.md) — removed import paths and their replacements.
- [Interface contract](../INTERFACE.md) — the experiment protocol.
- [Dataset reference](../DATASETS.md) and [downloads](../DOWNLOADS.md).

## Measurement and operations

- [Measurement policy](refusal-policy.md), [splits](dataset-splits.md) and [noise](experiment_noise.md).
- [Evidence export](evidence-export.md) — reviewable reports from existing run receipts.
- [Shared H0](h0-content-comparability.md), [H0 subset views](h0-subset-view.md) and [resume](resume-design.md).
- [Harness evolution protocol](harness-evolution-protocol.md) — interpreting improvement evidence.
- [Result analysis tools](../tools/analysis/) — curves, run summaries, results matrix, component attribution, benchmark-specific reports and evidence export. Use the commands in this directory; their former top-level script paths were removed.
- [Figure renderers](../tools/visualization/) — optional renderers for recorded project figures. Use the commands in this directory; their former top-level script paths were removed.
- [Harness setup tools](../tools/harness_setup/) — general Python, Codex, DeepSeek, OpenCode, OpenClaw, Bun and Responses preparation; existing script paths remain supported.
- [Test suite](test-suite.md), [test runner tools for a source checkout](../tools/testing/) and [test lanes](test-lanes.md).
- [Runtime interfaces](dataset-runtime-interfaces.md), [public native scoring](public-native-scoring.md) and [network egress](egress.md).

## Reviews and archives

- [Exact-byte native runtime archives](native-runtime-store.md) for historical reproduction.
- [Release validation](release-validation.md), [refactor review](validation/refactor-review.md) and [offline refactor controls](validation/shared-foundation-offline.md).
- [Data layout migration](data-split-plan.md), [Harbor handover](harbor-dataset-handover.md) and [runtime observation history](runtime-observation-brief.md).

- [Dataset maintenance](../tools/dataset_maintenance/) — scaffold creation, taxonomy, lint, downloads, runtime preparation and generated inventories. Original top-level commands remain available.
- [Dataset registry maintenance](../tools/registry_ops/) — validation, reviewed proposals and semantic merge.
- [Dataset reviews](dataset-reviews/) and the [review reports](../reports/) preserve existing evidence paths.
- [Historical site redirects](archive/site-redirect/) are retained but no longer deployed.

This map is a navigation aid; it does not change the status of historical evidence or certify that an integration is ready to run.
