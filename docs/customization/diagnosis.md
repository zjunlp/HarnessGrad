# Designing and improving a candidate

The coordinator decides which observations would change its choice. It can start with a draft, try the starting version, ask the peer acceptance agent (`request_review`) to inspect an implementation or run a counterexample, or author and execute direct trials (`add_probe`, single or batch `cases[]`) and offline recomputations (`recompute_records`). Both roles can run trials directly without pre-registering quotas; when explicit user commitments exist, optional [case plans](#planning-public-trials) track them.

## Choosing what to run

Public examples are numbered from 1 in the order they enter the trial. Candidate 0 is the starting version, including an installed baseline when specified. Other candidate numbers identify complete combinations in this run, including drafts.

Example numbers survive selection, pause and resume. If the second of three parallel trials stops before producing a verdict, the agent can retain examples 1 and 3 when the plan permits an early stop. The selected version's `publicResults`, `read_public_evidence`, script probes and delivery checks keep those numbers. Example 2 stays in `unmeasuredProbes` with its original position. Returning to authoring restores that position so the agent can complete the missing trial. An execution ID still opens only its own verified submission.

The service assigns each new public case a stable `caseId` independent of array order, along with its original example number, requirement revision and creation round. A public execution also records the version and side that ran. An approved execution reuse records `reusedExecutions` with the original execution reference (`sourceRunId`, `executionId`, `reusedAt`) and verified match conditions without counting a new execution, while reused verdicts carry `reusedFrom` provenance; modifying a candidate never copies another candidate's answers or scores. The reader checks the saved case reference against the issued case. It cannot reconstruct a missing identity from the order of results. A conflicting source, grading contract, private alias or duplicate execution ID makes the evidence unavailable. Matching prompts or identical attachments alone cannot authorize a read.

| Goal | Agent action | Evidence available |
| --- | --- | --- |
| Write a draft first | Call `propose_candidate` before preparing a trial, or pass `test: false` when a public trial exists. | The service validates and saves the combination and returns its number. This call dispatches no trial. |
| Observe the starting version | Call `prepare_trial`. Include a public `plan` on the first call to record specific test counts or organize multiple groups. Safe to call even after `request_review` or `add_probe`. | The service loads the user's primary trial (tracked by `primaryCaseId`) and any unloaded development extras without letting earlier probes shadow them, and returns the starting answer and diagnostics when available. |
| Check a specified result or try an output | Outside **Repair**, the agent can call `prepare_trial({"baseline":false})` to prepare example 1 without running the starting version. | A candidate can satisfy a specified check on its own. The missing pair supplies no evidence of improvement. |
| Measure a saved candidate | After preparing the trial, call `check_candidate({"candidate":1})` with the desired number. | The service selects that combination, reuses completed public results and runs missing public cases. |

The baseline option applies to the first public case. Supplemental probes and retained checks can still run both versions. **Repair** requires a starting trial. To test only the candidate in a planned trial, set the first group's `method` to `selected`. An explicit `baseline` must agree with this choice. Use `paired` to compare versions.

## Observe one complete answer without grading

For a quick look at a new input, the author can call `add_probe` with `observeOnly: true`, even before `prepare_trial`. The answering harness runs in an isolated workspace with the chosen components. The service skips reference generation, independent task review and scoring. For example, the author can check what a draft does when two assignments are equally valid.

```json
{
  "observeOnly": true,
  "candidate": 1,
  "prompt": "Prepare the shift report.",
  "inputs": { "orders.txt": "P-37 pickup or review\nP-41 review or pickup\n" },
  "deliverables": ["report.json"]
}
```

- `candidate` defaults to the current version. Use `0` for the same starting version used by the formal trial. Without an explicit baseline, the harness starts with no components even if the author can edit a previous draft. The observation leaves the selection unchanged. A text request only needs `observeOnly` and `prompt`.
- Submit the complete public request and the actual UTF-8 inputs for this observation. If the original request used attachments, specify `inputs` explicitly, with `{}` for none. Collection paths default to the user's public file task when available. Daily requests keep these paths private from the answering harness. The optional `reply` sets the response convention. Supply a fresh local simulated `service` when needed, without `expect`. Binary tasks and registered environments use the ordinary trial path.
- Omit plans, review IDs, reference outputs and scoring fields. Use public material only. Isolated `user_only` verification materials and protected secrets are checked before dispatch. The input enters the project's development history even if the dispatched observation fails or is cancelled.
- The response includes `diagnosticOnly: true`, `graded: false`, `execution`, the submitted `answer`, available tool calls and the original `durationMs`. If `reused` is true, the duration comes from the earlier execution. An identical request on that version within the same run and revision reopens the verified answer, including after restart. Changing only `purpose` leaves the request unchanged. A different candidate, changed input or changed collection contract requires a separate execution. Retrying a failed or cancelled call can incur additional cost.
- Use `inspect_trial_execution` with the receipt ID for recorded calls and artifacts. Pass `view: "answer"` to reopen the submitted text alone, or `diagnose_trial` to inspect the submitted files. The usual [background job controls](#managing-long-public-trials) apply. The run keeps `publicObservations` separate from formal examples. They supply no passing grade, improvement claim, plan credit, repair target or authorization to adopt a version. Checking another version does not replay them. A scored trial requires an ordinary, separately executed case.

In the Console, open **Public observations** from **Overview** or **Experiments & results**. Expand an input to see the version that answered, read the reply, download input and submitted files, and inspect the execution receipt. Missing files are flagged. When a submission cannot be verified, the Console withholds the answer.

**Ran · Reused ×1** means the answering harness ran once and the agent later reopened that same answer once. **Original runtime** shows how long the answer took to produce. A recovered answer can also be labeled **Reused answer** after an interruption. All observations remain **Ungraded**, including ones with a complete receipt.

## Planning public trials

Start from the user’s rules and ask which plausible mistakes would survive an ordinary example. For a dispatcher, a request with only one flag cannot distinguish a priority rule from a procedure that always uses the first flag. Two requests with both flags in opposite orders can separate those behaviors. If the procedure might depend on a keyword, try an ordinary paraphrase without that keyword. The necessary inputs depend on the task. These examples set no minimum for other runs.

Users can specify the scope and number of tests in the goal or [conversation](process.md#ask-a-question-or-change-the-requirements). For a single exploratory trial, the main agent can omit `plan` from `prepare_trial`. In Independent mode the service then creates a one-input group. Use an explicit plan like the following to organize more work.

```json
{
  "plan": {
    "rationale": "Compare one ordinary request and both flag orders. Repeat one paraphrase on the selected version to check whether recognition varies without the usual keyword.",
    "items": [
      {
        "capability": "Route a single request",
        "purpose": "Use a pickup order with no competing flag.",
        "evidence": "Compare the assigned route and preservation of the order ID.",
        "category": "routine",
        "method": "paired",
        "count": 1
      },
      {
        "capability": "Apply routing priority",
        "purpose": "Include pickup and review in both possible mention orders.",
        "evidence": "Check whether reversing the mentions changes the assigned route.",
        "category": "targeted",
        "method": "paired",
        "count": 2
      },
      {
        "capability": "Recognize a pickup request",
        "purpose": "Describe collection at the counter without using the word pickup.",
        "evidence": "Check whether the selected version still applies the routing rule.",
        "category": "trigger",
        "method": "selected",
        "count": 1,
        "repeats": 1
      }
    ]
  }
}
```

The first public input belongs to the first group and uses `paired`. A user-supplied trial fills that first position. Each group names a capability, the input variation to try and the observation that would distinguish outcomes. Keep answers and private material out of the public plan. Use `routine` for ordinary work, `targeted` for a specific competing behavior, `exploratory` to investigate a less understood interaction, and `trigger` to check when a rule or component is invoked.

`count` is the number of distinct requests to the answering harness. A batch with ten records in one request counts once. A paired input calls for answers from both versions under the same check. A `selected` input checks the chosen version alone. Optional `repeats` specifies how many extra answers to request from the selected version per input. This example plans four distinct inputs and eight answers when comparing two versions. The repeat adds one answer and no new input. A [scoring plan](scoring.md) separately defines how to grade an answer.

The service assigns IDs such as `P1` and `P2` in group order. Optional trial plans and agent self-authored conditions report progress without expanding user hard constraints. Each `add_probe` with a `planId` requests the next distinct input in that group. Activate a candidate before requesting a `selected` group. For an existing case on a different version, use `check_candidate`. If line 3 of the user's goal explicitly requires at least two distinct public trials, add `"obligations": [{"lines":{"first":3,"last":3},"count":2}]` alongside `items` in the first plan. These lines identify the instruction in the current requirements revision. Leave this field out when the coordinator chose the number. Keep independent test requirements in the [evaluator's plan](evidence.md#planning-independent-cases).

When new evidence exposes an unplanned risk, use `add_probe` with an `addition`. Give the new group’s fields and a `reason` that explains the gap. To replace unused positions, supply an `adjustment` with the previous `planId`, a replacement `item`, a `reason` and the expected `impact`. Omit `item` to cancel unused positions without running a new task. Choose one of `planId`, `addition` and `adjustment` per call. Earlier observations and user commitments stay in the plan.

## Observations and predictions

When `propose_candidate` or `check_candidate` tests a candidate, it returns a diagnosis for each completed public trial. A gain means the baseline failed and the candidate passed under the same check and grading version. A regression is a pass followed by a failure. A [scoring conflict](contrasts.md#resolving-apparent-contradictions) makes the diagnosis uncertain. An execution-dependent check can distinguish two identical replies if the recorded calls differ in kind or status.

Trials without a reference answer, expected files or a scoring plan are ungraded. Missing component observations, nonzero command exits, unchanged outputs and missing files are clues. None proves what caused a failure.

A `propose_candidate` call can optionally attach a `hypothesis` citing earlier measured public examples (it is never mandatory to supply one). Controlled removals and replacements use a separate comparison with a stated reason. For example, a warehouse dispatcher may have failed to prioritize review over pickup.

```json
{
  "hypothesis": {
    "candidate": 1,
    "examples": [2],
    "cause": "The pickup rule is evaluated before review.",
    "prediction": "Testing for review first should route mixed requests to review and preserve ordinary pickup."
  }
}
```

The cited version must have actually answered each cited public example. The source version defaults to the current candidate. Repeating an identical combination preserves its prior results and original hypothesis. A prediction remains a proposal even if the next run passes.

## Managing long public trials

By default, `prepare_trial`, `propose_candidate`, `check_candidate`, `add_probe`, `compare_variant` and `compare_without` wait for the operation to finish. Supply `background: true` to return a job ID immediately, or `waitMs` to wait up to a chosen interval. Zero returns immediately. The interval controls how long the caller waits. It leaves the run deadline unchanged.

| Request | What the agent can do next |
| --- | --- |
| `inspect_trial_job({})` | Find a job, including after a restart. |
| `inspect_trial_job({id})` | Check elapsed time, the latest reported activity and available execution IDs. Use the latest operation to investigate delays or side effects. |
| `wait_trial_job({id, waitMs})` | Wait for completion or return a running snapshot. Omit the interval to wait until the job settles. The originating session can retrieve the original result here. |
| `wait_trial_job({id, after})` | Pass the last `job.cursor` to wake on the next recorded environment operation, completed grade or final result. An older cursor returns the current snapshot immediately. Use just `id` when only completion matters. |
| `cancel_trial_job({id})` | Stop this experiment, wait for cleanup and keep completed measurements. Check external state before considering a retry. |

A job can include several harness attempts. A completed job can still contain a failing answer. While one operation is updating public trials or candidates, the agent can continue research and inspect earlier submissions. A conflicting operation returns the active job ID. The service never queues a duplicate trial implicitly.

Pausing the run also interrupts its active trial. After a restart, use the saved execution IDs to inspect the receipts. The service cannot roll back an external write or restore a browser tab. A new attempt requires an explicit decision.

## Inspecting a public execution

Each real harness attempt has its own execution ID. A completed public diagnosis includes that ID when available. A failed attempt can have a receipt even when there is no answer to grade. Use `inspect_trial_execution` to read this run’s public receipts. The lookup never dispatches a new attempt.

| Arguments | Returned evidence |
| --- | --- |
| `{}` | Public attempts in dispatch order, including failures, retries and interruptions. |
| `{"execution":"<id>"}` | Revision, environment and component fingerprints, dependency lock when available, read observations, tool calls, submitted and missing paths. |
| `{"execution":"<id>","call":1}` | A single observed call. The number starts at 1 for each attempt. |
| `{"execution":"<id>","view":"answer"}` | Read only the verified public reply in `output`, including an empty string when the harness submitted no text. Omit call, operation and file selectors. |
| `{"execution":"<id>","view":"context"}` | Reconstruct the public task, paths, available tools, observed operations and eligible local service responses from a verified submission. |
| `{"execution":"<id>","view":"operations"}` | Task environment operations across components. Check `order` before comparing their sequence. |
| `{"execution":"<id>","operation":2}` | A single operation by its recorded sequence number. Harness call numbers and environment operation numbers are separate. |
| `{"execution":"<id>","view":"files"}` | Submission verification status, recorded paths, missing deliverables, and a manifest of public files with sizes and digests when available. |
| `{"execution":"<id>","file":"repo/app.js"}` | A changed file selected by its exact manifest path. Text is readable when permitted. Binary and deleted entries return metadata. |
| `{"execution":"<id>","artifact":"report.csv"}` | A declared file from a matching public submission after verifying its answer digest. Binary files are represented by size in model requests. |

For an ungraded public observation, reopening the submission requires a complete workspace receipt. The lookup checks the recorded project, request, collection paths, execution version and answer digest, including after a restart. An interrupted attempt can yield a submission only through its verified recovery in the same run. These checks establish which answer was recorded. They do not assess its correctness.

Use `operationSource` to distinguish a checked submission from activity recorded before submission. Activity can help diagnose an interruption but cannot establish that the harness submitted a result. Only `order: "complete"` supports conclusions about the sequence across components. Without reliable sequence numbers, the report shows `order: "unavailable"`. A successful call can still receive a business rejection. Inspect `facts.effect`, available recovery actions and the final component checks separately.

The service excludes validation, deployment and other non-development receipts, including direct requests with a known private ID. The lookup cannot follow references into other runs or open scratch files, late answers or unconfirmed artifacts. Tool observations live on the execution receipt, separate from the scored answer. Reused submissions have no fresh trace.

The optional `usage` field reports provider-supplied input and output tokens. Compare `reportedRequests` with `requests` to see whether all model requests supplied counts. An absent field means no usable counts were available. Streaming reports for the same request are counted once. A partially completed attempt can retain reported counters even when it has no answer. The trace and the submitted answer refer to the same requests. Count these once and exclude reused answers when totaling fresh work. Token counts alone cannot establish billed cost.

The adapter records its own observation times. Codex emits item events, Pi emits tool execution events, DeepSeek Harness reports tool calls, results and shell exits, and OpenCode can emit only a terminal event. Missing start times stay absent. Command labels identify installed Python or Node entries only for unambiguous direct invocations. A compound shell command that exits 127 gets a shell-level result. The evidence does not identify the failing subprocess. For a failed call the observer can recognize a known exception name and a traceback line in the installed entry. Treat this as a lead from untrusted output. A tool may print a misleading traceback. The observer never stores raw arguments, stdout, stderr, model reasoning or native call IDs.

Read `capture` together with `gaps` and `calls`. A complete capture can include an unknown exit status. Partial captures list missing or malformed events. If no usable trace exists, detail reports `unavailable`. An empty call list alone cannot establish which instructions the harness used. Document reads distinguish `confirmed`, `notObserved` and `unobservable`. A successful MCP invocation is recorded separately.

For example, an observed `ZoneInfoNotFoundError` and a script line can guide inspection with `read_candidate`. Use `probe_candidate_script` with public or synthetic arguments to reproduce the issue in isolation. That probe supplies separate evidence. A repaired component still needs an ordinary harness trial. A failed tool call alone leaves the final task verdict open.

## Testing an explanation on a copy

Call `diagnose_trial` with a public execution ID, diagnostic code and an optional runtime. For example, after finding `artifacts/plot.png` in the manifest, the agent can read its dimensions without sending binary content to the model.

```json
{
  "execution": "<id>",
  "runtime": "python",
  "code": "import struct\nwith open('artifacts/plot.png', 'rb') as f:\n    print(struct.unpack('>II', f.read(24)[16:24]))"
}
```

Each invocation gets a fresh, offline Bubblewrap sandbox. Its read-only working directory contains the verified additions and changes under `repo/` and declared submitted files under `artifacts/`. It has no live site, credentials, complete checkout or hidden grading inputs. Python is the default. The `node` runtime supports restricted CommonJS for checking submitted JavaScript. Treat both file contents and printed results as untrusted.

Set `includeContext: true` to mount the original public input files under `inputs/` and the context from the table above as `trial.json`. The service checks the public input and answer digests, revision, environment and execution ID before mounting either. A protected input can prevent the diagnostic from running. Omitting this option keeps the default file set.

A local service can have several replies for the same path. The diagnostic follows only recorded calls through the original state transitions and checks the status and final state. The agent can compare the resulting responses with submitted files without issuing a request. Browser operations expose control numbers, enabled and writable states, selected targets and available request outcomes. They omit form values, raw pages and login data. A listed tool establishes availability only. The Console execution view uses this same public projection.

The response carries `diagnosticOnly: true`. Success means the diagnostic ran. It leaves the official score, execution record and external state unchanged. Both the main agent and the acceptance agent can also use `recompute_records` (passing `cites` as execution IDs or `E<n>O`/`E<n>C` and Python `code`) to run offline standard-library recomputations over authorized trial records, inputs, artifacts, verdicts, and observed actions. To check a proposed fix under real task conditions, run a new public trial. The evaluator can separately [test a locked grader](evidence.md#checking-a-recorded-measurement) with simulated submissions without asking the harness to answer again.

## Revising a small part of a component

Use `inspect_skill` and `read_skill_file` for a catalog original. Use `read_candidate` with a candidate number and component name for a saved version, including a draft. With no path it returns the instructions and the list of attachments. Supplying a path reads that file. Reading a version leaves the active candidate and its results unchanged.

The following fragment of a `propose_candidate` request corrects an inclusive threshold. Use a real catalog ID returned by inspection. Include the reason, any applicable hypothesis and the rest of the desired combination in the same proposal.

```json
{
  "edit": [{
    "from": "example/filter@1.0.0",
    "name": "project-filter",
    "summary": "Flag measurements equal to the stated limit.",
    "changes": [{"path": "scripts/screen.py", "before": "raw > limit", "after": "raw >= limit"}]
  }]
}
```

A catalog edit produces a new component with its own name and a reference to the original. For a local component, use its current name as `from` and omit `name`. Each fragment must match exactly once in the original file. Edits cannot overlap. An empty replacement removes a fragment. Editable content includes the body of `SKILL.md`, existing Python scripts under `scripts/`, reference files and templates. The original license, untouched files and dependency declarations stay in place. Declare newly invoked helpers with `requires`. Use `author` for a new file or a structural rewrite. Script validation and trial checks still apply.

When a hypothesis names a different previously tested candidate, testing the revision returns a `revision` comparison against that candidate alongside the baseline diagnosis. It pairs existing results for the same public examples. The agent can request missing measurements with `check_candidate`. Multiple simultaneous changes support a conclusion about the combination only.

## Peer review and direct trial probes

To get a second opinion, inspect specific component files, or test counterexamples at any point during development, call `request_review`:

```json
{
  "candidate": 1,
  "question": "Check whether the routing rule prioritizes review over pickup on mixed orders and inspect the helper script for edge cases.",
  "focus": "priority ordering and script edge cases",
  "files": [{ "component": "dispatch-rules", "path": "SKILL.md" }],
  "examples": [1, 2]
}
```

- `candidate` can be any saved candidate or `0` for the starting version. `focus`, `files`, and `examples` are optional and direct the peer Acceptance Agent to specific components, paths, or trials (unifying implementation and trial review).
- Multi-question peer review sessions process queued questions one at a time (`followUpMode: 'one-at-a-time'`), bind peer tools strictly to the active submission's `requestId` (never guessing the queue tail and pausing affected operations on ambiguity), refresh live permissions and summaries before provider requests, enforce `digest`-checked pagination on `read_review_material`, and meter consultation usage under `usageByWork.review`.
- The peer Acceptance Agent reads shared development materials (`read_review_material`), records locatable file/trial findings (`record_review_finding`, validated against real component files), runs offline recomputations (`recompute_records`), runs authorized public research/discovery (or `run_public_research` in mixed-permission runs), and can directly construct and execute real trials or paired comparisons (`run_review_trial`).
- Receiving peer feedback never forces a rework round, approval gate, or consensus requirement. Both agents may retain disagreements.

### Authoring trials directly with `add_probe`

`add_probe` supports unified direct trial authoring—both single cases and batches (`cases: [...]`):

```json
{
  "prompt": "Route ticket 0072. Pickup requested. Flagged for review.",
  "purpose": "Check priority when pickup is mentioned before review.",
  "expected": "0072 REVIEW",
  "exact": true,
  "side": "both",
  "provenance": { "note": "Targeted priority inversion check" },
  "conditions": ["Review overrides pickup regardless of mention order"],
  "doubts": ["Confirm whether casing of REVIEW matters"]
}
```

- Provide `prompt` together with direct criteria (`expected` / `exact`, structured `scoring`, or file-task `outputs` / `evaluators` / `inputs` / `deliverables` / `reply` / `service`), optional `provenance` (`source`/`url`/`materialId`/`note`), `conditions`, `doubts`, `side` (`both`, `candidate`, or `original`), and `candidate` (defaulting to the current candidate; `0` for the starting version).
- Pass `cases: [...]` to author and execute multiple trial specs in one call.
- Pass `observeOnly: true` with `prompt` (and optional `inputs`/`deliverables`/`reply`/`service`) to observe a complete harness answer without grading.
- When you omit direct criteria and provide a `purpose` (with optional `planId`, `contrast`, or `prompt`), an isolated helper session can still generate the input and criteria on demand. [Binary tasks](file-tasks.md#generating-related-file-checks) require user-supplied checks. Use `check_candidate` to measure another version on the same case. Development probes remain development inputs.

## Selecting a version

`finish` takes a candidate number and a reason. Each recipient's active context keeps one copy of each user message body, with delivery, reply, and closing cutoff tracked separately (compaction dynamically rebuilds pending state from committed messages). Before locking, the service checks for any unreplied ordinary user messages received up to the current sequence; if any are pending, `finish` returns them so the main agent can respond via `reply_to_user` (or continue developing without locking, or call `request_revision` for formal requirement changes). Once all admitted messages are handled, `finish` freezes `conversation.closingCutoffSequence` and locks the selected target; `reply_to_user` rejects replies targeting post-cutoff messages.

- **Clean early stop without trials.** When the main agent determines that customization cannot proceed or no trial should run, it can call `finish` with `candidate: 0`, `reason`, and `recommendation: "no_selection"` (or `stopReason`) without running a trial first.
- **Normal selection.** Otherwise, the selected version must have completed the first public trial and any other user-supplied development cases. A draft, a peer review, or a failed execution cannot satisfy this requirement.
- When delivery-version independent review is NOT commissioned (`deliveryReview` is false/unset) and `policy !== "trial"`, `finish` accepts `recommendation` (`adopt`, `keep`, or `no_selection`). When `deliveryReview: true`, the acceptance agent gives the separate delivery-version independent advice in a fresh context after target lock. In **Repair**, use `repairTarget` to identify the one-based public example with the fault, verifying original failure and candidate pass on that example.

Check `trialPlan.progress` if a public plan was registered. If a user quota remains unmet, explain the missing inputs or unscheduled repeats and their impact in `finish.stopReason`. Optional experiments can stop without a reason. Passing the first few cases supplies no evidence about the rest. The service runs any planned repeats after selection.

For an unplanned diagnostic in **Specified** mode, suppose candidate 2 ran an extra probe while candidate 1 only ran the original trial. The agent can use `check_candidate` to fill the gap on candidate 1. If the missing result would not change its choice, it can leave that risk open explicitly.

```json
{
  "candidate": 1,
  "reason": "The specified pickup request passed. Mixed pickup and review requests remain untested on this version.",
  "allowUnmeasuredProbes": true
}
```

This option only sets aside extra diagnostic cases without a verdict for the selected version. It preserves measured failures and uncertain verdicts. Console lists the separate cases under **Supplementary diagnostics not measured**. They remain development inputs. See [how missing pairs affect comparisons](contrasts.md#during-customization).

## Recovery

If a delegated probe generation is interrupted, repeating the same purpose with unchanged inputs and materials continues from the saved step. Direct `add_probe` trials are saved and executed immediately.

A failed public execution leaves a receipt in `executionHistory` and no verdict. The agent can inspect the failure, revise or switch candidates, or explicitly retry with `prepare_trial` or `check_candidate`. A harness or account problem that prevents answering pauses the run for recovery. A new request can incur charges.

The run snapshot records `baselineDiagnostics`, `diagnosticProbes`, `unmeasuredProbes` and `collaboration.exchanges` (including peer `findings` and `trialExecutions`), plus any optional `hypothesis` and `diagnostics` on each attempt. [Resuming](recovery.md#after-an-interruption) restores authorized development work for the main session. A pending selection can continue directly into evaluation. A failed or cancelled peer review produces no conclusion.
