# Harvey LAB study partition

The [Harvey LAB adapter](../../../data/datasets/harvey_lab/README.md) exposes a
160-task study pool. This directory reproduces the
[RRSI workspace selection](https://github.com/google-research/rrsi/blob/be50316e1db05914068a973f322770ef08ed7ba1/domains/workspace/split_workspace.py).
It is a research partition, with no official benchmark score or separate development set.

The upstream builder filters tasks to at most 100 criteria and 20 MiB of
source documents. It allocates tasks proportionally by practice area, sorts
each area by criterion count and task ID, then selects evenly spaced held-out
tasks before sampling from the remainder. The final lists contain 120 study
tasks and 40 held-out tasks. Both sides use the same [manifest](study.json).
The underlying pool consists of scored benchmark tasks. The custom split
therefore records 120 evaluation tasks reused for study. A run using this
partition cannot be presented as a full benchmark result.

## Reproduce

Install HarnessGrad in editable mode. Set `RRSI` to the pinned upstream
checkout and provision Harvey LAB at the revision in the adapter. The first
command writes the upstream export in the RRSI checkout.

```bash
HARVEY_LAB_ROOT="$HG_DATA_ROOT/harvey-labs" python "$RRSI/domains/workspace/split_workspace.py"
python experiments/splits/harvey-lab/build.py --source "$RRSI/domains/workspace/data/split_workspace.json" --check
python -m harnessgrad.cli split check --dataset harvey_lab --file experiments/splits/harvey-lab/study.json
```

Omit `--check` to regenerate the manifest. The builder checks both lists
against their pinned ID digests. HarnessGrad also verifies the loaded public
task contents, full pool coverage and absence of overlap.

Use `--split experiments/splits/harvey-lab/study.json` for both runs. Choose
`--side train` for evolution and `--side eval` for a saved checkpoint.
