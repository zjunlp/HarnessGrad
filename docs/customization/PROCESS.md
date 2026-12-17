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
| **Inputs counted** | Distinct requests that satisfy the plan’s coverage requirements and have usable grades for all required versions. A measured failure advances progress. One batch can exercise several conditions and still count as one request. |
| **Pending verification** | Planned inputs that still lack a usable measurement, including inconclusive grades. Also check outstanding repeats and unresolved requirements. |
| **Repeats counted** | Additional usable measurements from the selected version on inputs that count toward the plan. Use them to look for variation. |
| **Est. answer calls** | With a candidate selected, a paired input needs two answers and a selected-only input needs one. With just the starting version, each input needs one answer. Each extra repeat adds one. Design, grading and retries can incur additional calls. |

Two answers can arrive for a paired task while the input still needs verification. For instance, a task intended to check two output files might only distinguish mistakes in one. The execution records retain both answers. The plan can require a replacement input to cover the missing check.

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

Read **Overview** for the adoption recommendation. **Requirements** reports whether the selected version met the agreed scope. **Comparison** describes changes from the starting version. One task can show both gains and losses on different requirements. Independent gains are a subset of all gains. **Component use** describes observed access to changed components. Access alone cannot establish which change caused an improvement.

The overview separates public trials, independent acceptance and regressions. Expand **Shared evaluation protocol** to inspect the source passages, what the answering harness received and which assumptions the designer inferred. Where available, expand a requirement ID or revision to see its full value. For rules drawn from reference material, check the cited user authorization.

A candidate can pass all six cases and still have evidence for only twelve of fourteen requirements. Open **Acceptance** to investigate the two outstanding requirements. Follow a linked case to see the answers in the relevant round. The overview distinguishes confirmed failures, unverified results, untested cases and exclusions.

## Trace an experiment

In **Plugins & revisions**, select a reference version and a revision, then inspect a public trial. A missing result means that this version has no recorded result for the trial. In **Experiments & results**, use **Compare component changes** on an eligible package to start a separate [component comparison](CONTRASTS.md). Repeated observations describe the runs actually measured. **Supplementary diagnostics not measured** lists public probes excluded from result totals and the recommendation.

Open **Answer execution history** to distinguish completed, interrupted, failed and reused attempts. Expand **Version** to inspect the execution ID and recorded fingerprints for the input, environment, components, scoring and answer. A reused answer links to its source run and identifies the source execution. The service keeps any late replies and unconfirmed files outside the displayed answers.

Select a case and expand **Scoring methods** for the recorded methods, version and control results. Under **Grades by requirement**, inspect reasons, measurements and any cited lines. Exact comparisons can distinguish the end of text (`EOF`) from a final line feed (`LF`). For files, a visible difference can still satisfy a [comparison rule](FILE-TASKS.md) with numeric tolerance. A requested path without a reference file does not imply an empty expected file. For a reassessed case, **View original grades** preserves the earlier judgment alongside the effective result. A withdrawn criterion contributes no score.

## Regrade saved answers

In **Experiments & results**, select a completed public trial with saved answers and confirmed criteria. Choose **Regrade saved answers**, give a reason and paste or import a [scoring plan](SCORING.md). Choose **Run regrade** to evaluate the stored answers. Model review can incur charges. Each **Manual regrade** report is separate from the original decision, project selection and ZIP. Keep your plan file. Console shows the report without the program source or control answers.

If the connection drops, reopen the case in the same browser tab and choose **Check original request**. This checks the saved request ID without starting another evaluation. A pending or unknown result may already have incurred charges. To repeat deliberately, confirm the new request and select **Run another regrade**. The browser receipt stores an ID and input fingerprint, so after a reload you may need to reenter the reason and plan for a new evaluation.

## Select or install a version

Open **Delivery** for installation, replays and removal checks. Inspect earlier attempts for failures and look for samples reused from a previous attempt. **Reinstall verified** can appear alongside **Review before adopting**. A successful replay checks the package and adds no independent acceptance cases.

**Adopt version** selects a verified package for the project. If the starting version was retained, you can select the original or the baseline when offered. Use **Project history** to switch back. These controls leave your local installation unchanged. To install locally, choose **Download ZIP** in the run header, review the package and follow the [project installation and removal guide](DELIVERY.md). Retaining the starting version produces no new ZIP.

## What Console can show

The independent reviewer can prepare checks while the main agent is working. During a run, Console shows counts for submitted opinions, draft returns, accepted tasks, answers and grades. A submitted opinion can be negative or unresolved. The service withholds independent cases, answers and detailed reports through pauses, retries and revisions. User-supplied inputs remain available for clarification. When the run reaches `ready` or `unchanged`, completed reports include links to released evidence. The service loads filtered calculation receipts on demand. Private workspaces, rejected draft bodies and raw receipts stay out of the report. See [acceptance evidence](EVIDENCE.md).

## Timing, storage and reconnection

**Time and usage** merges overlapping intervals within each work category. Categories can overlap with one another, for example when a tool waits for an answer. Use the header for total run time. Pi calls and reported input and output tokens exclude the answering harness. The [planner details](PLANNER.md#reading-usage) count upstream attempts, retries, request bytes, failures, cache tokens, missing reports, corrected tool parameters and history compactions. The answering harness has separate request and token totals for finished attempts, including failed calls with reported usage. Reused answers do not add a second charge. Check how many requests reported usage before comparing totals. A received byte indicates transport progress only. A dash means no measurement is available.

Read the original and candidate counts separately. If eight of ten planned inputs have a grade and all eight passed, two remain unresolved. A running task, an invalid criterion and an unavailable candidate each need a different follow-up. Inspect the affected execution before deciding whether to wait, revise the scoring rule or repair the candidate. Retries, regrades and clean-install checks do not enlarge the planned set.

When a model submits invalid tool arguments, the activity identifies the tool and the affected schema fields when available. The tool has not run. The agent receives a correction prompt. The service stops repeated identical invalid requests to avoid a loop. These messages omit the rejected argument values.

The service persists activity in the SQLite `run_activities` table in the same transaction as the run state. Startup migrates embedded activity lists in existing databases. Use the [offline backup procedure](BACKUP.md) before upgrading a deployment.

Console opens `GET /api/customization/runs/:id/events?delta=1`. The first server-sent event contains the visible snapshot. Later events append activity from the specified offset and replace or remove changed top-level fields. Each stream starts its own sequence. A gap triggers resynchronization. Reconnecting starts with a fresh snapshot. Console also polls the stored run to recover from a stalled stream.
