# apex_agents

This gated dataset is evaluation-only. Prepare mercor/apex-agents under apex-agents/ with original task files and zipped worlds. Set HG_DATA_ARCHIPELAGO to the pinned checkout with agents and grading environments. Use the local image ID for HG_APEX_IMAGE. A private relay loads a fresh world per trial and exports an all-criteria result. The study launcher selects the OpenAI-compatible judge route in the upstream grader. Record the model separately from published defaults.

## Validation

Validate isolated world startup, tool traffic and official grading with independent credentials. Full oracle replay is pending. See [the RRSI runbook](../../../experiments/splits/acl2027-rrsi/README.md).
