# Following a customization run

Open **Customize Harness** and choose a run from project history. A live run opens **Process**. A completed run or a request for clarification opens **Overview**. While you are inspecting a run, new events leave the selected tab in place.

| Tab | What to look for |
| --- | --- |
| Overview | Original request, the agent’s stated understanding when available, recommendation, coverage gaps and selected revision |
| Process | Current work, elapsed time, tool results, agent decisions, research, issues and model usage |
| Plugins & revisions | Public trial results by revision, changes to components, references and observed use |
| Experiments & results | Case inputs, answers, expected output, file differences, grades and controlled comparisons |
| Acceptance | Requirements, review progress, prior rounds, unresolved issues and supporting evidence |
| Delivery | Verified package, installation checks, replays from the package and removal checks |

## Inspect an operation

Select a current activity or a timeline row. The detail view shows the actor, time, purpose, result and any next step the agent reported. Use related operations to move from a main-agent action to the answers or grading work it started. Parallel requests retain separate timers. A completed tool submission may still have a running background job.

Search by tool name, query, result text, item or URL. Filter by actor, tool or revision. **Issues only** includes interrupted work and requests for clarification. **Model requests** includes completed low-level requests that the default timeline collapses. Scroll up or select a row to pause automatic scrolling. Select **Follow latest** to return to the newest matching operation. The full activity list remains available under **Activity log**.

A search result establishes that the agent saw a listing. Look for subsequent reads, imports, citations or observed executions to determine how the agent used it. Tool details contain selected display fields. The timeline does not expose raw model conversations, private reasoning or unrestricted tool payloads. Historical records without operation links retain their original messages and timestamps.

## Interpret the result

A case and a requirement measure different things. For example, both versions might receive six cases. If the starting version passes none and the candidate passes all six, the reviewer can still find evidence for only twelve of fourteen requirements. Open **Acceptance** to investigate the two outstanding requirements. Follow a linked case to see the actual answers in the relevant round. Unresolved or disputed grades do not count toward the overview pass rate.

In **Plugins & revisions**, select a reference version and a revision, then inspect a public trial. A missing result means that this version has no recorded result for the trial. Changes in performance alone cannot identify which component helped. Use [component comparisons](CONTRASTS.md) to inspect controlled experiments and repeat observations.

In **Experiments & results**, check the actual outputs against the [file comparison rules](FILE-TASKS.md). A visible text or byte difference can still satisfy a rule that permits numeric tolerance. **Delivery** shows [fresh installation checks](DELIVERY.md) independently of the original trial.

The independent reviewer can prepare checks while the main agent is working. During a run, Console shows counts for submitted opinions, draft returns, accepted tasks, answers and grades. A submitted opinion can be negative or unresolved. The service withholds independent cases, answers and detailed reports through pauses, retries and revisions. User-supplied inputs remain available for clarification. When the run reaches `ready` or `unchanged`, completed reports include links to released evidence. The service loads filtered calculation receipts on demand. Private workspaces, rejected draft bodies and raw receipts stay out of the report. See [acceptance evidence](EVIDENCE.md).

## Timing, storage and reconnection

**Time and usage** merges overlapping intervals within each work category. Categories can overlap with one another, for example when a tool waits for an answer. Use the header for total run time. Pi calls and reported input and output tokens exclude the answering harness. Its request count is separate. A received byte indicates transport progress only. A dash means no measurement is available.

The service persists activity in the SQLite `run_activities` table in the same transaction as the run state. Startup migrates embedded activity lists in existing databases. Use the [offline backup procedure](BACKUP.md) before upgrading a deployment.

Console opens `GET /api/customization/runs/:id/events?delta=1`. The first server-sent event contains the visible snapshot. Later events append activity from the specified offset and replace or remove changed top-level fields. Each stream starts its own sequence. A gap triggers resynchronization. Reconnecting starts with a fresh snapshot. Console also polls the stored run to recover from a stalled stream. Closing the page leaves execution running.
