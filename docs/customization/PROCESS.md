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

## Read the case plans

When a plan is available, look for **Evaluation plan** near the run status. **Public trials** are visible to the component author. **Independent validation** checks the selected version against requirements separately. While the private scope is withheld, Console shows only the totals for that plan. Expand a visible row to see the capabilities, reasons for the input mix, planned observations, [test methods](DIAGNOSIS.md#planning-public-trials) and links to available cases. Check **Why added** for work prompted by new evidence and **Why testing stopped** for open gaps.

| Field | How to read it |
| --- | --- |
| **Distinct inputs answered** | Inputs actually answered by the selected version. Replacements stay visible. Same-input repeats and historical replays are excluded. |
| **Plan slots filled** | Positions with the required independent observations. A measured failure can complete a position. Several inputs may contribute when the plan allows separate checks. |
| **Same-input repeats** | Extra executions across all inputs. Once review finishes, inspect outcomes separately, including failed, disputed and withdrawn checks. |
| **Pending verification** | Planned inputs that still lack a usable measurement, including inconclusive grades. Also check outstanding repeats and unresolved requirements. |
| **Repeats counted** | Extra answers credited toward planned stability checks. Additional attempts remain visible in the observed count. |
| **Est. answer calls** | With a candidate selected, a paired input needs two answers and a selected-only input needs one. With just the starting version, each input needs one answer. Each extra repeat adds one. Design, grading and retries can incur additional calls. |

Two answers can arrive for a paired task while the input still needs verification. For instance, a task intended to check two output files might only distinguish mistakes in one. The execution records retain both answers. A new input can cover the missing check. When the plan requires a joint observation, one input must exercise both checks together.

Open **Acceptance** after the report is released to see first answers and repeats for each requirement. Check **Additional observation** for results observed alongside a planned test. An extra observation creates no obligation to repeat the case. A missed check leaves other verified results in place. An implementation requirement explicitly limited to added or changed components can be **Not applicable** if the locked version has no such changes. This counts neither as a pass nor as a gap.

For example, comparing two versions on two inputs with one extra repeat each means two distinct inputs and six planned answers. This estimate sets no spending limit. The observed results cannot predict a success rate for future work. Check the [results and independent evidence](EVIDENCE.md#coverage-independence-and-new-scenarios) before deciding whether to use a version.

## Ask a question or change the requirements

Use the message box below the run status while work is queued or running. **Append text file** adds the contents of a UTF-8 TXT, Markdown or CSV file to the draft. Review the text before choosing **Send**. The customization agent can read it. Put private checks and their answers in the case editor.

**Adjust tests in chat** focuses the same message box. Asking “Which routing rules still need checks?” keeps the current requirements. A change such as “Also check mixed requests with the flags in both orders” creates a linked requirements revision when applied. Follow **Continue in new run** to inspect the revised plan. Earlier observations stay with their original run.

| Message status | What happens next |
| --- | --- |
| **Delivered** | The service saved your message. The agent can pick it up at a checkpoint. |
| **Processing** | The agent is handling the message. |
| **Answered** | Read the reply in the same run. |
| **Applied** | Check the requirements version on the message. Follow **Continue in new run** to see the revised work. |

Use **Previous requirements** and **Earlier messages** to trace a change. The requirements version follows the project’s history. The candidate revisions under **Plugins & revisions** are component changes tried within one run.

When the agent asks a question, **Reply and continue** starts a follow-up run in the same project. Choose **Edit requirements and cases** to adjust the task or expected results too. On a completed run, use **Refine requirements**.

If you see **Review requirements and cases**, open the editor and correct outdated answers, file references or scoring rules. Confirm the retained expectations that still apply. Editing the draft clears that confirmation. Changing the trial prompt clears inherited answer text or a saved scoring plan. **Restore previous case** restores the original trial.

## Pause and resume

Choose **Pause** and wait for **Paused**. A message sent while paused waits until you resume. **Resume from checkpoint** continues the same run when a pause or failure is recoverable. It returns to the queue and can reuse confirmed answers and grades. An interrupted external request may run again and incur another charge. If the environment changed, check the [resume requirements](RECOVERY.md) before retrying. **Cancel run** ends the run. Closing the page leaves work running.

## Inspect an operation

Select a current activity or a timeline row. The detail view shows the actor, time, purpose, result and any next step the agent reported. Use related operations to move from a main-agent action to the answers or grading work it started. Parallel requests retain separate timers. A completed tool submission may still have a running background job.

Search by tool name, query, result text, item or URL. Filter by actor, tool or revision. **Issues only** includes interrupted work and requests for clarification. **Model requests** includes completed low-level requests that the default timeline collapses. Scroll up or select a row to pause automatic scrolling. Select **Follow latest** to return to the newest matching operation. The full activity list remains available under **Activity log**.

A search result establishes that the agent saw a listing. Look for subsequent reads, imports, citations or observed executions to determine how the agent used it. Tool details contain selected display fields. The timeline does not expose raw model conversations, private reasoning or unrestricted tool payloads. Historical records without operation links retain their original messages and timestamps.

## Interpret the result

Check **Next step** near the run status to see who needs to act. For example, the acceptance agent can gather missing evidence, the customization agent can revise a candidate, or the service can retry delivery. The run can finish with open questions about performance. A request for clarification about your requirements appears separately.

In **Overview**, read the [recommendation](EVIDENCE.md#reading-a-decision) alongside the evidence.

- **Requirements** reports the result for the tested version and, when available, the starting version. **Evidence gaps** identifies missing checks or obstacles to a decision.
- **Comparison** and **Changes by requirement** show improvements and regressions. One task can show both. Independent gains are a subset of all gains.
- **Component use** describes observed access to changed components. Access alone cannot establish which change caused an improvement.
- **Recommendation** can support the candidate, the starting version or a choice between both. **No version recommended** can mean that there is too little evidence to justify a change. Inspect the results for each version before drawing a conclusion.

The overview separates public trials, independent acceptance and regressions. Expand **Shared evaluation protocol** to inspect the source passages, what the answering harness received and which assumptions the designer inferred. Where available, expand a requirement ID or revision to see its full value. For rules drawn from reference material, check the cited user authorization.

A candidate can pass all six cases and still have evidence for only twelve of fourteen requirements. Open **Acceptance** to investigate the two outstanding requirements. Follow a linked case to see the answers in the relevant round. Open **Preferences (optional)** to see which stated preferences were kept separate from requirements. **Acceptance agent proposal**, when present, links the reviewer's reasoning to the evidence used for that proposal. Check the final recommendation too. A failed task after reinstall can affect the choice. The overview distinguishes confirmed failures, unverified results, untested cases and exclusions.

For each error hypothesis, the control status describes the checker's response to the supplied examples. A reviewer can still miscalculate what a faulty implementation would produce. For example, sorting the two values `1` and `10` as strings gives the same order as sorting them as numbers. A checker rejecting the reversed list shows that it detects a reversed list. To test the sorting rule, choose values such as `2` and `10` and verify both derivations on that input.

## Trace an experiment

In **Plugins & revisions**, select a reference version and a revision, then inspect a public trial. A missing result means that this version has no recorded result for the trial. In **Experiments & results**, use **Compare component changes** on an eligible package to start a separate [component comparison](CONTRASTS.md). Repeated observations describe the runs actually measured. **Supplementary diagnostics not measured** lists public probes excluded from result totals and the recommendation.

Open **Answer execution history** to distinguish completed, interrupted, failed and reused attempts. Expand **Version** to inspect the execution ID and recorded fingerprints for the input, environment, components, scoring and answer. A reused answer links to its source run and identifies the source execution. The service keeps any late replies and unconfirmed files outside the displayed answers.

Follow a [background trial](DIAGNOSIS.md#managing-long-public-trials) from its activity to the individual attempts. A public execution can show harness calls, component operations, service responses and a file manifest. A call that returned successfully can still have an unknown or rejected business outcome. When the service only has live observations, use them to diagnose progress or interruption. They do not count as a submitted answer. Operations without a reliable sequence cannot establish the order across components.

For [browser tasks](BROWSER.md), inspect each page observation and button click alongside the corresponding service call, HTTP status and final state. Expand the Chromium version for driver and page digest details. Compare the actual file with the required output separately. A purchase followed by a cancellation can leave both the file and final state correct while violating a process constraint.

Select a case and expand **Scoring methods** for the recorded methods, version and control results. Under **Grades by requirement**, inspect reasons, measurements and any cited lines. Exact comparisons can distinguish the end of text (`EOF`) from a final line feed (`LF`). For files, a visible difference can still satisfy a [comparison rule](FILE-TASKS.md) with numeric tolerance. A requested path without a reference file does not imply an empty expected file. For a reassessed case, **View original grades** preserves the earlier judgment alongside the effective result. A withdrawn criterion contributes no score.

## Regrade saved answers

In **Experiments & results**, select a completed public trial with saved answers and confirmed criteria. Choose **Regrade saved answers**, give a reason and paste or import a [scoring plan](SCORING.md). Choose **Run regrade** to evaluate the stored answers. Model review can incur charges. Each **Manual regrade** report is separate from the original decision, project selection and ZIP. Keep your plan file. Console shows the report without the program source or control answers.

If the connection drops, reopen the case in the same browser tab and choose **Check original request**. This checks the saved request ID without starting another evaluation. A pending or unknown result may already have incurred charges. To repeat deliberately, confirm the new request and select **Run another regrade**. The browser receipt stores an ID and input fingerprint, so after a reload you may need to reenter the reason and plan for a new evaluation.

## Select or install a version

Open **Delivery** for installation, replays and removal checks. Inspect earlier attempts for failures and look for samples reused from a previous attempt. A successful replay checks the package and adds no independent acceptance cases. If delivery fails, review the failed step and use [Retry delivery](RECOVERY.md#retrying-delivery) when offered. The assessment can remain visible while download is unavailable.

**Adopt version** selects the candidate package for the project, even if the recommendation favors the starting version. When only the starting version was assessed, choose **Use original** or **Use baseline** when offered. That run produces no new ZIP. Use **Project history** to switch back. These controls leave your local installation unchanged.

To install locally, open **Export package** or **Download ZIP** when offered, review the package and follow the [project installation and removal guide](DELIVERY.md).

## What Console can show

The independent reviewer can prepare inputs and check reference calculations while the main agent is working. The main agent selects a version after the public trials. The service then checks whether the prepared cases are still independent and apply to that version. A correction to a private case stays in the review session. The main agent does not need to submit the same selection again.

During a run, Console shows counts for submitted opinions, draft returns, accepted tasks, answers and grades. A submitted opinion can be negative or unresolved. Two counters explain why results may still be outstanding.

| Counter | What happens next |
| --- | --- |
| **Reserved cases awaiting review** | An individual case supplied for private validation still needs review. Other cases can proceed. |
| **Answers sealed pending grading** | The input and scoring method passed their core checks. The harness has answered, but the reviewer must complete the outstanding checks on the method without seeing that answer. The service verifies the saved answer and its execution conditions before grading it. |

The service withholds independent cases, answers and detailed reports through pauses, retries and revisions. User-supplied inputs remain available for clarification. When the run reaches `ready` or `unchanged`, completed reports include links to released evidence. The service loads filtered calculation receipts on demand. Unopened answers, private workspaces, rejected draft bodies and raw receipts stay out of the report. See [acceptance evidence](EVIDENCE.md).

## Timing, storage and reconnection

**Time and usage** merges overlapping intervals within each work category. Categories can overlap with one another, for example when a tool waits for an answer. Use the header for total run time. Pi calls and reported input and output tokens exclude the answering harness. The [planner details](PLANNER.md#reading-usage) count upstream attempts, retries, request bytes, failures, cache tokens, missing reports, corrected tool parameters and history compactions. The answering harness has separate request and token totals for finished attempts, including failed calls with reported usage. Reused answers do not add a second charge. Check how many requests reported usage before comparing totals. A received byte indicates transport progress only. A dash means no measurement is available.

Read the original and candidate counts separately. If eight of ten planned inputs have a grade and all eight passed, two remain unresolved. A running task, an invalid criterion and an unavailable candidate each need a different follow-up. Inspect the affected execution before deciding whether to wait, revise the scoring rule or repair the candidate. Retries, regrades and clean-install checks do not enlarge the planned set.

When a model submits invalid tool arguments, the activity identifies the tool and the affected schema fields when available. The tool has not run. The agent receives a correction prompt. The service stops repeated identical invalid requests to avoid a loop. These messages omit the rejected argument values.

The service persists activity in the SQLite `run_activities` table in the same transaction as the run state. Startup migrates embedded activity lists in existing databases. Use the [offline backup procedure](BACKUP.md) before upgrading a deployment.

Console opens `GET /api/customization/runs/:id/events?delta=1`. The first server-sent event contains the visible snapshot. Later events append activity from the specified offset and replace or remove changed top-level fields. Each stream starts its own sequence. A gap triggers resynchronization. Reconnecting starts with a fresh snapshot. Console also polls the stored run to recover from a stalled stream.
