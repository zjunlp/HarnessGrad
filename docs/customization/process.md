# Following a customization run

Open **Customize Harness** and choose a run from **Run history**. Inside a run, **Project history** lists versions of that project. Select **All projects** to widen the list. A live run opens **Process**. A completed run or a request for clarification opens **Overview**. New events leave your selected tab in place.

| Tab | What to look for |
| --- | --- |
| Overview | Original request, the agent’s stated understanding when available, recommendation, coverage gaps and selected revision |
| Process | Current work, elapsed time, tool results, agent decisions, research, issues and model usage |
| Plugins & revisions | Public trial results by revision, changes to components, references and observed use |
| Experiments & results | Case inputs, answers, expected output, file differences, grades and controlled comparisons |
| Acceptance | Requirements, review progress, prior rounds, unresolved issues and supporting evidence |
| Delivery | Packaged components, installation and removal checks, replay results and earlier attempts |

## Everyday requests and evidence

Enter a short, fixed request when the deployed harness will receive one. A longer public example may name the files to deliver or describe the workflow. The service keeps that example intact. The main agent can also identify one or more everyday requests from the goal and describe what the operator supplies, which tools are available and what the installed components should provide. These descriptions stay outside the answering prompt. Clarifications and additional context stay in this run. A change to the formal comparison or user-defined criteria opens a separate revision.

For example, a public trial might ask for a named reconciliation file while the daily instruction only says “Reconcile today’s invoices”. Both runs can establish that their results match the records. Only an execution with the short instruction and the daily inputs demonstrates what happens under that instruction. File collection paths and grading conditions stay with the runner in this mode. Text the user puts in an attachment or the prompt remains visible.

In delivery-version independent review (`deliveryReview: true`), when an **Everyday request** (`dailyRequest`) was supplied and lacks a test under that exact wording, the reviewer records the missing coverage honestly in `limitations` so you can see the exact scope of the advice. Agent-suggested scenarios alone do not create this requirement.

A reviewer sees whether the case tests the exact everyday request. A more detailed prompt can still test other requirements. The reviewer checks whether extra hints gave away a result or supplied a judgment the harness was supposed to make.

After release, inspect **Everyday requests tested** and follow a case number to its prompt, file checks and actual result. A measured case can fail. The independent count excludes public trials, reused feedback and cases that lack independent support. A verification of the reinstalled package repeats earlier work and adds no new independent input.

Use **Paired checks** for changes between versions. A single version can pass on a new input without providing a comparison. Check the individual file or service operation before attributing a change to that part of the answer. A control that supports several conditions together need not distinguish each one separately. Unmeasured and inconclusive observations remain visible. The [acceptance evidence guide](evidence.md) explains how the service validates each claim.

## Read the case plans

Case plans are optional—both the main agent and acceptance agent can run direct trials without registering a plan or quota upfront. Optional trial plans and agent self-authored conditions report progress without expanding user hard constraints. When a plan is registered for committed sample counts or groups, look for **Case plans** near the run status (`trialPlan` for public trials and `acceptance.casePlan` for delivery-version independent review). Expand a visible row to see the capabilities, reasons for the input mix, planned observations, [test methods](diagnosis.md#planning-public-trials) and links to available cases. Check **Why added** for work prompted by new evidence and **Why testing stopped** for open gaps.

| Field | How to read it |
| --- | --- |
| **Distinct inputs answered** | Inputs actually answered by the selected version. Replacements stay visible. Same-input repeats and historical replays are excluded. |
| **Plan slots filled** | Positions with the required independent observations. A measured failure can complete a position. Several inputs may contribute when the plan allows separate checks. |
| **Same-input repeats** | Extra executions across all inputs. Once review finishes, inspect outcomes separately, including failed, disputed and withdrawn checks. |
| **Pending verification** | Planned inputs that still lack a usable measurement, including inconclusive grades. Also check outstanding repeats and unresolved requirements. |
| **Repeats counted** | Extra answers credited toward planned stability checks. Additional attempts remain visible in the observed count. |
| **Est. answer calls** | With a candidate selected, a paired input needs two answers and a selected-only input needs one. With just the starting version, each input needs one answer. Each extra repeat adds one. Design, grading and retries can incur additional calls. |

Two answers can arrive for a paired task while the input still needs verification. For instance, a task intended to check two output files might only distinguish mistakes in one. The execution records retain both answers. A new input can cover the missing check. When the plan requires a joint observation, one input must exercise both checks together.

Read the plan revision history to see which work changed, why and what the adjustment leaves unchecked. Check the user’s original test requirements and the evidence each conclusion needs separately. For example, the evaluator might plan to check two requirements in one run and then verify them on separate inputs. That can establish both requirements unless the user required them to hold on a shared input. An optional experiment can remain unfinished while existing evidence still establishes a requirement.

Open **Acceptance** after the report is released to see first answers and repeats for each requirement. Check **Additional observation** for results observed alongside a planned test. An extra observation creates no obligation to repeat the case. A missed check leaves other verified results in place. An implementation requirement explicitly limited to added or changed components can be **Not applicable** if the locked version has no such changes. This counts neither as a pass nor as a gap.

For example, comparing two versions on two inputs with one extra repeat each means two distinct inputs and six planned answers. This estimate sets no spending limit. The observed results cannot predict a success rate for future work. Check the [results and independent evidence](evidence.md#coverage-independence-and-new-scenarios) before deciding whether to use a version.

## Ask a question or change the requirements

Before starting a run, the composer provides a one-step checkbox (**Allow using this goal for web research & plugin discovery**, `goalAllowOutboundSearch`) that discloses the exact permitted content (only the goal text, not chat history, attachments, or `user_only` verification checks) and recipients before submission.

During a run, use the message box below the run status while work is queued, running, paused, or waiting for clarification. **Append text file** adds the contents of a UTF-8 TXT, Markdown or CSV file to the draft. Review the text before choosing **Send**. The main customization agent receives ordinary messages verbatim (`steer`) directly in its active Pi session—with no separate classification session. Each recipient's active context keeps one copy of each message body, delivery (`delivery`, `deliveredAt`), reply (`reply`, `repliedAt`), and closing cutoff are tracked separately, and history compaction dynamically rebuilds pending state from committed live messages. Put `user_only` verification checks and their answers in the case editor.

Two optional checkboxes appear below the message box:
- **Allow using this message as an outbound research clue** (`allowOutboundSearch: true`): explicitly permits this individual message to be used by clean outbound research (`run_public_research`), while keeping other messages and attachments internal.
- **Background note only (keep waiting for clarification)** (`resolvesClarification: false`, shown when `stage === 'waiting'`): records background context or a progress question without unlocking the pending clarification. Only an ordinary reply unlocks waiting.

**Adjust tests in chat** focuses the same message box. During development, the main agent responds directly with `reply_to_user` for background notes, progress questions, clarifications, and exploration adjustments, keeping the current run alive. Only when you formally change the answering harness, official baseline, comparison task, or user-pinned criteria does the main agent call `request_revision` to open a linked revision (preserving direct material provenance across continuations without rebuilding synthetic groups). Right before the main agent locks the target for evaluation, independent review, or packaging (and at submit time for fixed replay/contrast runs), the service freezes the closing message cutoff sequence (`conversation.closingCutoffSequence`); messages admitted up to that sequence are handled before locking, and ordinary messages arriving afterward are stored with `afterClosingCutoff: true` as follow-up requests clearly marked as excluded from the current revision without shifting the cutoff on retry or resume (`reply_to_user` rejects replies to post-cutoff messages). Direct controls (pause, outbound tightening, material revocation, publication blocking) and verified counterevidence remain effective regardless of the cutoff.

Before applying a formal change, the main agent addresses other pending messages. The linked revision keeps the original questions with their answers and carries acknowledged context forward. Follow **Continue in new run** to inspect the revised run. Earlier observations stay with their original run.

| Message status | What happens next |
| --- | --- |
| **Delivered** | The service saved your message and queued it for direct delivery to the active main agent session. |
| **Processing** | The main agent session has received the message. |
| **Answered** | Read the main agent's direct reply in the same run. |
| **Applied** | Check the requirements version on the message. Follow **Continue in new run** to see the revised work. |

Use **Previous requirements** and **Earlier messages** to trace a change. The requirements version follows the project's history. The candidate revisions under **Plugins & revisions** are component changes tried within one run.

Use **Reply and continue** to resume the same run after the main agent asks a question. Earlier background notes and the reply reach the agent in order. **Edit requirements and cases** opens a separate revision when you want to change the task or its criteria. On a completed run, use **Refine requirements**.

If you see **Review requirements and cases**, open the editor and correct outdated answers, file references or scoring rules. Confirm the retained expectations that still apply. Editing the draft clears that confirmation. Changing the trial prompt clears inherited answer text or a saved scoring plan. **Restore previous case** restores the original trial.

## Pause and resume

Choose **Pause** and wait for **Paused**. A message sent while paused waits until you resume. **Resume from checkpoint** continues the same run when a pause or failure is recoverable. It returns to the queue and can reuse confirmed answers and grades. An interrupted external request may run again and incur another charge. If the environment changed, check the [resume requirements](recovery.md) before retrying. **Cancel run** ends the run. Closing the page leaves work running.

## Inspect an operation

Select a current activity or a timeline row. The detail view shows the actor, time, purpose, result and any next step the agent reported. Use related operations to move from a main-agent action to the answers or grading work it started. Parallel requests retain separate timers. A completed tool submission may still have a running background job.

For a public file trial, the grading activity shows how many requested files have their own content criteria. A manifest check can detect missing or extra files while leaving content quality uncertain. Reading another file as context does not give that file a separate criterion. The activity also distinguishes reply requirements from checks on the reply text, and a service supplied for the task from one with explicit operation checks. Check the verdict for the outcome. `user_only` verification cases stay isolated from development and delivery.

Search by tool name, query, result text, item or URL. Filter by actor, tool or revision. **Issues only** includes interrupted work and requests for clarification. **Model requests** includes completed low-level requests that the default timeline collapses. Scroll up or select a row to pause automatic scrolling. Select **Follow latest** to return to the newest matching operation. The full activity list remains available under **Activity log**.

A search result establishes that the agent saw a listing. Look for subsequent reads, imports, citations or observed executions to determine how the agent used it. Tool details contain selected display fields. The timeline does not expose raw model conversations, private reasoning or unrestricted tool payloads.

## Autonomous collaboration and delivery-version independent review

During development, the main agent and acceptance agent collaborate directly on demand via `request_review` (including optional `focus`, `files`, and `examples` for targeted implementation or trial review) with no fixed round limits or stage approval gates. Multi-question acceptance review sessions process queued questions one at a time (`followUpMode: 'one-at-a-time'`), bind peer tools strictly to the active submission's `requestId` (never guessing the queue tail and pausing affected operations on ambiguity), inject a live permission/summary refresh before model requests, enforce `digest`-checked pagination on `read_review_material`, and meter consultation usage under `usageByWork.review`. The acceptance agent can inspect shared development materials (`read_review_material`), record locatable file/trial findings (`record_review_finding`), recompute records offline (`recompute_records`), construct counterexamples and run real trials/comparisons (`run_review_trial`), run authorized web research/discovery (or `run_public_research` in mixed-permission runs), question claims, and retain disagreements directly. Use `read_review` for authorized collaboration history when collaboration is active, and `read_session_history` / `read_tool_result` for retained session results.

For ordinary commissions, the run delivers directly after development and clean-install checks, presenting the verified delivery records and reports directly. When delivery-version independent advice is explicitly requested (`deliveryReview: true` or `--delivery-review`, including on fixed reused bundles), the acceptance agent runs once in a fresh independent context bound to the locked target—initialized with known counterexamples, unresolved disputes, and lazy on-demand access to authorized development dialogues (`read_development_dialogue`) rather than pre-stuffed prose—and submits its independent findings, limitations, and grade disputes directly to the user. When a continuation builds on a previously reviewed run without requesting a new delivery-version review, the run records `priorDeliveryReview` so the reviewed older version and unreviewed new version remain clearly distinguished.

The service keeps `user_only` cases and results outside development and ordinary acceptance. The user can share selected cases through `share-verification` or `share_user_cases`. The user chooses which `caseIds` to include and whether to include results. Sharing cases after packaging (`sharedAfterPackaging: true`) provides input for subsequent runs without retroactively restricting re-downloading the already-packaged original ZIP.

Unified `operationPermissions` governs both display and execution across Console, CLI, HTTP, reports, tryout, and workbench: `block_publication` blocks ZIP downloads (`selfDownload`) and project or public release (`shareProject`, `releasePublic`), while allowing isolated tryout/workbench (`isolatedUse`), authorized internal regrades (`regrade`), local project selection (`selectForProject`), and read-only JSON reports (`reportDownload` via `?format=report`, available for all completed `ready` and `unchanged` runs including bare, no-package, archived, and `publicationBlocked` runs, strictly excluding `user_only` outcomes). The service checks package identity, installation, safety, removal and registered entry checks before permitting personal use. Wider distribution requires separate authorization.

## Interpret the result

Check **Next step** near the run status to see who needs to act. For example, the acceptance agent can gather missing evidence, the customization agent can revise a candidate, or the service can retry delivery. The run can finish with open questions about performance. A request for clarification about your requirements appears separately.

In **Overview**, read the [recommendation](evidence.md#reading-a-decision) alongside the evidence.

- **Requirements** reports the result for the tested version and, when available, the starting version. **Evidence gaps** identifies missing checks or obstacles to a decision.
- **Comparison** and **Changes by requirement** show improvements and regressions. One task can show both. Independent gains are a subset of all gains.
- **Component use** describes observed access to changed components. Access alone cannot establish which change caused an improvement.
- **Recommendation & opinions** combines the lead agent's selection rationale, acceptance findings, and post-completion signed revisions (`opinions`) alongside multi-conditional `choices.reuse[]` and `choices.replacement[]` (each with optional natural-language `condition`; factual notes and doubts need not force a direction). Same-author `supersedes` updates a currently valid opinion without altering other opinions, while other roles use `rebuts` without rewriting the original record. New facts (failed required install/entry checks, formal regrades overturning cited results including repeats, identical deployments on both sides, direct material revocation, or incomplete/failed mandatory `user_only` checks in the user view) selectively mark dependent opinions `invalidated` or `pending_review` without blanking clean text or unrelated opinions.
- **Experiment & evidence summaries** (`experimentSummary`, `verifiedCoverage`, `evidenceReport`) are computed directly from actual sealed execution and verdict records with explicit denominators and breakdowns: first attempts vs repeats, `observeOnly` separated, `reused` separated, distinct inputs, comparable pairs, criterion deltas, and `executionFacts` (command exit vs recovered files vs business verdict). `requirementEvidence` strictly records requirement↔evidence links and never erases measured facts when omitted.

The overview separates public trials, independent acceptance and regressions. Expand **Shared evaluation protocol** to inspect the source passages, what the answering harness received and which assumptions the designer inferred. Where available, expand a requirement ID or revision to see its full value. For rules drawn from reference material, check the cited user authorization.

An everyday request fixes the wording. The source of the knowledge needed to answer is recorded separately. `given` means the rules arrive with the task, `retained` means the plugin supplies them, `mixed` divides the responsibility and `unknown` leaves it unresolved. Only an attributable statement about the material agreement supports an explicit source. A longer example remains a separate trial.

When the goal is improvement, the author checks whether the starting version exhibited the target problem and looks for an input that could disprove the proposed improvement. Public outcomes distinguish a fresh measurement from a reused answer and report the adapter's trace coverage. An incomplete trace cannot establish absence of a call. The author may gather more evidence or limit the conclusion to what was tested.

A candidate can pass all six cases and still have evidence for only twelve of fourteen requirements. Open **Acceptance** to investigate the two outstanding requirements. Follow a linked case to see the answers in the relevant round. Open **Preferences (optional)** to see which stated preferences were kept separate from requirements. The independent report links each finding to its supporting answers. Check the final recommendation too. A failed task after reinstall can affect the choice. The overview distinguishes confirmed failures, unverified results, untested cases and exclusions.

For each error hypothesis, check the actual change, the grader's response and the reviewer's judgment about whether it tests that hypothesis. Deleting a file and leaving a zero-byte file test different errors. A sorting check using `1` and `10` gives the same order for strings and numbers. Reversing that list tests a reversed list. To distinguish the two sorting rules, try `2` and `10` and verify both derivations. Diagnostics after an answer is visible stay separate from checks established before release.

## Trace an experiment

In **Plugins & revisions**, select a reference version and a revision, then inspect a public trial. A missing result means that this version has no recorded result for the trial. In **Experiments & results**, use **Compare component changes** on an eligible package to start a separate [component comparison](contrasts.md). Repeated observations describe the runs actually measured. **Supplementary diagnostics not measured** lists public probes excluded from result totals and the recommendation.

Open **Answer execution history** to distinguish completed, interrupted, failed and reused attempts. Every case carries a stable `caseId` independent of array order. Expand **Version** to inspect the execution ID and recorded fingerprints for the input, environment, components, scoring and answer. An approved execution reuse records `reusedExecutions` with its source run, execution ID, and verified match conditions without counting a new execution, while reused verdicts carry `reusedFrom` provenance; modifying a candidate never copies another candidate's answers or scores. The service keeps any late replies and unconfirmed files outside the displayed answers.

Follow a [background trial](diagnosis.md#managing-long-public-trials) from its activity to the individual attempts. A public execution can show harness calls, component operations, service responses and a file manifest. A call that returned successfully can still have an unknown or rejected business outcome. When the service only has live observations, use them to diagnose progress or interruption. They do not count as a submitted answer. Operations without a reliable sequence cannot establish the order across components.

For [browser tasks](browser.md), inspect each page observation and button click alongside the corresponding service call, HTTP status and final state. Expand the Chromium version for driver and page digest details. Compare the actual file with the required output separately. A purchase followed by a cancellation can leave both the file and final state correct while violating a process constraint.

Select a case and expand **Scoring methods** for the recorded methods, version and control results. Under **Grades by requirement**, inspect reasons, measurements and any cited lines. Exact comparisons can distinguish the end of text (`EOF`) from a final line feed (`LF`). For files, a visible difference can still satisfy a [comparison rule](file-tasks.md) with numeric tolerance. A requested path without a reference file does not imply an empty expected file. For a reassessed case, **View original grades** preserves the earlier judgment alongside the effective result. A withdrawn criterion contributes no score.

## Regrade saved answers

In **Experiments & results**, select a completed public trial with saved answers and confirmed criteria. Choose **Regrade saved answers**, give a reason and paste or import a [scoring plan](scoring.md). Choose **Run regrade** to evaluate the stored answers (both top-level answers and `repetitions` are regraded and saved). Model review can incur charges; scoped batch regrades (`POST /api/customization/runs/:id/regrade-scoped`) support durable `operationId` queries, preserve completed row results on partial failure, suspend only affected comparisons (`regradeSuspension`), check both top-level and repeat flips, and meter grading calls under `usageByWork.grading`. Each **Manual regrade** report is separate from the original decision, project selection and ZIP. Keep your plan file. Console shows the report without the program source or control answers.

Client disconnect does not cancel an in-flight `regrade`, `regrade-scoped`, `delivery-checks`, or `user-verification` operation; active operations are listed under `GET /api/customization/operations` and cancelled explicitly via `POST /api/customization/operations/:operationId/cancel`. If the connection drops, reopen the case in the same browser tab and choose **Check original request**. This checks the saved request ID without starting another evaluation. A pending or unknown result may already have incurred charges. To repeat deliberately, confirm the new request and select **Run another regrade**. The browser receipt stores an ID and input fingerprint, so after a reload you may need to reenter the reason and plan for a new evaluation.

## Select or install a version

Open **Delivery** for installation, replays and removal checks. `delivery.trialLinks` links each reinstall execution to the development execution. A failed replay limits the recommendation and remains visible in `delivery.counterevidence`. You may download an authorized, technically verified package for repair. Use [Retry delivery](recovery.md#retrying-delivery) when offered or start a continuation run. The JSON report contains the current limitations, including any omitted from the download header.

Ordinary refinements in the editor default to the project's selected delivery when the harness, version, and permissions match (snapshot archives are excluded from automatic default baseline inheritance). You can select another compatible delivery or the starting version without components (`--baseline bare` / `baselineId: null`). Clarifications keep the previous comparison. The run header identifies the measured baseline and warns if the project selection now differs. A switch recommendation applies only to that measured comparison.

**Adopt version** selects the candidate package for the project (using optimistic concurrency check `expectedSelection` / `expectedArchiveSha256`), even if the recommendation favors the starting version. When only the starting version was assessed, choose **Use original** or **Use baseline** when offered. That run produces no new ZIP. Use **Project history** to switch back. These controls leave your local installation unchanged.

To install locally, open **Export package** or **Download ZIP** when offered. Console verifies the `X-HarnessGrad-SHA256` response header against the downloaded bytes before saving the file (for lightweight, environment, standalone, and report downloads) and displays the verified digest and `X-HarnessGrad-Scope` receipt. Review the package and follow the [project installation and removal guide](delivery.md).

## What Console can show

Open **Process** to see development peer review exchanges (`request_review`, locatable `findings`, and `trialExecutions`) and the main agent's progress. Ending a run leaves unresolved limits in place. Check the separate version recommendation in **Overview**.

The main agent can request peer feedback on any version and use the response as it sees fit. A separately commissioned delivery-version review (`deliveryReview: true`) starts after the main agent locks a version; the reviewer inspects records, runs probes or recomputations, and reports findings and disagreements directly without reopening development.

While delivery-version independent review is running, Console shows progress counts for evaluated conditions, cases, answers, and grades. When the run reaches `ready` or `unchanged`, completed reports include links to released evidence. Isolated `user_only` verification cases and results appear strictly in the user-only verification section and never enter development, ordinary acceptance, or exported delivery reports. See [acceptance evidence](evidence.md).

## Timing, storage and reconnection

**Time and usage** merges overlapping intervals within each work category (`usageByWork`, including `planner`, `review` for peer consultation, `acceptance`, and `grading` for grading and scoped regrades). Categories can overlap with one another, for example when a tool waits for an answer. Use the header for total run time. Pi calls and reported input and output tokens exclude the answering harness. The [planner details](planner.md#reading-usage) count upstream attempts, retries, request bytes, failures, cache tokens, missing reports, corrected tool parameters and history compactions. The answering harness has separate request and token totals for finished attempts, including failed calls with reported usage. Reused answers do not add a second charge. Check how many requests reported usage before comparing totals. A received byte indicates transport progress only. A dash means no measurement is available.

Read the original and candidate counts separately. If eight of ten planned inputs have a grade and all eight passed, two remain unresolved. A running task, an invalid criterion and an unavailable candidate each need a different follow-up. Inspect the affected execution before deciding whether to wait, revise the scoring rule or repair the candidate. Retries, regrades and clean-install checks do not enlarge the planned set.

For Pi planning and independent acceptance, the activity log records the outcome and duration of `tool_search` and `codemode`. A search lists the registered tools it loaded in `trace.loadedTools`. Each subsequent action has its own receipt. Session history, paged result reads and experiment lookups also record their own status. A completed script confirms that Pi finished running it. Only a saved calculation linked to the answers can document a reproducible independent calculation.

For requests rejected before dispatch, Pi activity has `trace.toolFailure` set to `unknown_tool`, `inactive_tool`, `invalid_arguments`, `truncated` or `blocked`. A tool that ran and returned a Pi error instead records `execution` and a failed state. These receipts omit unregistered names, raw call IDs, search arguments, scripts, tool outputs and model reasoning.

When a model submits invalid tool arguments, the activity identifies the tool and the affected schema fields when available. The tool has not run. The agent receives a correction prompt. The service stops repeated identical invalid requests to avoid a loop. These messages omit the rejected argument values.

The service persists activity in the SQLite `run_activities` table with monotonic transactional `seq` assigned inside the same SQLite transaction as the run state, and uses `execution_epoch` generation fencing on `pause`, `cancel`, and workers so stale workers cannot overwrite newer states. Critical write/storage failures abort affected work immediately and return HTTP 503 (`storage_unavailable`) without pretending failure was persisted. The [offline backup](backup.md) includes this table.

Console opens `GET /api/customization/runs/:id/events?delta=1&keepAlive=1`. Each server-sent event emits `id: <viewSeq>` (supporting `Last-Event-ID` reconnects starting from a fresh authoritative snapshot). The first frame contains the visible snapshot with `viewMeta` (`source`, `sequence`, `authGeneration`). Later events append activity from the specified `seq` offset and replace or remove changed top-level fields. Console tracks a monotonic per-source `(authGeneration, sequence)` floor, discards delayed frames below that floor, and never compares sequences across different sources. Receiving an `auth_changed` event, a `viewMeta.source` discontinuity, or a delta gap triggers a full snapshot refresh from `GET /api/customization/runs/:id`. Keeping the stream alive across terminal stages ensures post-completion direct controls (revocation, publication blocks, sharing, regrades) refresh live. Console also polls active runs to recover from a stalled stream.
