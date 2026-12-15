# GDPval

Install `pyarrow` and download the complete [GDPval snapshot](https://huggingface.co/datasets/openai/gdpval)
at the revision in [DOWNLOADS.md](../../../DOWNLOADS.md) into `$HG_DATA_ROOT/gdpval`.
Keep reference and deliverable files at their snapshot paths. Provision the
[Harvey reader](../harvey_lab/README.md) and `HG_DATA_OFFICE_RUNTIME` with
Pillow, pypdfium2 and imageio-ffmpeg. Set `HG_GDPVAL_PANEL` to three distinct
comma-separated vision-capable judge model IDs.

The adapter selects 185 rows with expert deliverables. This is an inferred
cohort. The local preview metric compares both presentation orders using
extracted text, sampled pages, embedded images and silent video frames.
Two audio or CAD archives and one incomplete ZIP prevent full coverage.
Report the evaluated IDs and coverage with this metric.

## Validation

Review representation coverage, obtain official cohort confirmation and provision an independent panel. Full oracle replay is pending.
