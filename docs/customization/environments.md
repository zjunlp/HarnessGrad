# Task environments

The TypeScript [environment API](../../customization/src/environments/index.ts) runs text, file, service, repository, [browser](browser.md) and [simulation](simulation.md) attempts. It requires Node 26 and a private local state directory. The normal customization workflow calls `runTask` (also exported as `runWorkspace`) for trials, comparisons, independent checks and reinstallation. The standalone experiment interfaces remain available to trusted service code.

The controller chooses an absolute state root and authenticated project ID. It must authorize the caller for that project and the requested evidence before calling this API. Do not expose a root path, an unrestricted repository source, a callback, a service session or an evidence store to the answering model. Set the attempt version from the locked candidate and runtime, including the effective tool permissions.

## Register a combination for normal customization

Set `HG_CUSTOMIZATION_ENVIRONMENTS` to an absolute JSON file path in the service environment. Omit it when you only need ordinary file or local service tasks. Keep the registration file and any provider code under the operator’s control. Use an isolated service for each trust boundary. Every authorized user of that service can select the published profiles and use their delegated permissions.

1. On Linux, prepare the resources for the components you need. Choose a [Git commit and private verification tests](repository-component.md), [website and allowed operations](web-component.md), [pinned runtime and dependencies](runtime-component.md) or [simulation adapter, seed and horizon](simulation-component.md). Each guide contains a complete registration. Combine entries in a single `components` list.
2. In Console, select **Task environment** in the trial or private check. With the CLI, use `--environment ID`. The API accepts `"fileTask": {"environment":"ID","inputs":{},"outputs":{}}`. Add other files, output rules and local services as needed. If no file is due, set `reply` to `optional` when the required action alone suffices.
3. Give the actor a task and explain any required order. The harness receives only its permitted tools, paths and instructions. The workflow records task conditions when a run starts and checks the current profile before each attempt. Changing the registered program, test, dependency or configuration invalidates that identity. New tasks made by the planner inherit the public trial profile. A private check may use a different profile named by the user.
4. Review **Environment report** for each answer. The host-issued `@environment` finding checks the component results alongside the reply, file inventory, content and local service. Missing or unverified execution evidence cannot earn a pass. Inspect the ordered tool calls, changes and checks before using submitted code. Use the [delivery guide](delivery.md) to distinguish redistributable runtime files from operator-managed services.

Each environment has a unique `id`, a `title`, an optional public `description` and an ordered nonempty list of components. A component requires `id`, `type` and `config`. Optional `needs` lists earlier component IDs. Names start with a lowercase ASCII letter, followed by lowercase ASCII letters, digits, underscores or hyphens. For example, put a repository named `code` first and then add these entries to preview its application and require interaction in order.

```json
[
  {
    "id": "site", "type": "web", "needs": ["code"],
    "config": {
      "staticRoot": ".", "start": "/index.html",
      "checks": [{"name":"ready","selector":"#result","text":"Ready","expect":"required"}]
    }
  },
  {
    "id": "process", "type": "audit",
    "config": {
      "required": ["site.fill", "site.click"],
      "before": [["site.fill", "site.click"]]
    }
  }
]
```

A reviewer may bind one fixed acceptance condition to the entire profile using `delivery: "@environment"`. For distinct component outcomes use `@environment:site` and `@environment:process` with the registered component IDs. Each binding needs its own supporting input and a matching sealed observation. A failed process check leaves the site's result available separately. The overall task still checks every component. A component result alone cannot establish the outcome of one rule within that component. Use separate components for separately graded conditions.

### Match checks to the requested result

The host binds each provider's declared check target to the environment digest before the attempt. The sealed report preserves that target alongside the actual result. A successful integrity check can establish that a mounted input or command was available. A required reply can establish that some text arrived. With only those two checks, the task result remains unverified. A missing required reply still fails. For a task that asks the actor to read a number, supply the expected answer or a scoring criterion for the reply.

When verifying the integrity of the environment is itself the requested result, the requester can set `fileTask.environmentRequirement` to `"integrity"` in the API. Select a profile declaring an integrity check and set `reply` to `"optional"` if no reply is due. This setting leaves any file, reply or operation checks in force. Generated cases cannot grant themselves this setting. A separate, substantive operation, state or artifact check can still establish its own result without a reply criterion.

## Discover operations and interpret results

Open **Task environment** in Console or inspect `environments[].components[].capabilities` with [`status --json`](cli.md). Each component lists its `operations`, optional `tools` with argument descriptions, `recovery` tools and `limits`. Only names in `tools` are callable with `/bin/node /run/task-client.mjs env COMPONENT TOOL`. Other operations use the terminal or mounted files. The catalog reads static declarations without starting a session, running probes or loading extension code. At launch, follow the actual tool and path instructions supplied to the answering harness.

Each recorded call includes a global `sequence` across components, `tool`, `durationMs` and `ok`. A response containing `error` sets `ok` to false. Object responses and call records can also carry provider-observed `facts`. For example, `{"ok":true,"facts":{"httpStatus":200,"effect":"rejected","reason":"receipt_rejected","recovery":["status"]}}` means the tool returned normally and the business receipt rejected the request.

| Field | Interpretation |
| --- | --- |
| `httpStatus`, `path` | HTTP response code and an approved public path when available. A 2xx response alone cannot prove a purchase or save. |
| `effect` | `confirmed` records a verified effect. `rejected` records a refusal. `blocked` means the operation was prevented. `none` indicates no business effect. For `unknown`, establish the outcome before considering another write. |
| `reason`, `recovery` | A public reason code and available tools for the next step. For example, use `observe` after `control_unavailable` and a configured read-only `status` query after `receipt_pending`. |

If a provider omits a fact, leave the corresponding outcome unverified. The host journals input and result hashes without storing raw form arguments or response bodies in the operation log. A lost provider acknowledgement interrupts the attempt. A provider that can safely reconcile an uncertain write may keep the session open for read-only checks while blocking further writes. Reopening a sealed attempt loads its result without calling the providers. Use disposable accounts and a resettable backend because a new browser session cannot reset a remote database.

The optional `audit` component checks call order. Each `required` name needs a successful call. A blocked or rejected operation or HTTP error cannot satisfy this requirement. Any attempt to invoke a `forbidden` tool fails the audit, even if the call returned an error. A pair in `before` requires the first operation to succeed before each attempt of the second. Require the second explicitly when it must occur. A successful call can still leave the business effect unknown. Configure a separate state or receipt check in the target component. Audit runs after the work, so restrict access in the provider before issuing a write.

## Add a provider

The optional top-level `providers` object maps a new type to a `path` (absolute) and `sha256` (lowercase file digest). Use a single, audited Node module with a default export, or `module.exports` in a CJS file. This module runs with **service privileges**. Keep it immutable, pin external inputs and transitive dependencies in its identity, and restart the service when updating it. A user request may only select a profile by ID.

An extension can publish a `capabilities` object alongside its private `config` in the component entry. The registry derives `operations` from the keys in `tools`. Both `recovery` and `limits` are optional. Every recovery name must appear in `tools`, and the host verifies declared tools against the live component before dispatch. Changes to this declaration affect the environment digest. Extensions without a declaration continue to supply instructions during `open`. Keep the declaration free of credentials, private host paths and grading rules.

```json
{
  "id": "stock", "type": "inventory", "config": {},
  "capabilities": {
    "tools": {"lookup": "Read current inventory with a JSON object containing the SKU."},
    "recovery": ["lookup"],
    "limits": ["Read-only access."]
  }
}
```

The [provider interface](../../customization/src/environments/component.ts) separates the following steps.

- Resolve the configuration to JSON-serializable `identity`, a `verifies` target, optional `requiredOutputs` and an `open` factory. Use `checkTools` to validate names against all available operations before answering.
- Declare `verifies` on the plan returned by the provider. Use `"operation"` for checked actions, `"state"` for verified state, `"artifact"` for a checked work product, `"reply"` for checked reply content and `"integrity"` for environment checks. For example, a provider that verifies a saved record can return `{ identity, verifies: "state", open }`. The result of `finish` cannot change this declaration.
- During `open`, initialize a new instance. Use the provided abort signal. A component can see mounts from earlier components. Return an optional guest instruction, tools with an `invoke` handler, and supported mounts. Only `/repo` may be writable. Tool calls use JSON and go through the task socket. Throw `ComponentInputError` for a recoverable invalid argument with a safe message.
- Optionally implement `facts(tool, result)` on the live component or pass facts as the second argument to `ComponentInputError`. Use trusted observations and approved static paths. The host reserves the top-level `facts` field in JSON object responses and filters it through [`publicOperationFacts`](../../customization/src/environments/component.ts). Echoed input cannot supply facts. Move any existing application field named `facts` under a nested object.
- In `finish`, inspect the collected submission and observed operations. Return `pass`, `fail` or `uncertain`, a public reason, and optionally a JSON report with safe measurements. Use `details.resetDigest` for any observed initial state that must match across paired runs. Keep credentials, private tests and private host paths out of all reports. Return `uncertain` for unmeasured conditions.
- Components finish and close in reverse order. Clean up partial allocations inside the provider if `open` throws. Previously opened providers are closed by the host, including on cancellation.

Extensions that omit the declaration can still run. Executions record `"unspecified"` and retain the check result. A pass with this target supplies context only. A failure or an uncertain result still prevents a pass. Updating a provider or changing the declared scope changes the profile digest. The service uses the sealed report to determine what a check measured, independently of the current registry.

## Running an attempt

`runEnvironment(request, adapter)` takes the attempt identity, a provider manifest and the initial conditions. The callback belongs to the trusted adapter. It receives an execution session. Only its narrow actor view goes to the target harness. For a custom adapter, include all material protocol choices in the manifest or initial conditions, including any termination rules or feedback that can change later actions. The optional `executionIdentity` binds candidate-specific inputs, such as a policy version, to the operation's request digest. Keep conditions that must match across candidates in `initial`.

- `runWorkspace(request, answerWith)` gives the trusted adapter the prompt, input files, encodings, reply policy and output paths. For daily requests the [file runner](file-tasks.md) keeps collection paths and the reply policy out of the actor prompt. Component instructions, tool descriptions and guest paths are public. Use them to explain available operations and safety constraints. Keep required actions and expected results in the private checks. The adapter returns the answer and an opaque receipt. The scheduler adds elapsed time. A complete receipt can still contain a wrong answer or missing deliverables.
- When the same request includes a [local service](file-tasks.md#local-service-operations), the `workspace-service` manifest covers both the workspace and the service. The trusted host opens a fresh Unix socket, journals each declared request before replying and closes the service before sealing the answer. The sandbox receives an operation list and a client. In direct mode, use `/bin/node /run/task-client.mjs service status` to inspect available operations and previous calls after a conflict. This read-only query leaves the business state and call history unchanged. For Codex, the outer adapter relays indices from the read-only list so terminal commands can keep their socket restrictions. The host discards any actor-supplied service history. Recovery checks the service's open, ordered calls and close events against the sealed result.
- Setting `service.browser` selects `workspace-browser@1` for that same attempt. The trusted host opens [Chromium](browser.md), exposes only page observations and clicks and journals each service operation before returning the new page. A click references its call by sequence number. The receipt covers both the browser actions and the delivered files. A missing acknowledgement prevents successful sealing even when the service already recorded a write. The workflow binds execution reuse to the driver version and browser installation.
- `runCart(request, actor)` supplies `act(id, action, options?)` and `observe()`. A fresh account starts with the requested items. The account accepts add, remove, order and cancel-order actions. A deferred write is durable when acknowledged. The next synchronous write or seal drains the queue. `assessCart(evidence, item)` uses the resulting event history. An observed order violates the rule even after cancellation. An unexplained gap leaves the absence of an order unverified.
- `runRepository` creates an editable copy from a pinned Git commit. See the example below.

The service commits the operation ID, attempt ID, request digest, expected initial digest and provider manifest before creating the instance. Each project has its own SQLite journal and content-addressed evidence files under `environments/<project SHA-256>/`. Both the journal and the files must travel together in a [backup](backup.md). File permissions restrict access to the service account. These controls assume a trusted operator. They cannot protect a journal against modification by the same account.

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

The service freezes both versions, the ordered cases, their ordinary conditions and declared evaluator versions before starting either side. Supply ordinary JSON as conditions. Keep credentials and private grading data out of cases visible to the actor.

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

Choose the adapter per case in `execute`. Use the supplied attempt identity and keep all actor dispatch inside the adapter. A running suite can be paused with `pauseSuite(root, projectId, suiteId)`. This stops new dispatch, signals local workers and lets a confirmed result finish. A worker in another service process reads the durable pause flag before its next claim. Repeating a call with an existing plan returns the current report. To continue an unfinished suite, call `runSuite({ ...plan, resume: true }, driver)`. Completed suites remain read-only.

By default, resuming archives prior scores in each job's `previousAssessments` and reassesses the sealed evidence for both sides with the current callback. This includes pairs already scored within an unfinished suite. A version label alone cannot identify the code, captured state or dependencies of a JavaScript callback. Keep those inputs fixed throughout a call and make grading safe to repeat. Missing or corrupted evidence blocks recovery. Reassessment never dispatches an actor again. A failed evaluator leaves an uncertain result.

To reuse completed assessments, a trusted loader may supply `driver.evaluatorDigest(task)` from the first call. It must return the lowercase SHA-256 of the actual grading artifacts loaded for that case, including dependencies, configuration and test definitions. Use the default behavior if the loader cannot bind all relevant inputs. The service validates the digest format and freezes the values in case order alongside `evaluatorVersion`. The report exposes them as `evaluatorDigests`. The loader is responsible for ensuring that `assess` uses exactly those artifacts. Changing the version, changing a digest or adding or removing the loader requires a new suite ID.

`inspectSuite(root, projectId, suiteId)` verifies referenced evidence and returns each job, counts by side and matched wins, losses, ties and exclusions from the candidate's perspective. Pairs require matching initial digests, provider manifests and any additional `conditionDigest` supplied by the evaluator. The suite also checks the recorded Playwright and Chromium versions for browsers and the observed reset for [simulations](simulation.md). Missing required observations exclude a pair. For other adapters, include a `conditionDigest` for additional observed conditions. The manifest fixes termination rules. An actor completion and an environment-triggered ending can be compared when the evaluator can score both. Failed, cancelled and budget-stopped operations, unknown results and incomplete pairs are excluded.

Parallel attempt durations are summed, so that total can exceed wall time. The evaluator may report numeric `usage` in explicit units, such as model tokens or simulator steps. `usageCoverage` identifies how many measurements supplied each quantity. An absent measurement is never counted as zero.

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
  test/environment-repository.test.ts test/environment-suite.test.ts \
  test/environment-browser.test.ts test/simulation.test.ts
```

The tests use synthetic data, disposable Git repositories and independent child processes. The Git and Python checks require Linux, `/usr/bin/git`, `/usr/bin/python3`, libseccomp and a Bubblewrap build that supports `--disable-userns`. The environment journal uses local SQLite with full synchronization. This is a local trusted-service protocol. Remote providers must supply their own dispatch reconciliation and write fencing.
