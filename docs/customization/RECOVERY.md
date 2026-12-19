# Retrying and resuming a customization run

Generate a UUID for each intended run. Include it as `operationId` in `POST /api/customization/runs`. If the response is lost, resend the same JSON with the same UUID. The service returns HTTP 202 and the latest snapshot of the original run, including any pause, question or completed result. Repeating the request never starts or resumes work.

- If you saved only the UUID, use `GET /api/customization/operations/{operationId}`. It returns just the run ID as `{"id":"…"}` or HTTP 404 for an unknown request. Lookups never schedule work.
- Reusing the UUID with different input returns HTTP 409. Object key order is immaterial. String contents, array order, private checks, project references and omitted fields all matter.
- Use a fresh UUID for a deliberate repeat or a changed request. For new projects, omitting the UUID creates a separate run on every accepted submission. A reply to an open question has a single successor, even across different request IDs. Rejected submissions reserve no UUID.
- The association lasts in the same SQLite database. A short transaction saves the request digest, run ID and queued snapshot together before dispatch. The service uses SQLite WAL with full synchronization on local storage. Each data directory has a single service owner.

Console stores an unconfirmed request ID and an input fingerprint in tab-local storage. A reload can recover an accepted run without saving the user's answers or source files in the browser receipt. A lookup that returns 404 does not automatically send another request. Use the same inputs for a manual retry.

## Messages and revisions

Send `POST /api/customization/runs/{id}/messages` with `operationId` (a UUID) and `text`. Retry against the same run with exactly the same pair. Inspect `conversation.messages` on the returned run. The service records the original text before processing. A saved message can be received, read, answered or applied to a new revision. Paused runs wait for an explicit resume.

During active work the service processes messages at checkpoints, including before and after main-agent tools and before publication. An in-flight external request can finish first. Questions use public progress and keep the current version. For a change, the service commits the old run and the successor in one transaction. Read `conversation.nextRunId` on the old run to find the new one. The original cannot publish or resume after that transfer. The successor keeps the project ID, a new revision number and the user's wording. An update that puts saved criteria in doubt waits for review in the editor.

When the user explicitly offers public background without changing requirements, the main agent can receive it in the active Pi session. The service checks that the text is safe for the current project and keeps the message pending until Pi consumes it. The next main-agent action must account for a pending supplement. A change to inputs, expected results or permissions still requires a revision or clarification.

On resume the host reconstructs an authorized [Pi checkpoint](PLANNER.md#continuing-a-session) from the current revision and confirmed work. The main agent and independent reviewer each get their own record. The reviewer cannot recover another reviewer's conversation, and the main agent cannot open private validation material through a history reference.

Answering a pending clarification directly creates its successor. Two clients sending the same reply get the same successor. A different reply to the closed question returns HTTP 409. An edit that changes the required output should update the original expected output and any reserved checks at the same time.

A run ID identifies one attempt. Its `conversation.revision` identifies the submitted requirements within the project. Repeating them, including in a controlled component comparison, can produce another run on the same revision. The service keeps the submitted case and reference separate from generated examples. An agent-generated input does not become a user requirement when the user sends an update.

Each execution records its input, component and environment digests, side, scope, revision, grading version and outcome. A public answer from the immediate parent can be regraded when the visible task, ordered components, environment and answer digest match unambiguously. An expected-output change alone can preserve the answer. A changed input, an explicit contrast, a private check or an installation trial needs a separate measurement. An interrupted or unconfirmed file does not earn a grade. A complete result received after pause stays private until resume verifies it. Historical results without execution receipts remain viewable. Start a new revision to measure them again.

For new workspace attempts, the [environment journal](ENVIRONMENTS.md#recovery-and-cleanup) ties the dispatched operation to the execution ID. Resume can recover a sealed answer whose run snapshot was interrupted. If the operation is still `issued`, the service waits for confirmation. A trusted operator must verify the actor has stopped before calling `EnvironmentEngine.confirmStopped` with the observed generation. A timeout alone cannot establish that the previous process stopped. An integrity failure requires checking the journal and evidence files together.

## Waiting for a slot

Set `HG_CUSTOMIZATION_CONCURRENCY` to a positive integer to limit simultaneous runs and manual regrades. Leave it blank or unset to run without an extra limit. Each run or regrade occupies one slot. The two sides of a comparison can still execute in parallel within one run.

New and resumed runs join the same FIFO queue. SQLite saves the complete queued snapshot and its dispatch order in one transaction. The service claims a slot and removes the ticket before starting the first request. It wakes the next run when an active job finishes, fails or pauses. The elapsed clock and `HG_CUSTOMIZATION_TIMEOUT_SECONDS` start when a slot is granted. Pausing a queued run removes it from the queue. An explicit resume places it at the end. Cancelling it prevents dispatch.

Leaving `HG_CUSTOMIZATION_TIMEOUT_SECONDS` unset gives the workflow no overall deadline. If configured, Console shows the limit before submission. Once the service claims the run, the main agent, evaluator and Console share one deadline. A resume starts a fresh allowance. Total runtime includes completed execution intervals and excludes queue and pause time.

Console also shows how long the main agent has been waiting for a model reply, even when the evaluator or a research job is active. Transport retries count toward the same wait. The activity log records the request phase and duration without storing the model response in the timing event.

## Schema upgrades

The run database, method database and each library have their own SQLite schema version. Each database upgrades in a transaction on open. A failed step leaves that database at its prior version. A service cannot write a schema newer than the one it understands. Take an [offline backup](BACKUP.md) before upgrading.

Run database schema 9 keeps user requirements in `project_requirements` and execution attempts in `execution_receipts`. The new `planner_results` table stores selected [public tool results](PLANNER.md#continuing-a-session) as model-visible JSON with integrity digests. It starts empty on upgrade. It omits call arguments, private evaluation results and worker transcripts. Keep backups private because results can contain project files and answers.

The run database also stores manual regrade reports and request identities, supports multiple request receipts for one clarification and verifies stored ZIPs against a digest. When upgrading an older archive the first digest covers the bytes present at migration time. It cannot detect damage that predates the upgrade. The [method database](MEMORY.md) upgrades to version 5. Global sharing and external script permissions are withdrawn. The owner must choose recipient projects again. To roll back, restore the pre-upgrade backup into a new directory and point the older service there. Keep the upgraded directory to retain any later results.

## Manual regrades

`POST /api/customization/runs/{id}/regrade` accepts a one-based `comparison` index into the complete comparison list, a nonempty `reason` and a new `scoring` plan. The [CLI example](CLI.md#手动复评公开案例) uses the same JSON. Only public `development` cases in `ready` or `unchanged` runs are eligible. The service grades stored answers with the new plan's own controls. It never supplies private review samples to the new program. A model criterion uses the current customization model and can incur charges.

The response contains a copy of the comparison with the revised grades, the prior grades in `revisions` and a separate `manualRegrade` receipt. `GET /api/customization/runs/{id}` and `node customization/src/cli.ts show "$RUN" --json` list these receipts in `manualRegrades`. Each receipt links to the original comparison and includes the time, reason, grading version, control outcomes and verdicts. The service stores these reports separately from the original evidence, decision, selection and archive. Keep your plan file to reproduce the check. The receipt omits scripts and sample answers.

Manual regrades require a free slot and return HTTP 409 when the limit is reached. Each request gets its own `HG_CUSTOMIZATION_TIMEOUT_SECONDS` allowance. Disconnecting cancels an in-flight regrade. A timeout returns HTTP 408. A cancelled or failed request saves no partial report. Use a fresh `operationId` UUID in the POST body for each intended regrade. Query it with `GET /api/customization/runs/{id}/regrade/{operationId}`. A repeated, identical POST or a GET returns the saved successful report. Unknown IDs return 404 on lookup. A conflicting payload, a pending request, a failed attempt or an uncertain outcome returns 409 without another model call. A new ID authorizes a new attempt. If the POST omits its ID the service generates one, so repeating an anonymous POST can incur another charge.

## After an interruption

Opening the service preserves completed runs and questions. A clean shutdown pauses active and queued jobs. After a crash, [unclaimed tickets](QUEUE.md) dispatch automatically in order and can incur charges. Claimed jobs and ambiguous legacy records wait for an explicit resume. A recorded stop request cancels further work. Reopening a browser or retrying the initial POST does not trigger a new model call.

Use `GET /api/customization/runs/{id}` to inspect the saved result. Use `POST /api/customization/runs/{id}/resume` to continue a paused or recoverable failed run. The service checks the configured model names, harness version and saved dependencies. New runs also record a fingerprint of the model endpoints and customization protocol. Restore those settings and both [thinking levels](README.md#thinking-levels) before resuming or comparing components. Runs without a record of both levels can be inspected and their components reused in a new run. They cannot be resumed or used for controlled component comparisons. API keys can be rotated separately. Only one request can claim the paused or failed snapshot. A competing request receives HTTP 409.

A public background job keeps its execution IDs and progress cursor across restarts. After a restart, `wait_trial_job` returns the job and public receipt summaries. Use `inspect_trial_execution` for the verified result. A live job can also expose operations before it submits its answer.

The managed web component records a write intent before forwarding a permitted business write to a site. It stores the component ID without the form payload. If the answer was sealed, recovery can use it. If an attempt stops without a saved answer, a write without a recorded rejection blocks automatic redispatch of that attempt, even after another restart. The browser treats HTTP 4xx responses other than 408 as rejections. Check the business system before deciding whether to run again. Separate trials and installation checks can each write to the site. Use an isolated test account and a resettable service for these operations.

**Resuming can incur charges.** Saved answers and judgments are reused. If a planner call was interrupted before its result was saved, an explicit resume can send that call again. A local request UUID cannot determine whether an external provider billed an interrupted call.

## Resuming independent acceptance

SQLite stores the selected version, [case plans](PROCESS.md#read-the-case-plans), prepared conditions, private files and methods, input drafts, derived expectations, case reviews, individual answers and the evidence already collected. The service starts a fresh Pi session with the saved work. Retrying an unchanged task can resume at answer derivation or review. A retry uses the same planned input. An executed task retains its results. If the evaluator has already submitted valid opinions, it can address a [specific gap](EVIDENCE.md#deciding-when-to-stop) or amend its proposal using the saved findings.

The evaluator can save opinions with `record_assessment` and finish with `submit_assessment`. Each valid opinion survives errors on other conditions. A rejected correction reopens the affected condition. On a retry, `acceptance_state` lists the remaining conditions and shows which observations apply to each one. The evaluator can submit just the corrections. If [planned checks](EVIDENCE.md#planning-independent-cases) remain unfinished, the evaluator can resume them or explain why testing stopped. Before completion the service checks the saved opinions against subsequent measurements. An opinion that only appeared in an interrupted model response cannot be recovered.

Evidence numbers such as `V2P3` are local to the selected version. The stored report keeps the full identifiers. Rereading an identical observation with the same scope reuses the original evidence number. Running a new script creates a separate measurement. When a time limit is configured, the reviewer receives the same remaining budget as the author. Continuing after a timeout starts a new time allowance.

The run API and event stream publish review progress while work is active. The detailed conditions, linked evidence and evaluator's proposal appear after the run reaches `ready` or `unchanged`. A failed delivery can still expose the aggregate assessment and recommended version. Drafts, private files, method bodies, notes and raw verification receipts stay in the service database. The owner-facing API still carries the original run inputs and comparison data. Restrict access to the API and backups accordingly.

## Retrying delivery

If the run pauses or fails during packaging, check the **Delivery** report. Correct the execution problem, then choose **Retry delivery** when offered, use `node customization/src/cli.ts resume "$RUN" --follow` or send `POST /api/customization/runs/{id}/resume`. With the saved assessment and matching run configuration, the service retries packaging and verification directly. It can reuse confirmed replays. A new public task execution may incur charges.

Check [delivery history](DELIVERY.md#交付失败后继续) for a task that produced a wrong answer after reinstallation. A later pass leaves that failure on record. It can prevent a recommendation to use the package even when the new ZIP is downloadable.
