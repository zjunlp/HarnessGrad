# APEX-Agents

Obtain access to [APEX-Agents](https://huggingface.co/datasets/mercor/apex-agents)
and download the full snapshot at the revision in [DOWNLOADS.md](../../../DOWNLOADS.md).
Place `tasks_and_rubrics.json`, `task_files/` and `world_files_zipped/` under
`$HG_DATA_ROOT/apex-agents`. The metadata download alone is insufficient.

Set `HG_DATA_ARCHIPELAGO` to the matching Archipelago checkout. Install its
agents and grading environments and set `HG_APEX_IMAGE` to the immutable
local world image ID. Configure independent grading credentials. The private
relay starts a fresh world for each trial and binds the grading record to
its task and input digest. All rubric checks must pass. Use only for evaluation.

## Validation

Validate isolated world startup, tool traffic and official grading with independent credentials. Full oracle replay is pending.
