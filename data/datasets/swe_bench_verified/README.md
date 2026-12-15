# SWE-bench Verified

Install `pyarrow`. Under `$HG_DATA_ROOT/harbor-verified`, place the pinned
[Harbor checkout](https://github.com/laude-institute/harbor-datasets/tree/86723674f04e4209ac479d0fb75d9d9f44b4377e/datasets/swebench-verified) with `datasets/swebench-verified/` and the Verified snapshot's
`data/test-00000-of-00001.parquet`. See [DOWNLOADS.md](../../../DOWNLOADS.md)
for both revisions. The adapter checks that all 500 instance IDs agree.

A sparse checkout of this one collection is sufficient. Run
`python data/datasets/swe_bench_verified/prepare.py --check-source` to verify
the 2,500 required files and record their hashes. The adapter rechecks the
inputs when loading tasks. It does not require reference patches.

Use Python 3.12 and uv to package the offline grading environment. Choose
a writable build directory for `PARSER_BUILD`.

```bash
python data/datasets/swe_bench_verified/prepare.py --install \
  --data-dir "$HG_DATA_ROOT/harbor-verified" --runtime-dir "$PARSER_BUILD"
```

For each row from `records()`, validate its recipe with `base_image(row)`,
pull that image and tag it with `environment(row)["image"]`. Record resolved
image IDs before comparing runs. The actor works in `/testbed`. Only after it
exits does the verifier inject tests and the parser archive, run the offline
launcher and read `/logs/verifier/reward.txt`.

## Validation

Provision the complete immutable image set and audit offline dependency and parser availability. Full oracle replay is pending.
