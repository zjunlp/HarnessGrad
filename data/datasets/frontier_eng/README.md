# Frontier-Eng v1

Extract the pinned Frontier-Engineering archive into
`$HG_DATA_ROOT/Frontier-Engineering`. Keep `benchmarks/`, `leaderboard/` and
the upstream support files together. Install each task family's environment in
`.venvs/<env_name>` as specified in [roster.json](roster.json).

The v1 pool has 47 tasks. Each native command evaluates a submitted design.
Gold, silver and bronze earn 1, 0.67 and 0.33 respectively. The pinned
`leaderboard/medal_podium.csv` lacks a row for PyMOTOSIMPCompliance.
The verifier rejects this task. A partial run must report its actual denominator.

## Validation

Obtain the missing published podium, verify task-specific binaries and audit candidate isolation. Full oracle replay is pending.
