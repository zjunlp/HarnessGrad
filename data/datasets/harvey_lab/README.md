# Harvey LAB

Use the [pinned Harvey LAB release](https://github.com/harveyai/harvey-labs/tree/1da4750171bc5a534960b3d82d15ba7fd2cf653f).
Extract the archive under `$HG_DATA_ROOT/harvey-labs` so that `tasks/` and
`evaluation/` are direct children. Install the evaluation dependencies and
Pandoc in a separate environment at `HG_DATA_OFFICE_RUNTIME`. Configure an independent judge.

The [roster](roster.json) contains IDs and rubric sizes for the 160 selected
tasks. The adapter exposes instructions and documents. It checks the pinned
scoring code and criterion prompt and stages the rubric after the actor exits.
The verifier requires exact filenames in `output/`.

The adapter declares no train/test division. The [research partition](../../../experiments/splits/harvey-lab/README.md)
assigns 120 tasks to study and 40 to held-out evaluation. The default metric
averages task fractions. For a separate criterion-weighted result, use
`python data/datasets/harvey_lab/score.py CURVE.jsonl eval --manifest experiments/splits/harvey-lab/study.json`.
This requires all tasks in the chosen partition.

## Validation

Validate the independent rubric judge, document extraction and released controls before reporting. Full oracle replay is pending.
