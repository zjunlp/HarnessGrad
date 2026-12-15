# Retrying and resuming a customization run

Generate a UUID for each intended run. Include it as `operationId` in `POST /api/customization/runs`. If the response is lost, resend the same JSON with the same UUID. The service returns HTTP 202 and the latest snapshot of the original run, including any pause, question or completed result. Repeating the request never starts or resumes work.

- If you saved only the UUID, use `GET /api/customization/operations/{operationId}`. It returns just the run ID as `{"id":"…"}` or HTTP 404 for an unknown request. Lookups never schedule work.
- Reusing the UUID with different input returns HTTP 409. Object key order is immaterial. String contents, array order, private checks, project references and omitted fields all matter.
- Use a fresh UUID for a deliberate repeat or a changed request. Omitting the UUID creates a separate run on every accepted submission. Rejected submissions reserve no UUID.
- The association lasts in the same SQLite database. A short transaction saves the request digest, run ID and queued snapshot together before dispatch. The service uses SQLite WAL with full synchronization on local storage. Each data directory has a single service owner.

Console stores an unconfirmed request ID and an input fingerprint in tab-local storage. A reload can recover an accepted run without saving the user's answers or source files in the browser receipt. A lookup that returns 404 does not automatically send another request. Use the same inputs for a manual retry.

## Waiting for a slot

Set `HG_CUSTOMIZATION_CONCURRENCY` to a positive integer to limit simultaneous runs. Leave it blank or unset to run without an extra limit. The limit applies to runs, so the two sides of a comparison can still execute in parallel within one run.

New and resumed runs join the same FIFO queue. SQLite saves the complete queued snapshot and its dispatch order in one transaction. The service claims a slot and removes the ticket before starting the first request. It wakes the next run when an active job finishes, fails or pauses. The elapsed clock and `HG_CUSTOMIZATION_TIMEOUT_SECONDS` start when a slot is granted. Pausing a queued run removes it from the queue. An explicit resume places it at the end. Cancelling it prevents dispatch.

Leaving `HG_CUSTOMIZATION_TIMEOUT_SECONDS` unset gives the workflow no overall deadline. If configured, Console shows the limit before submission. Once the service claims the run, the main agent, evaluator and Console share one deadline. A resume starts a fresh allowance. Total runtime includes completed execution intervals and excludes queue and pause time.

Console also shows how long the main agent has been waiting for a model reply, even when the evaluator or a research job is active. Transport retries count toward the same wait. The activity log records the request phase and duration without storing the model response in the timing event.

## Schema upgrades

The run database, method database and each library have their own SQLite schema version. Each database upgrades in a transaction on open. A failed step leaves that database at its prior version. A service cannot write a schema newer than the one it understands. Take an [offline backup](BACKUP.md) before upgrading.

## After an interruption

Opening the service preserves completed runs and questions. A clean shutdown pauses active and queued jobs. After a crash, [unclaimed tickets](QUEUE.md) dispatch automatically in order and can incur charges. Claimed jobs and ambiguous legacy records wait for an explicit resume. A recorded stop request cancels further work. Reopening a browser or retrying the initial POST does not trigger a new model call.

Use `GET /api/customization/runs/{id}` to inspect the saved result. Use `POST /api/customization/runs/{id}/resume` to continue a paused or recoverable failed run. The service checks the configured model names, harness version and saved dependencies. New runs also record a fingerprint of the model endpoints and customization protocol. Restore those settings before resuming or comparing components. API keys can be rotated separately. Only one request can claim the paused or failed snapshot. A competing request receives HTTP 409.

**Resuming can incur charges.** Saved answers and judgments are reused. If the provider accepted a call before its result was saved, an explicit resume can send that call again. A local request UUID cannot determine whether an external provider billed an interrupted call.

## Resuming independent acceptance

SQLite stores the selected version, prepared conditions, private files and methods, input drafts, derived expectations, case reviews, individual answers and the evidence already collected. The service starts a fresh Pi session with the saved work. Retrying an unchanged task can resume at answer derivation or review. An executed task retains its results. A failed reinstall resumes at delivery.

The evaluator can save opinions with `record_assessment` and finish with `submit_assessment`. Each valid opinion survives errors on other conditions. A rejected correction reopens the affected condition. On a retry, `acceptance_state` lists the remaining conditions and shows which observations apply to each one. The evaluator can submit just the repairs, or send a summary alone when all opinions are saved. Before completion the service checks the saved opinions against subsequent measurements. An opinion that only appeared in an interrupted model response cannot be recovered.

Evidence numbers such as `V2P3` are local to the selected version. The stored report keeps the full identifiers. Rereading an identical observation with the same scope reuses the original evidence number. Running a new script creates a separate measurement. When a time limit is configured, the reviewer receives the same remaining budget as the author. Continuing after a timeout starts a new time allowance.

The run API and event stream publish review progress while work is active. The detailed assessment and links appear after the run reaches `ready` or `unchanged`. Drafts, private files, method bodies, notes and raw verification receipts stay in the service database. The owner-facing API still carries the original run inputs and comparison data. Restrict access to the API and backups accordingly.
