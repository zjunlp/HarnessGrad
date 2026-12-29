# Retrying and resuming a customization run

Generate a UUID for each intended run. Include it as `operationId` in `POST /api/customization/runs`. If the response is lost, resend the same JSON with the same UUID. The service returns HTTP 202 and the latest snapshot of the original run, including any pause, question or completed result. Repeating the request never starts or resumes work.

- If you saved only the UUID, use `GET /api/customization/operations/{operationId}`. It returns the run ID as `{"id":"…"}` (plus active operation metadata `operation` when running) or HTTP 404 for an unknown request. Lookups never schedule work.
- Inspect active runs via `GET /api/customization/operations`. To cancel an active run, send `POST /api/customization/operations/{operationId}/cancel`.
- Reusing the UUID with different input returns HTTP 409. Object key order is immaterial. String contents, array order, project references and omitted fields all matter.
- Use a fresh UUID for a deliberate repeat or a changed request. For new projects, omitting the UUID creates a separate run on every accepted submission. A reply to an open question has a single successor, even across different request IDs. Rejected submissions reserve no UUID.
- The association lasts in the same SQLite database. A short transaction saves the request digest, run ID and queued snapshot together before dispatch. The service uses SQLite WAL with full synchronization on local storage. Each data directory has a single service owner.

Console stores an unconfirmed request ID and an input fingerprint in tab-local storage. A reload can recover an accepted run without saving the user's answers or source files in the browser receipt. A lookup that returns 404 does not automatically send another request. Use the same inputs for a manual retry.

When a tool confirms that it rejected a request before execution, resolve the reported gap and retry. The tool checks the remaining prerequisites again. Unrelated successful reads do not resolve that gap. If dispatch, a partial write or an unknown result is possible, check the receipt before retrying. A different call ID alone does not authorize another execution.

## Continuing a commission

Use `POST /api/customization/runs` with a `goal` to start a project. For a successor, send `parentId` and the changes. Omit an unchanged goal, trial, scoring plan or attachment so the service can preserve its source. Send an empty string to clear the trial or daily request. An explicitly empty `reference` remains available as empty text. Include `answer` when confirming edited settings in response to a question. The new conversation records the text and its question separately.

An ordinary successor uses the project's current selection. Set `baselineId` to a run ID to request a particular version, or to `null` for a bare control. Answering a question, confirming settings or resuming a run preserves the resolved control. If that version becomes unavailable, restore it or submit an explicit change. A component comparison always tests against its parent.

### Editing groups and cases

In `materialGroups`, submit a new group with `"purpose": "development"` and `cases` to append it. The service assigns missing group and case IDs. Keep those IDs when editing or reordering. Case IDs must be unique. To reuse a group, send its `id` and `purpose` without `cases`. To replace it, include its full new case list. An empty list clears that group. Use `reuseScoring: true` on a replacement case only when its purpose, group, ID, input, files and expected result still match.

Specified checks make the submitted primary trial and development cases mandatory by default. Set `trialMandatory: false` or a group's `mandatory: false` for optional use. A successor retains mandatory checks. Name optional groups to include them again. Editing a request while it awaits your reply also keeps unchanged optional groups.

## Messages and revisions

Send `POST /api/customization/runs/{id}/messages` with `operationId` (a UUID) and `text`. Set `allowOutboundSearch: true` to authorize this message as a research clue. Reuse the same ID, text, research permission and clarification intent when retrying. A change to any of these inputs under the same ID returns HTTP 409. Inspect `conversation.messages` for the original text, sequence and status. Paused runs wait for an explicit resume.

The active main Pi session receives messages in sequence. Delivery (`delivery`, `deliveredAt`) and handling (`state`, `processedAt`, `processingStepId`) are separate. The agent can use `reply_to_user` with several `messageIds` and one `influencedDecision` to explain how background notes affected the work. At closing, `finish` can reply to several delivered messages together using `messageIds`, `reply` and `influencedDecision`. The reply and its effect appear in the conversation. Listing IDs alone leaves those messages pending. A message that arrives before the cutoff must be handled before locking the version. Later messages stay in the thread for a follow-up. Compaction rebuilds pending state from the stored conversation.

A persistent write to an external system requires all current messages to be handled. This check runs when the provider declares its write, including during a background trial. The same requirement applies to locking a target or finishing without one. The host records `conversation.closingCutoffSequence` when locking, or at submission for a fixed replay or contrast. Later messages have `afterClosingCutoff: true`. They stay outside this version and cannot start a run or move the cutoff. The user may carry them into a subsequent development run.

Direct controls apply even after the cutoff. To withdraw a message, send `POST /api/customization/runs/{id}/controls` with `{"action":"withdraw_message","messageId":"<UUID>"}`. The service records `withdrawnAt`, stops subsequent delivery and retires affected session context. A request already sent may have reached its recipient. A failed delivery or interrupted run can leave a `pendingReason` on the message.

On resume the host reconstructs an authorized [Pi checkpoint](planner.md#continuing-a-session) from the current revision, active material permissions, and confirmed work. The main agent and peer/acceptance reviewer each get their own record. The main agent cannot open the independent reviewer’s workspace through a history reference.

When the main agent asks a question (`replyMode: message`), send `resolvesClarification: true` and the current `questionId` with the answer to queue that same run. A stale question ID returns HTTP 409. An ordinary message or `--background` can add context or ask about progress without resuming. The answer records its question in `inReplyTo`.

A proposed change to the harness, official baseline, comparison task or user-specified criteria goes through `request_revision`. The agent explains the effect and waits (`replyMode: revision`). Submit the edited commission in the editor, via `POST /api/customization/runs` with `parentId`, or via CLI. The service queues the linked run when the user submits. Follow `conversation.nextRunId` on the waiting run. Ordinary messages remain separate from the submitted goal and retain their original permissions.

When a fixed package needs clarification to grade a new input, the run also waits for a revision. Read `question`, then supply the expected result or a scoring plan in the editor or [CLI](cli.md). The linked run keeps the fixed components and unchanged authorized inputs. The original question and any completed results remain on the waiting run.

A run ID identifies one attempt. Its `conversation.revision` identifies the submitted requirements within the project. Repeating them, including in a controlled component comparison, can produce another run on the same revision. The service keeps the submitted case and reference separate from generated examples. An agent-generated input does not become a user requirement when the user sends an update.

Each execution records its input, component and environment digests, side, scope, revision, grading version and outcome, and every case carries a stable `caseId` independent of array order. An approved execution reuse records `reusedExecutions` with the original execution reference (`sourceRunId`, `executionId`, `reusedAt`) and verified match conditions (`conditions`: input, environment and components digests, harness, harness version, model) without counting a new execution, while reused verdicts record `reusedFrom` provenance. Modifying a candidate never copies another candidate's answers or scores. A new revision can reuse a public answer from its immediate parent under the new criteria when the source, material group, case identity, visible task, ordered components, environment and answer digest match unambiguously. The host verifies current permissions and the sealed execution receipt. An explicitly different case ID or a fresh sample needs its own execution. An expected-output change alone can preserve the answer. A changed input, an explicit contrast or an installation trial needs a separate measurement. An interrupted or unconfirmed file does not earn a grade. A complete result received after pause stays private until resume verifies it. Historical results without execution receipts remain viewable. Start a new revision to measure them again.

For new workspace attempts, the [environment journal](environments.md#recovery-and-cleanup) ties the dispatched operation to the execution ID. Resume can recover a sealed answer whose run snapshot was interrupted. If the operation is still `issued`, the service waits for confirmation. A trusted operator must verify the actor has stopped before calling `EnvironmentEngine.confirmStopped` with the observed generation. A timeout alone cannot establish that the previous process stopped. An integrity failure requires checking the journal and evidence files together.

## Waiting for a slot

Set `HG_CUSTOMIZATION_CONCURRENCY` to a positive integer to limit concurrent runs. Leave it blank or unset to run without an extra limit. Each request occupies one slot. The two sides of a comparison can still execute in parallel within one run.

New and resumed runs join the same FIFO queue. SQLite saves the complete queued snapshot and its dispatch order in one transaction. The service claims a slot and removes the ticket before starting the first request. It wakes the next run when an active job finishes, fails or pauses. The elapsed clock and `HG_CUSTOMIZATION_TIMEOUT_SECONDS` start when a slot is granted. Pausing a queued run removes it from the queue. An explicit resume places it at the end. Cancelling it prevents dispatch.

Leaving `HG_CUSTOMIZATION_TIMEOUT_SECONDS` unset gives the workflow no overall deadline. If configured, Console shows the limit before submission. Once the service claims the run, the main agent, evaluator and Console share one deadline. A resume starts a fresh allowance. Total runtime includes completed execution intervals and excludes queue and pause time.

Console also shows how long the main agent has been waiting for a model reply, even when the evaluator or a research job is active. Transport retries count toward the same wait. The activity log records the request phase and duration without storing the model response in the timing event.

## Database formats

The service uses `~/.local/share/harnessgrad/customization-v2` unless you set `HG_CUSTOMIZATION_DIR`. It creates the directory if needed and reuses it on restart. The run database opens at startup. Other stores open as needed, so a project can have a run database without a methods or component database.

Each store checks SQLite’s `user_version` when it opens a database. A writable store initializes a missing database or one with version 0 and no schema objects. For an existing schema, the recorded version must match the table below. The service rejects an incompatible database naming the exact store and actual vs required version without migrating or deleting files.

| Store | Default path under the data directory | Required `user_version` |
| --- | --- | ---: |
| Runs | `customization.sqlite` | 24 |
| [Methods](memory.md) | `knowledge.sqlite` | 9 |
| Private component library | `library/library.sqlite` | 4 |
| Project component library | `project-library/library.sqlite` | 5 |
| [Local tryouts](tryout.md) | `tryouts/history.sqlite` | 1 |
| [Delivery workbench](workbench.md) | `workbenches/<hash>/history.sqlite` | 1 |

`HG_CUSTOMIZATION_PROJECT_LIBRARY` overrides the project library directory. Its `library.sqlite` follows the same version check. `tryouts/history.sqlite` and `workbenches/<hash>/history.sqlite` use the same strict `PRAGMA user_version` check (`store-schema.ts`) and are excluded from default offline backups. If a version check fails, preserve the files and check the configured paths and service version. To restore a [verified backup](backup.md), choose a destination that does not exist yet.

The run database keeps user requirements in `project_requirements`, attempts in `execution_receipts` (fenced by monotonic `execution_epoch` across `pause`, `cancel`, and workers so stale workers cannot overwrite newer decisions or control states), transactional activities in `run_activities` (with monotonic `seq` assigned inside SQLite transactions), service-level direct outbound controls in `service_controls`, backup continuity state in `restore_state`, and explicit selections in `selection_receipts`. It also stores request identities and ZIP digests (`delivery_archives`). `run_components` preserves the component inventory and references to retained source files. Resumed sessions can inspect those files offline under the current permissions.

If a critical SQLite write or storage failure occurs, the host aborts the affected work immediately without pretending a failure state was persisted, returns HTTP 503 with `code: "storage_unavailable"`, and surfaces unconfirmed storage errors under `/api/customization/status` (`storageErrors`) so operators can restore storage and reconcile receipts before retrying.

Every run snapshot and SSE frame carries `viewMeta` (`source`, monotonic `sequence`, `authGeneration`). SSE events emit `id: <viewSeq>` and support `Last-Event-ID` reconnects, starting each subscription with a fresh authoritative snapshot. Clients enforce a monotonic per-source `(authGeneration, sequence)` floor, discard stale responses from the same `source`, never compare sequences across different `source` values, and perform a full snapshot refresh when receiving an `auth_changed` notification or encountering a source discontinuity or sequence gap.

The `planner_results` table stores selected [public tool results](planner.md#continuing-a-session) with integrity digests. The service verifies the issued public case, submission and access rights before returning evidence. Script attachments include staged public inputs and requested output names. The result contains the captured outputs. Protect backups because they can contain project files and answers.

## After an interruption

Opening the service preserves completed runs and questions. A clean shutdown pauses active and queued jobs. After a crash, [unclaimed tickets](queue.md) dispatch automatically in order and can incur charges. Claimed jobs wait for an explicit resume. A recorded stop request cancels further work. Reopening a browser or retrying the initial POST does not trigger a new model call.

Use `GET /api/customization/runs/{id}` to inspect the saved result. Use `POST /api/customization/runs/{id}/resume` to continue a paused or recoverable failed run. The service checks the configured model names, harness version and saved dependencies. Restore the original model endpoints, protocols and [thinking levels](README.md#thinking-levels), including any separate grader, before resuming or comparing components. API keys can be rotated separately. Only one request can claim the paused or failed snapshot. A competing request receives HTTP 409.

A public background job keeps its execution IDs and progress cursor across restarts. After a restart, `wait_trial_job` returns the job and public receipt summaries. Use `inspect_trial_execution` for the verified result. A live job can also expose operations before it submits its answer.

The managed web component records a write intent before forwarding a permitted business write to a site. It stores the component ID without the form payload. If the answer was sealed, recovery can use it. If an attempt stops without a saved answer, a write without a recorded rejection blocks automatic redispatch of that attempt, even after another restart. The browser treats HTTP 4xx responses other than 408 as rejections. Check the business system before deciding whether to run again. Separate trials and installation checks can each write to the site. Use an isolated test account and a resettable service for these operations.

**Resuming can incur charges.** Saved answers and judgments are reused. If a planner call was interrupted before its result was saved, an explicit resume can send that call again. A local request UUID cannot determine whether an external provider billed an interrupted call.

## Resuming independent acceptance

When a commissioned independent review (`deliveryReview: true`) is interrupted, the service retains the locked version, the commission, the reviewer's notes and workspace, individual answers and calculation records. The reviewer can resume from the saved evidence.

The reviewer may save checks with `record_assessment` and report gaps and grading disagreements (`disputes`) in `submit_assessment`. On resume, `acceptance_state` shows the available evidence, calculations, tool diagnostics and progress against the commission.

Evidence numbers such as `V2P3` are local to the selected version. The stored report keeps the full identifiers. Rereading an identical observation with the same scope reuses the original evidence number. Running a new script creates a separate measurement. When a time limit is configured, the reviewer receives the same remaining budget as the author. Continuing after a timeout starts a new time allowance.

The run API and event stream publish review progress while work is active. The detailed conditions, linked evidence and evaluator's scoped findings appear after the run reaches `ready` or `unchanged`. A failed delivery can still expose the aggregate assessment and recommended version. Private workspace files, method bodies, notes and raw review receipts stay in the service database. The owner-facing API still carries the original run inputs and comparison data. Restrict access to the API and backups accordingly.

## Retrying delivery

If the run pauses or fails during packaging, check the **Delivery** report. Correct the execution problem, then choose **Retry delivery** when offered, use `node customization/src/cli.ts resume "$RUN" --follow` or send `POST /api/customization/runs/{id}/resume`. For an execution failure, the service can retry packaging and verification directly using the saved assessment and matching run configuration. It can reuse confirmed replays. A new public task execution may incur charges.

If the plugin itself needs changes after a failed delivery, choose **Continue from draft** or run `node customization/src/cli.ts continue "$RUN" --reuse-draft --follow`. This starts a new commission with an editable copy of the authorized candidate and its failure report. The failed version stays in the original record. Select a separate baseline for comparisons. The revised package needs its own checks.

Before replaying a task, the service checks earlier installation attempts even when the package changed or a trial row is missing. An outstanding dispatch pauses recovery. A ticket bound to the same package, environment, attempt, sample and grading plan can recover its sealed answer without another dispatch. Before sending a replacement, the service checks business writes separately. A custom provider's write requires a recorded rejection to permit automatic replay. Managed sites use the [site and account journal](web-component.md). Check the operation and business receipt before continuing.

Check [delivery history](delivery.md#交付失败后继续) for wrong answers after installation. A failed task appears beside advice that relied on the affected result. You can download the package for repair when personal use is permitted and the installation, safety and identity checks pass. The service retains failed replays with their original evidence. A read-only JSON delivery report remains available if export is blocked.

If the only gap is a missing installed call or an unspecified use for a script, review that gap before confirming a [project selection](process.md#select-or-install-a-version). To obtain service-side evidence, [continue the commission and verify a new package](delivery.md#重新交付). Local `verify` leaves the service report and selection permissions unchanged.

A point-in-time `snapshot` restore preserves each run's original stage and measurements, marks it `archived: true`, and empties `pending_runs`. The service does not resume archived work or retry uncertain operations. You may read the report, revoke a material group, block publication or tighten outbound permissions. Archived data stays outside automatic calls, recall and default baseline selection. Explicit reuse in a new commission requires current authorization and matching execution conditions.

A later pass leaves the failure on record. Read the original advice, the conflicting evidence and the current technical permissions together.
