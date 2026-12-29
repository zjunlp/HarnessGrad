# Following a customization run

Open **Customize Harness** and choose a run from **Run history**. Inside a run, **Project history** lists versions of that project. Select **All projects** to widen the list. A live run opens **Process**. A completed run or a request for clarification opens **Overview**. New events leave your selected tab in place.

| Tab | What to look for |
| --- | --- |
| Overview | Request, actual output, author’s advice if given, counterexamples, coverage gaps and project selection |
| Process | Current work, elapsed time, tool results, agent decisions, research, issues and model usage |
| Plugins & revisions | Public trial results by revision, changes to components, references and observed use |
| Experiments & results | Case inputs, answers, expected output, file differences, grades and controlled comparisons |
| Acceptance | When commissioned, review progress, checked requirements, unresolved issues and evidence |
| Delivery | Packaged components, installation and removal checks, replay results and earlier attempts |

## Everyday requests and evidence

Enter a short, fixed request when the deployed harness will receive one. A longer public example may name the files to deliver or describe the workflow. The service keeps that example intact. The main agent can also identify one or more everyday requests from the goal and describe what the operator supplies, which tools are available and what the installed components should provide. These descriptions stay outside the answering prompt. Clarifications and additional context stay in this run. A change to the formal comparison or user-defined criteria opens a separate revision.

For example, a public trial might ask for a named reconciliation file while the daily instruction only says “Reconcile today’s invoices”. Both runs can establish that their results match the records. Only an execution with the short instruction and the daily inputs demonstrates what happens under that instruction. File collection paths and grading conditions stay with the runner in this mode. Text the user puts in an attachment or the prompt remains visible.

With `deliveryReview: true`, the independent reviewer can check the exact `dailyRequest` against the recorded inputs. Missing coverage limits what a reviewer can say about everyday use. An example invented by an agent creates no additional user obligation.

A reviewer sees whether the case tests the exact everyday request. A more detailed prompt can still test other requirements. The reviewer checks whether extra hints gave away a result or supplied a judgment the harness was supposed to make.

For a completed review, check `acceptance.field.report.coverage.daily` where available. Follow the measured cases to the actual request, files and outcomes. Reusing familiar inputs or switching reviewers cannot establish performance on new work.

Use **Paired checks** for changes between versions. A single version can pass on a new input without providing a comparison. Check the individual file or service operation before attributing a change to that part of the answer. A control that covers several conditions together may not distinguish each one separately. The [evidence guide](evidence.md) explains what the records can establish.

A request to try a version needs a viewable answer or artifact from that version. For a fixed package, a trial runs the selected package alone unless you also choose a baseline. Other commissions can produce an installable package without a business test when no such check was requested. An installation receipt proves no business outcome.

## Check the commission

Start with the original request and any explicit options. The main agent can use `record_requirements` to document its interpretation, including count and efficiency requirements. Corrections retain the previous reading and its scope. Interpretations can miss a requirement, so check the source passages too.

- Use `evidenceReport.commissioned` for the assigned cases. Compare the required version, observation or grading mode and number of additional answers against what was returned.
- Use `commissionProgress` for quantities and missing work. Check the counting unit and scope. Repeating an input gives another answer to inspect but leaves the number of distinct inputs unchanged. Additional examples do not replace a specific requested task.
- Use `evidenceReport.publicAttempts` to find execution IDs, attempts, retries and their sources. Follow each case to the actual submissions, grades and later evaluations. A failed grade can still come from a complete submission.

For example, two tasks on two versions with one extra answer per version and task require eight answers. If only one task needs grading, expect four grades. A failed repeat matters even when every answer arrived.

Exploration can start with one input. If the main agent ends without locking a target, inspect the available answers by version. The last draft does not become the selected version.

## Ask a question or change the requirements

Before submission, [Online research](research.md#network-and-data-boundaries) lists the recipients and development inputs. Choose off, selected clues or all listed development inputs. Allowing only the goal leaves attachments, answers, criteria and chat history outside the grant.

Use the message box to ask about progress, clarify the task or adjust the exploration. Check the model and visibility notice before sending. **Allow using this message as an outbound research clue** gives permission for that message alone. Queries may include your wording. Use the dedicated input and case editors for attachments and development cases.

While waiting for clarification, **Send note** keeps the question open. **Reply and continue** answers the current question and resumes work. A paused run stays paused when you send a message. **Withdraw** stops future use of a message. Already dispatched requests may have reached their recipients.

The lead agent receives ordinary messages directly. It can answer as it works, record how background information influenced a decision, or address several notes together at closing. A closing response includes both a reply and its impact. Message IDs alone leave the messages open. Read the response in the same conversation.

While a current message awaits handling, the service holds back persistent external writes at dispatch. It checks delivery and response coverage again when saving the decision and message cutoff. A new message that arrives before this point returns to the lead. Later messages are marked outside the current version and start no work on their own. Fixed replays and component contrasts have a cutoff from submission. Withdrawing access, stopping work and confirming a requirements change are separate user actions.

| Message status | What happens next |
| --- | --- |
| **Received** | The service saved the message and will deliver it when the main session is available. |
| **Delivered to lead agent** | The main session received the message. Handling is pending. |
| **Answered** | Read the response in the same run. |
| **Applied to this decision** | Read how your message affected the work. Several notes may share an explanation. |
| **Withdrawn** | The service excludes this message from future delivery. |

Use **Previous requirements** and **Earlier messages** to trace a change. The requirements version follows the project's history. The candidate revisions under **Plugins & revisions** are component changes tried within one run.

To change the answering harness, official baseline, comparison task or required criteria, use **Edit requirements and cases**. The agent can propose a revision and wait for your decision. Submitting the edit creates the linked run. Follow **Continue in new run** to see it. On a completed run, use **Refine requirements**.

If you see **Review requirements and cases**, open the editor and correct outdated answers, file references or scoring rules. The editor lists retained expectations. Submitting the revised run confirms them. Changing the trial prompt clears inherited answer text or a saved scoring plan. **Restore previous case** restores the original trial.

For a literal reply, enter **Expected answer text** and select **Exact match**. To move it into **Custom scoring**, copy the literal text into a `text` criterion and clear the separate expectation. With file delivery, confirm the **Written reply** setting. A file criterion needs a `path`.

## Pause and resume

Choose **Pause** and wait for **Paused**. A message sent while paused waits until you resume. **Resume from checkpoint** continues the same run when recovery is available. It returns to the queue and can reuse confirmed answers and grades. Check [recovery requirements](recovery.md) before retrying. A request that reached a provider may have incurred charges even if no result is visible. **Cancel run** ends the run. Closing the page leaves work running.

Turning off online research leaves other authorized work available. Revoking a material group blocks further use of the affected material. If the session pauses, check which inputs remain authorized. Resuming rebuilds the working context under current permissions. Requests already sent may still have reached their recipients.

## Inspect an operation

Select a current activity or a timeline row. The detail view shows the actor, time, purpose, result and any next step the agent reported. Use related operations to move from a main-agent action to the answers or grading work it started. Parallel requests retain separate timers. A completed tool submission may still have a running background job.

For a public file trial, the grading activity separates files with individual checks, paths marked **No separate content check** and paths still awaiting a content rule. Reading a file as context leaves its own contents unverified. Check the verdict to see which rules actually passed. The activity distinguishes requiring a reply from checking its text, and providing a service from checking its operations.

Search by tool name, query, result text, item or URL. Filter by actor, tool or revision. **Issues only** includes interrupted work and requests for clarification. **Model requests** includes completed low-level requests that the default timeline collapses. Scroll up, select a row or turn off **Follow latest** to pause automatic scrolling. The counter shows new activities matching the current filters. Updates to an existing operation leave the count unchanged. Select **Follow latest** to return to the newest matching operation and clear the count. The full activity list remains available under **Activity log**.

A search result establishes that the agent saw a listing. Look for subsequent reads, imports, citations or observed executions to determine how the agent used it. Tool details contain selected display fields. The timeline does not expose raw model conversations, private reasoning or unrestricted tool payloads.

## Autonomous collaboration and delivery-version independent review

During development the lead may ask for a second opinion on a particular version. Open **Process** for the question, response, findings and any execution references. A consultation may involve reading an implementation, testing a counterexample, checking a calculation or looking up an authorized source. The lead can follow up, revise the candidate or explain why it disagrees.

Request an [independent delivery review](field-study.md#request-a-delivery-review) with `deliveryReview: true` or `--delivery-review`. The reviewer starts with the locked target, request, known counterexamples and access to authorized evidence. It can retrieve prior exchanges as needed. Its signed findings go directly to the user and leave the target fixed. Check which version a prior review covered. A continuation needs its own commission for a fresh review.

Once you receive the package, try it on examples from your own work. Use the [workbench](workbench.md) to test the delivered version or follow the [installation instructions](delivery.md) for the package you downloaded.

Check `operationPermissions` for each action. Downloading an archive, sharing it, using the workbench, running an isolated trial, selecting a project default and obtaining the report have separate checks. When publication is blocked, inspect the permitted actions on that version. A read-only JSON report can remain available without a downloadable package.

## Interpret the result

Start with the actual output and any signed opinions in **Overview**. If the user requested only an answer, check the submitted reply, artifacts or reason for a missing result. A run can end with outstanding checks or with a diagnosis and no selected target. A request for clarification appears separately.

For a proposed switch, compare both versions under matching conditions, paying attention to regressions and cost. For a repair, look for the original fault and its retest. For a claim about future work, look for fresh representative inputs that played no part in development or selection.

- **Requirements** reports the result for the tested version and, when available, the starting version. **Evidence gaps** identifies missing checks or obstacles to a decision.
- **Comparison** and **Changes by requirement** show improvements and regressions. One task can show both.
- **Component use** describes observed access to changed components. Access alone cannot establish which change caused an improvement.
- **Recommendation & opinions** shows each author's advice, corrections and objections. Follow the cited answers or individual checks. If a reference changes, check the affected scope and the reason for review alongside the original wording. See [report and feedback](field-study.md#report-and-feedback).
- **Experiment & evidence summaries** separate first attempts, repeats, ungraded observations, reused answers, distinct inputs and comparable pairs. In an exported report, check `evidenceReport.commissioned` for requested work, `items` for individual cases, `pairedCases` for comparisons and `gaps` for unresolved checks. The separate `opinions` list carries the authors' judgments.

The overview separates public trials, independent acceptance and regressions. Expand **Shared evaluation protocol** to inspect the source passages, what the answering harness received and which assumptions the designer inferred. Where available, expand a requirement ID or revision to see its full value. For rules drawn from reference material, check the cited user authorization.

An everyday request fixes the wording. The source of the knowledge needed to answer is recorded separately. `given` means the rules arrive with the task, `retained` means the plugin supplies them, `mixed` divides the responsibility and `unknown` leaves it unresolved. Only an attributable statement about the material agreement supports an explicit source. A longer example remains a separate trial.

When the goal is improvement, the author checks whether the starting version exhibited the target problem and looks for an input that could disprove the proposed improvement. Public outcomes distinguish a fresh measurement from a reused answer and report the adapter's trace coverage. An incomplete trace cannot establish absence of a call. The author may gather more evidence or limit the conclusion to what was tested.

A candidate can pass six cases while only twelve of fourteen requirements have supporting evidence. Check the two outstanding requirements and the scope of each recorded opinion. Preferences stay separate from requirements. A confirmed failure, an unchecked file, an untested case and an exclusion call for different follow-up.

For each error hypothesis, check the actual change, the grader's response and the reviewer's judgment about whether it tests that hypothesis. Deleting a file and leaving a zero-byte file test different errors. A sorting check using `1` and `10` gives the same order for strings and numbers. Reversing that list tests a reversed list. To distinguish the two sorting rules, try `2` and `10` and verify both derivations. Diagnostics after an answer is visible stay separate from checks established before release.

## Trace an experiment

In **Plugins & revisions**, select a reference version and a revision, then inspect a public trial. A missing result means this version has no recorded result for that trial. In **Experiments & results**, use **Compare component changes** on an eligible package to start a separate [component comparison](contrasts.md). Check **Supplementary diagnostics not measured** for additional inputs without a measurement on the locked version.

Open **Answer execution history** to distinguish completed, interrupted, failed and reused attempts. Every case carries a stable `caseId` independent of array order. Expand **Version** to inspect the execution ID and recorded fingerprints for the input, environment, components, scoring and answer. An approved execution reuse records `reusedExecutions` with its source run, execution ID, and verified match conditions without counting a new execution, while reused verdicts carry `reusedFrom` provenance; modifying a candidate never copies another candidate's answers or scores. The service keeps any late replies and unconfirmed files outside the displayed answers.

Follow a [background trial](diagnosis.md#managing-long-public-trials) from its activity to the individual attempts. A public execution can show harness calls, component operations, service responses and a file manifest. A call that returned successfully can still have an unknown or rejected business outcome. When the service only has live observations, use them to diagnose progress or interruption. They do not count as a submitted answer. Operations without a reliable sequence cannot establish the order across components.

For [browser tasks](browser.md), inspect each page observation and button click alongside the corresponding service call, HTTP status and final state. Expand the Chromium version for driver and page digest details. Compare the actual file with the required output separately. A purchase followed by a cancellation can leave both the file and final state correct while violating a process constraint.

Select a case and expand **Scoring methods** for the recorded methods, version and control results. Under **Grades by requirement**, inspect reasons, measurements and any cited lines. Exact comparisons can distinguish the end of text (`EOF`) from a final line feed (`LF`). For files, a visible difference can still satisfy a [comparison rule](file-tasks.md) with numeric tolerance. A requested path without a reference file does not imply an empty expected file.

## Select or install a version

Open **Delivery** for the archive, installation, loading, test and removal records. Check whether a test measured a technical example or a business task, and whether the evidence identifies the installed version. An unsuccessful replay can put related advice in question. It remains in the history after a later success. Use [Retry delivery](recovery.md#retrying-delivery) when available, then check the current permissions and report before downloading.

Ordinary refinements in the editor default to the project's selected delivery when the harness, version, and permissions match (snapshot archives are excluded from automatic default baseline inheritance). You can select another compatible delivery or the starting version without components (`--baseline bare` / `baselineId: null`). Clarifications keep the previous comparison. The run header identifies the measured baseline and warns if the project selection now differs. A switch recommendation applies only to that measured comparison.

**Use this version** selects the delivered package as the project default. **Use baseline** selects the starting package. **Use bare harness** explicitly selects the tested configuration with its components removed. Each choice leaves the installed files unchanged. Review the target, previous selection and [delivery checks](delivery.md) beside the control.

If the package meets the installation, removal and permission requirements, you can confirm a selection with a missing call record or unclear script usage. An optional script failure remains visible. A failed required entry check blocks selection. Confirmation preserves the measured facts and carries known limitations into subsequent comparisons.

Console sends the displayed `selectionReview.fingerprint` as `expectedReview`, alongside `expectedSelection` and the package’s `expectedArchiveSha256` where applicable. A change to the target, prior selection, relevant advice, objections or limitations can require a fresh look. An unrelated note leaves the confirmation intact. Check **Project selection history** for successful choices.

Add a note in your own words, attach evidence or identify the opinion you dispute. Only you can correct your current entries. A private comment is visible in your own report. Choose shared visibility to make it available to development and delivery readers. Your opinion leaves grades, permissions and the project selection unchanged.

To install locally, open **Export package** or **Download ZIP** when offered. Expand **Unavailable formats and reasons** to check why a format is missing. Console verifies the `X-HarnessGrad-SHA256` response header against the downloaded bytes before saving the file (for lightweight, environment, standalone, and report downloads) and displays the verified digest and `X-HarnessGrad-Scope` receipt. Review the package and follow the [project installation and removal guide](delivery.md).

## What Console can show

Open **Process** for the lead's progress and development consultations. An exchange can retain findings and execution links even when its final reply is missing. Read advice in **Overview** alongside the cited evidence and limitations.

For a commissioned review, follow progress in **Acceptance**. Open the released findings to inspect individual answers, repeated attempts and disagreements. Empty or unavailable records supply no judgment. See [acceptance evidence](evidence.md).

## Timing, storage and reconnection

**Time and usage** merges overlapping intervals within each category. Categories may overlap. The header shows active customization time. [Customization usage](planner.md#reading-usage) includes planning, peer review, independent acceptance and grading. The answering harness has its own request and token totals, including failed calls with reported usage. Reused answers add no new answering request. Check how many requests supplied counts before comparing totals. A received byte indicates transport progress only. A dash marks an unavailable measurement.

Read the original and candidate counts separately. If eight of ten requested inputs have a grade and all eight passed, two remain unresolved. A running task, an invalid criterion and an unavailable candidate each need a different follow-up. Inspect the affected execution before deciding whether to wait, submit a [revised request](recovery.md#messages-and-revisions) with different criteria or repair the candidate. Retries and clean-install checks do not enlarge the planned set.

For Pi planning and independent acceptance, the activity log records the outcome and duration of `tool_search` and `codemode`. A search lists the registered tools it loaded in `trace.loadedTools`. Each subsequent action has its own receipt. Session history, paged result reads and experiment lookups also record their own status. A completed script confirms that Pi finished running it. Only a saved calculation linked to the answers can document a reproducible independent calculation.

For requests rejected before dispatch, Pi activity has `trace.toolFailure` set to `unknown_tool`, `inactive_tool`, `invalid_arguments`, `truncated` or `blocked`. A tool that ran and returned a Pi error instead records `execution` and a failed state. These receipts omit unregistered names, raw call IDs, search arguments, scripts, tool outputs and model reasoning.

When a model submits invalid tool arguments, the activity identifies the tool and the affected schema fields when available. The tool has not run. The agent receives a correction prompt. The service stops repeated identical invalid requests to avoid a loop. These messages omit the rejected argument values.

The service persists activity in the SQLite `run_activities` table with monotonic transactional `seq` assigned inside the same SQLite transaction as the run state, and uses `execution_epoch` generation fencing on `pause`, `cancel`, and workers so stale workers cannot overwrite newer states. Critical write/storage failures abort affected work immediately and return HTTP 503 (`storage_unavailable`) without pretending failure was persisted. The [offline backup](backup.md) includes this table.

Console opens `GET /api/customization/runs/:id/events?delta=1&keepAlive=1`. Each server-sent event emits `id: <viewSeq>` (supporting `Last-Event-ID` reconnects starting from a fresh authoritative snapshot). The first frame contains the visible snapshot with `viewMeta` (`source`, `sequence`, `authGeneration`). Later events append activity from the specified `seq` offset and replace or remove changed top-level fields. Console tracks a monotonic per-source `(authGeneration, sequence)` floor, discards delayed frames below that floor, and never compares sequences across different sources. Receiving an `auth_changed` event, a `viewMeta.source` discontinuity, or a delta gap triggers a full snapshot refresh from `GET /api/customization/runs/:id`. Keeping the stream alive across terminal stages ensures post-completion controls (revocation and publication blocks) refresh live. Console also polls active runs to recover from a stalled stream.
