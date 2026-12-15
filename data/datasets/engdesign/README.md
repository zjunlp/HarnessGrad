# engdesign

Build engdesign_bench/ using the pinned RRSI build_engdesign_bench.py and the EngDesign checkout. Only the 61 open tasks in roster.json are included. The public files come from copy_files.txt. The native verifier consumes submission/payload.py in HG_DATA_RRSI_ENGINEERING. All tasks are on the evolution side in the RRSI preset.

## Validation

Audit native solver dependencies and replay positive and negative controls in isolation. Full oracle replay is pending. See [the RRSI runbook](../../../experiments/splits/acl2027-rrsi/README.md).
