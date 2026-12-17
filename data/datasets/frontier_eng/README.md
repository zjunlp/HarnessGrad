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

### Offline verifier dependencies

Use the published starter program at each task's candidate destination for a
sandboxed smoke test. Require a finite native objective and `valid=1`.
The medal reward alone cannot establish that a validator ran successfully.
Zero is also a possible medal reward for a valid program.

* Set `HG_DATA_FRONTIER_OCTAVE` to the runtime prefix containing
  `bin/octave-cli`. The lunar validator uses a UTF-8 success marker.
* Install the pinned WASI SDK and Wasmtime C API with the upstream
  `benchmarks/_shared/malloc_wasm/setup.py --install --root <directory>`,
  then set `HG_DATA_FRONTIER_WASM` to that directory. The driver environment
  also needs a native C compiler. On systems with a multi-hop alternatives
  link, use a direct link from the driver venv's `bin/cc` to the compiler.
* For the aerodynamics and kernel verifiers, set `HG_VERIFIER_NVIDIA_DEVICE`
  to one allocated physical device index. The verifier requires the matching
  host allocation, an offline network policy and a read-only task mount.
  Its device namespace includes only that GPU, NVIDIA control and UVM nodes.
  GPU evaluation needs sufficient free memory and consistent conditions for
  timing. The solver does not receive these bindings.
