# EngDesign-Open

The [roster](roster.json) selects 61 tasks from EngDesign-Open. Extract the
EngDesign and RRSI source archives listed in [DOWNLOADS.md](../../../DOWNLOADS.md)
into separate directories. Set `ENGDESIGN` and `RRSI` to their respective roots.
Build the tasks with the pinned upstream builder from the HarnessGrad checkout.

```bash
python "$RRSI/domains/eng/scripts/engdesign/build_engdesign_bench.py" \
  --engdesign-open "$ENGDESIGN/EngDesign-Open" --out "$HG_DATA_ROOT/engdesign_bench" \
  --tasks $(python -c 'from data.datasets.engdesign import ROSTER; print(*(r["task_id"] for r in ROSTER))')
```

Set `HG_DATA_ENGDESIGN_RUNTIME` to the Python environment with upstream verifier
dependencies. Provision Icarus Verilog, FFmpeg and Octave with control support.
The actor sees only files listed by `copy_files.txt`. The grader evaluates
`submission/payload.py` and requires a boolean pass result. There is no
published train/test division for this pool. Select study IDs in a custom split.

## Validation

Audit native solver dependencies and replay positive and negative controls in isolation. Full oracle replay is pending.
