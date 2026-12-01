# GAIA Parquet preparation runtime

This preparation-only component supplies the locked PyArrow/Hugging Face dependencies used by GAIA metadata conversion. It is not a dataset adapter or scorer.

Prepare it explicitly with `python -m tools.prepare_dataset --dataset gaia_preparation --runtime execution`; check it with the same command plus `--check`. Source acquisition remains in GAIA’s own reviewed preparation controller and worker. Existing external artifacts retain their original identities and are not rewritten.
