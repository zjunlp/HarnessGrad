# Native Harness extension qualification

This opt-in experiment tool checks whether a real DSH Meta-agent can edit the
supported resources of another Harness and whether its native process uses the
edits. It is an engineering control, not a benchmark score or an RSI algorithm.

Each plan lists every supported surface, the candidate-relative paths a Meta
agent may edit, a requested behavior marker, and an independent native probe.
Unsupported features must be listed separately and cannot count as passed.

```sh
python -m tools.harness_surface_qualification \
  --plan /data/qualification/plan.json \
  --source /data/qualification/source \
  --output /data/qualification/attempt-1 \
  --environment-json /private/qualification/environment.json
```

Running this command authorizes a real paid CLI editor call. Supply an explicit
private experiment environment with the existing DSH installation, profile,
provider and credential reference. The default editor model is
`deepseek-v4.1-flash-1017`. The tool narrows the editor environment and archives its
redacted observed output through the platform's CLI archive implementation.
Credentials are never copied into the plan or result JSON.

The sequence is:

1. Snapshot the source candidate and fixed Python probes before dispatch, retaining their hashes. Execute each fixed native control on that original candidate. A baseline must
   show absence of the requested new behavior, or the corresponding old marker
   through the same native loading path.
2. Resolve and run the real DSH CLI to modify every requested surface. An edit
   merely containing a marker is insufficient. Unexpected paths, protected
   manifests, missing edits and failed CLI calls reject the attempt.
3. Encode edits using `cli_improver.candidate_edits`, apply them through production
   candidate application, and compare the entire behavior-source manifest,
   including executable capabilities. The tested tree is the admitted tree.
4. Execute the independent native controls on that admitted tree, then repeat
   after relocation to a fresh path. A stale host resource cannot qualify it.
5. Recheck the fixed probe bytes after all native executions. Retain all attempts. Provider totals and cost stay unknown when not reported;
   failed or interrupted CLI calls do not become zero-cost calls. A dispatch with
   no authoritative launch observation has `paid_meta_execution_started: null`.

Native task-model calls in these controls use authored local HTTP/tool fixtures.
The Meta-agent is the real configured DSH and paid model. Receipts make that
separation explicit. The controls prove resource loading/execution, not real
model task competence or benchmark performance. A full benchmark driver run and
method-specific selection are additional checks.

A native probe writes a JSON receipt with `execution_kind: "native"`, a
`runtime.executable_sha256`, and `surfaces.<id>` records. Each record must have
nonempty runtime evidence and status `absent` for the baseline or `passed` for
the edited/relocated candidate. Fixed probe scripts are hashed into the receipt;
the Meta agent cannot edit them. A nonzero probe exit, missing receipt or failed
surface cannot be converted into a pass.

The plan is an operator-controlled experiment specification. Its commands are
not a sandbox boundary. Use trusted probes; do not load untrusted plans or treat
this tool as production authorization for arbitrary commands.
