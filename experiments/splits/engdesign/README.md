# EngDesign-Open evolution roster

All 61 IDs in the pinned [RRSI evolution list](https://github.com/google-research/rrsi/blob/be50316e1db05914068a973f322770ef08ed7ba1/domains/eng/data/split_engd.json)
are training tasks. Leave the eval side empty. The [study launcher](../../../tools/studies/engdesign.py)
evaluates transfer on a separate dataset, Frontier-Eng v1.

After preparing EngDesign, check the manifest against a pinned RRSI checkout
from the repository root. Omit `--check` to regenerate it.

```bash
python -m experiments.splits.engdesign.build --check \
  --source "$RRSI/domains/eng/data/split_engd.json"
```
