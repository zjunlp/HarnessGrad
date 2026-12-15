# swe_bench_verified

Use pyarrow, the pinned Verified parquet and the matching Harbor sparse checkout under harbor-verified/. All 500 instance IDs must agree. The offline variant aliases each official SWE image after checking its Harbor recipe. It uses /testbed and injects /tests, a launcher and a locked standalone Python parser environment after actor exit. The verifier reads /logs/verifier/reward.txt without network access. Record the resolved image IDs before comparisons.

## Validation

Provision the complete immutable image set and audit offline dependency and parser availability. Full oracle replay is pending. See [the RRSI runbook](../../../experiments/splits/acl2027-rrsi/README.md).
