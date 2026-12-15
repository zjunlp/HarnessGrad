# apex_agents

This gated dataset is evaluation-only. Prepare mercor/apex-agents under apex-agents/ with the original task files and zipped worlds. Set HG_DATA_ARCHIPELAGO to the pinned checkout with agents and grading environments. Build environment/Dockerfile from its repository root and set HG_APEX_IMAGE to the immutable local image ID. The private relay loads a fresh world per trial and exports a bound all-criteria result. The upstream grader requires independent Vertex AI access.

## Validation

Validate isolated world startup, tool traffic and official grading with independent credentials. Full oracle replay is pending. See [the RRSI runbook](../../../experiments/splits/acl2027-rrsi/README.md).
