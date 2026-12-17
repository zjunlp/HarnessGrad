# Task environments

The TypeScript [environment API](../../customization/src/environments/index.ts) runs text, file, service, repository, [browser](BROWSER.md) and [simulation](SIMULATION.md) attempts. It requires Node 26 and a private local state directory. The normal customization workflow wraps each answering harness with `runWorkspace`. The other adapters expose the same lifecycle to trusted service code.

The controller chooses an absolute state root and authenticated project ID. It must authorize the caller for that project and the requested evidence before calling this API. Do not expose a root path, an unrestricted repository source, a callback, a service session or an evidence store to the answering model. Set the attempt version from the locked candidate and runtime, including the effective tool permissions.

## Running an attempt

`runEnvironment(request, adapter)` takes the attempt identity, a provider manifest and the initial conditions. The callback belongs to the trusted adapter. It receives an execution session. Only its narrow actor view goes to the target harness. For a custom adapter, include all material protocol choices in the manifest or initial conditions, including any termination rules or feedback that can change later actions.

- `runWorkspace(request, answerWith)` projects the prompt, input files, encodings, reply policy and output paths. It uses the existing [file runner](FILE-TASKS.md) and actor sandbox for staging and collection. It returns the answer and an opaque receipt. The scheduler adds elapsed time. A complete receipt can still contain a wrong answer or missing deliverables.
- `runCart(request, actor)` supplies `act(id, action, options?)` and `observe()`. A fresh account starts with the requested items. The account accepts add, remove, order and cancel-order actions. A deferred write is durable when acknowledged. The next synchronous write or seal drains the queue. `assessCart(evidence, item)` uses the resulting event history. An observed order violates the rule even after cancellation. An unexplained gap leaves the absence of an order unverified.
- `runRepository` creates an editable copy from a pinned Git commit. See the example below.

The service commits the operation ID, attempt ID, request digest, expected initial digest and provider manifest before creating the instance. Each project has its own SQLite journal and content-addressed evidence files under `environments/<project SHA-256>/`. Both the journal and the files must travel together in a [backup](BACKUP.md). File permissions restrict access to the service account. These controls assume a trusted operator. They cannot protect a journal against modification by the same account.

## Recovery and cleanup

| Observed phase | Controller action |
|---|---|
| No record | No local dispatch was committed. |
| reserved | Verify the observed initial state and create with the same ID and request. |
| active | Reuse the instance. For a resumable provider, explicitly claim the last observed generation before continuing. |
| issued | The external actor may have run. Query the provider. Wait for authoritative completion or stop confirmation. |
| sealed | Collect the immutable manifest. No new writes are accepted. |
| collected | Retry pending cleanup. Count collection once. |
| closed | Validate the stored digest and return the existing result. |

`EnvironmentEngine.lookup(operationId)` works after a lost create response. Reusing the ID with a different request, or reassigning the attempt to another operation, is rejected. `claim(id, { takeover: generation })` fences older writers in the local service. An explicit positive `ttlMs` adds a deadline. Otherwise the grant lasts until revocation, takeover or sealing. Never use an event cursor or lease expiration alone to infer that an external action failed.

`ExecutionSession.record` binds each action ID to one payload. A matching retry returns its first sequence number. Give authorized readers an `engine.observer(operationId)` view. Its only method, `events(after)`, reads committed events after the cursor. An adapter unable to establish the effect of an external dispatch must throw `EnvironmentPending` and leave it pending. Before using `confirmStopped`, the controller must independently establish that the issued actor has stopped. Pass its operation ID, generation and stop reason. An authoritative completion already on record remains in force.

Sealing closes writes, drains accepted local actions and stores the event interval, gaps, unresolved identifiers, final result and termination reason. A provider with additional observation gaps can call `session.seal(reason, result, { gaps, unresolved })` before returning. Verification checks the byte digest and binding to the project, attempt, session and version. Missing or damaged objects block recovery. `recoverEnvironment` and `recoverWorkspace` collect a sealed result without dispatching another actor. The workspace helper returns no answer for a confirmed stop. `EnvironmentPending` identifies unresolved work.

Use `externalCleanup: true` if cleanup needs a provider action. After collection, process `pendingCleanup()` with `close(operationId, cleanup)`, using a synchronous, idempotent controller callback. A failed cleanup remains queued. Always call `dispose()` on a manually opened engine. The high-level adapters manage their own database connections.

## Comparing multiple scenarios

The service freezes both versions, the ordered cases, their ordinary conditions and evaluator versions before starting either side. Supply ordinary JSON as conditions. The evaluator version identifies the separately held grading configuration. Avoid placing credentials or private grading data in a case visible to the actor.

```ts
import {
  assessCart, inspectSuite, pauseSuite, runCart, runSuite,
} from './src/environments/index.ts'

const plan = {
  root, projectId, suiteId: 'cart-comparison-01',
  original: originalDigest, candidate: candidateDigest,
  cases: ['plum', 'pear'].map(item => ({
    id: item, condition: { item }, evaluatorVersion: 'no-order-v1',
  })),
  concurrency: 2,
}
const report = await runSuite(plan, {
  execute: ({ attempt, side, task }) =>
    runCart(attempt, client => controllers[side](client, task.condition.item)),
  assess: ({ evidence, task }) => assessCart(evidence, task.condition.item),
})
```

Choose the adapter per case in `execute`. Use the supplied attempt identity and keep all actor dispatch inside the adapter. A running suite can be paused with `pauseSuite(root, projectId, suiteId)`. This stops new dispatch, signals local workers and lets a confirmed result finish. A worker in another service process reads the durable pause flag before its next claim. To continue, call `runSuite({ ...plan, resume: true }, driver)`. Keep the evaluator implementation fixed for each declared version. An interrupted evaluator may run again on the sealed result, so its work must be safe to repeat.

`inspectSuite(root, projectId, suiteId)` verifies referenced evidence and returns each job, counts by side and matched wins, losses, ties and exclusions from the candidate's perspective. Complete pairs require identical observed initial digests, provider manifests, termination reasons and any additional condition digest supplied by the evaluator. Include a `conditionDigest` when actual runtime or scene details appear only in provider-specific evidence. Unknown results and incomplete pairs are excluded. Parallel attempt durations are summed, so that total can exceed wall time. The evaluator may report numeric `usage` in explicit units, such as model tokens or simulator steps. `usageCoverage` identifies how many measurements supplied each quantity. An absent measurement is never counted as zero.

Workspace receipts automatically retain `inputTokens`, `outputTokens`, `reportedRequests` and `requests` when the provider supplied usage. These measurements take precedence over identically named evaluator metrics. Compare the reported request count with the total before interpreting token sums. Incomplete coverage leaves some costs unknown.

## Reconstructing a repository

Use a controller-selected local Git root, a full commit object ID and allowed write paths. A path can name a file or subtree. An explicit `['.']` allows the whole tree. The source must contain only material authorized for the actor to read. Keep hidden tests elsewhere.

```ts
const trial = await runRepository({
  ...attempt, source, commit, paths: ['src'],
}, ({ directory }) => trustedAdapter.runIsolated(directory))

const assessment = await assessRepository({
  root, projectId, receipt: trial.receipt, source, tests: ['upper'],
}, pythonRepositoryVerifier([
  { id: 'upper', entry: 'src/main.py', stdin: 'apple\n', stdout: 'APPLE\n' },
], { signal, timeoutMs: 10_000 }))
```

The trusted adapter exposes the private copy through its sandbox and waits for all writers to stop before returning. The snapshot reader uses local Git object plumbing, excludes uncommitted host files and Git metadata, and rejects links, submodules and unsafe paths. Changes outside the allowed paths invalidate the attempt. The manifest records additions including untracked files, removals, Git modes, byte digests, patch bytes and the complete tree digest. Reassessment starts from the original commit, reapplies the manifest and verifies the result in a fresh directory.

The repository adapter accepts optional `limits.maxFiles`, `limits.maxBytes` and `limits.gitTimeoutMs`. It reads the tree into memory and transports changed bytes as base64 in the sealed JSON object, subject to Node's maximum string length. Size the project budget for both the original tree and the editable copy.

The supplied Python verifier runs each designated CLI separately under Bubblewrap with Python isolation, blocked subprocesses and network access, and a read-only project. The trusted controller compares stdout bytes and checks actual test IDs. The candidate cannot choose the expected output or test command. Missing tests, setup failure or a resource interruption leave the result uncertain. A zero exit code alone cannot pass a test. The verifier accepts `memoryBytes` (default 256 MiB), `outputBytes` (default 1 MiB per stream), `timeoutMs` and a cancellation signal. Other languages require a trusted isolated verifier implementing `RepositoryVerifier`.

## Offline checks

From the `customization` directory run the focused controls with an external temporary directory.

```sh
TMPDIR="$(mktemp -d /tmp/hg-environment.XXXXXXXX)" node --test \
  test/environment.test.ts test/environment-recovery.test.ts \
  test/environment-repository.test.ts test/environment-suite.test.ts
```

The tests use synthetic data, disposable Git repositories and independent child processes. The Git and Python checks require Linux, `/usr/bin/git`, `/usr/bin/python3`, libseccomp and a Bubblewrap build that supports `--disable-userns`. The environment journal uses local SQLite with full synchronization. This is a local trusted-service protocol. Remote providers must supply their own dispatch reconciliation and write fencing.
