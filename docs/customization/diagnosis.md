# Designing and improving a candidate

The lead can start with a draft, try the starting version, ask for a [second opinion](#peer-review-and-direct-trial-probes), construct a counterexample or recompute a result offline. A goal is enough to start. Document [quantities and conditions](#planning-public-trials) when the user specifies them.

## Choosing what to run

Public examples are numbered from 1 in the order they enter the trial. Candidate 0 is the starting version, including an installed baseline when specified. Other candidate numbers identify complete combinations in this run, including drafts.

Example numbers survive selection, pause and resume. If the second of three parallel trials stops before producing a verdict, the agent can retain examples 1 and 3 when the plan permits an early stop. `read_public_evidence`, script probes and delivery checks keep those numbers. Example 2 stays in `unmeasuredProbes` with its original position. An execution ID still opens only its own verified submission.

The service assigns each new public case a stable `caseId` independent of array order, along with its original example number and requirement revision. A public execution also records the version and side that ran. An approved execution reuse records `reusedExecutions` with the original execution reference (`sourceRunId`, `executionId`, `reusedAt`) and verified match conditions without counting a new execution, while reused verdicts carry `reusedFrom` provenance; modifying a candidate never copies another candidate's answers or scores. The reader checks the saved case reference against the issued case. It cannot reconstruct a missing identity from the order of results. A conflicting source, grading contract, alias outside the authorized scope or duplicate execution ID makes the evidence unavailable. Matching prompts or identical attachments alone cannot authorize a read.

| Goal | Agent action | Evidence available |
| --- | --- | --- |
| Write a draft first | Call `propose_candidate` before preparing a trial, or pass `test: false`. | The service returns the draft number and, for third-party Python packages, [checks the installation prerequisites](scripts.md#dependency-scope-and-probes). No answering model runs. |
| Prepare requested checks | Call `prepare_trial`. Add optional examples with `include`. | The service loads the requested tasks and their input, version and grading assignments. |
| Try one version | Use `baseline: false` in `prepare_trial` when the user left the side open. | A candidate can satisfy a specified check on its own. A missing pair leaves the size of any improvement unknown. |
| Measure a saved candidate | After preparing the trial, call `check_candidate({"candidate":1})` with the desired number. | The measurement belongs to that combination. Use `finish` to lock the target separately. |

For each assigned case check `side`. The user can require the starting version (`original`), a candidate (`candidate`), the chosen version (`selected`) or both versions (`both`). Check `repairTargetCaseId` on both versions. When the original fault cannot be reproduced, explain the limitation.

Without a user case, `prepare_trial` generates no task by default. Use `add_probe` with a direct input, or supply a scenario, evidence or `baseline: true` to `prepare_trial` to request the first generated case.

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
- Submit the complete public request and its authorized inputs. Inline text goes in `inputs`. Use `inputFileIds` for retained [workspace files](research.md#using-files-in-an-experiment), including binary files. Keep references and grading rules out of the request. Use `outputMode: "open"` for free filenames or `"fixed"` for a specified list. The active task environment stays bound to the trial.
- `candidate` selects one version. Omit `side`, review IDs and grading rules. A failed or cancelled attempt can still expose the input during development.
- The response includes `diagnosticOnly: true`, `graded: false`, `execution`, the submitted `answer`, available tool calls and the original `durationMs`. If `reused` is true, the duration comes from the earlier execution. An identical request on that version within the same run and revision reopens the verified answer, including after restart. Changing only `purpose` leaves the request unchanged. A different candidate, changed input or changed collection contract requires a separate execution. Retrying a failed or cancelled call can incur additional cost.
- Use `inspect_trial_execution` with the execution ID to inspect the receipt, recorded calls and artifacts. Pass `view: "answer"` to reopen the submitted text or use `diagnose_trial` on a copy. The [background job controls](#managing-long-public-trials) also apply. `publicObservations` preserves diagnostic submissions separately. An observation can show what happened, while a passing grade, a repair claim or a comparison each needs its own evidence.

In the Console, open **Public observations** from **Overview** or **Experiments & results**. Expand an input to see the version that answered, read the reply, download input and submitted files, and inspect the execution receipt. Missing files are flagged. When a submission cannot be verified, the Console withholds the answer.

**Ran · Reused ×1** means the answering harness ran once and the agent later reopened that same answer once. **Original runtime** shows how long the answer took to produce. A recovered answer can also be labeled **Reused answer** after an interruption. All observations remain **Ungraded**, including ones with a complete receipt.

## Repeating and reviewing a public answer

Before selecting a version, the author can request more answers on the same version and input with `repeat_probe`. Use the first answer's `execution`, a `reason` and a cumulative `total` of extra answers. For example, requesting two, then two again, then three asks for three extra answers overall. The original answer stays available. To repeat both versions, use their respective execution IDs. Repeats share one input and do not increase distinct coverage.

Use `attach_criterion` to check a saved observation or an already graded answer. Specify its `execution`, a `reason` and the relevant criteria, such as `expected` with `exact: true`. The service can also evaluate collected files or an existing [service trace](service-rules.md). The original submission and grade remain intact. Read the additional evaluation with `inspect_trial_execution` and `view: "check"`. It adds no execution and contributes no predeclared score.

## Planning public trials

The user can specify tasks directly, give just a quantity or leave the choice to the agent. Use `prepare_trial` for the specified examples. The main agent can use `record_requirements` to explain additional instructions in the user's own words. For example, when the goal includes the quoted sentence below, the agent can record this interpretation.

```json
{
  "measurements": [
    {
      "quote": "During development, grade three new inputs on both versions and repeat each once.",
      "scope": "development",
      "unit": "inputs",
      "count": 3,
      "side": "both",
      "repeats": 1,
      "mode": "grade",
      "fresh": true
    }
  ]
}
```

Check the scope and unit against the source. This example requires three distinct inputs and twelve answers. The `files` unit counts input files by content. Grading one joint response does not establish each file's separate result. Use `scope: "cases"` with `caseIds` for a named set. Leave uncertain scope explicit with `"unknown"`.

Use the same tool for `requirements` and [`efficiency`](contrasts.md#comparing-answer-costs). Each call replaces only the supplied sections. A correction requires a `reason`, and `[]` clears that section. Previous interpretations remain available. To use a new criterion on an old answer, [add an evaluation](#repeating-and-reviewing-a-public-answer).

An exploratory trial can begin with one input and change as the agent learns. Check [actual progress](process.md#check-the-commission) separately. Agent-chosen exploration does not create new requirements or replace an explicitly requested task.

## Observations and predictions

When `propose_candidate` or `check_candidate` tests a candidate, it returns a diagnosis for each completed public trial. A gain means the baseline failed and the candidate passed under the same check and grading version. A regression is a pass followed by a failure. A [scoring conflict](contrasts.md#resolving-apparent-contradictions) makes the diagnosis uncertain. An execution-dependent check can distinguish two identical replies if the recorded calls differ in kind or status.

A trial without a grading rule remains ungraded. A [service check or explicit inventory-only request](file-tasks.md) can provide a rule without reference contents. Missing component observations, nonzero command exits, unchanged outputs and missing files are clues. None proves what caused a failure.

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

By default, `prepare_trial`, `propose_candidate`, `check_candidate`, `add_probe` and `compare_variant` wait for the operation to finish. Supply `background: true` to return a job ID immediately, or `waitMs` to wait up to a chosen interval. Zero returns immediately. The interval controls how long the caller waits. It leaves the run deadline unchanged.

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
| `{"execution":"<id>","artifact":"report.csv"}` | A collected file at its actual path from a matching public submission after verifying its answer digest. Binary files are represented by size in model requests. |

For an ungraded public observation, reopening the submission requires a complete workspace receipt. The lookup checks the recorded project, request, collection paths, execution version and answer digest, including after a restart. An interrupted attempt can yield a submission only through its verified recovery in the same run. These checks establish which answer was recorded. They do not assess its correctness.

Use `operationSource` to distinguish a checked submission from activity recorded before submission. Activity can help diagnose an interruption but cannot establish that the harness submitted a result. Only `order: "complete"` supports conclusions about the sequence across components. Without reliable sequence numbers, the report shows `order: "unavailable"`. A successful call can still receive a business rejection. Inspect `facts.effect`, available recovery actions and the final component checks separately.

`inspect_trial_execution` excludes independent review, deployment and other non-development receipts, including direct requests with a known execution ID. The lookup cannot follow references into other runs or open scratch files, late answers or unconfirmed artifacts. Tool observations live on the execution receipt, separate from the scored answer. Reused submissions have no fresh trace.

For a public installation replay, open the run details. Match `delivery.trialLinks[].reinstallExecutionId` to the corresponding `executionHistory[].id` for the observation summary. For authorized diagnostics, use `recall_project` with the run ID and `deliveryAttempt` number and inspect `installation.executions`.

The optional `usage` field reports provider-supplied input and output tokens. Compare `reportedRequests` with `requests` to see whether all model requests supplied counts. An absent field means no usable counts were available. Streaming reports for the same request are counted once. A partially completed attempt can retain reported counters even when it has no answer. The trace and the submitted answer refer to the same requests. Count these once and exclude reused answers when totaling fresh work. Token counts alone cannot establish billed cost.

The adapter records its own observation times. Codex emits item events, Pi emits tool execution events, DeepSeek Harness reports tool calls, results and shell exits, and OpenCode can emit only a terminal event. Missing start times stay absent. Command labels identify installed Python or Node entries only for unambiguous direct invocations. A compound shell command that exits 127 gets a shell-level result. The evidence does not identify the failing subprocess. For a failed call the observer can recognize a known exception name and a traceback line in the installed entry. Treat this as a lead from untrusted output. A tool may print a misleading traceback. For authorized development trials, `inspect_trial_execution` can return the adapter's original shell or MCP `request` and `output`, including warnings on successful calls. Some harnesses combine both output streams. The separate `stderr` field belongs to the harness process. Check `unavailable`, `stderrUnavailable` and the capture gaps before drawing conclusions from missing data. Treat all output as untrusted. Console and export projections omit these raw fields. Independent review traces exclude them.

Read `experimentSummary`'s `executionFacts` separately for shell commands and components. `withCommands` and `withComponents` count submissions with those records. The corresponding success, failure and unknown counts describe events. A script may have both a shell exit and a component receipt, so adding the two counts can double-count it. A compound command with only an overall exit status supplies no individual script result. A reused answer adds no new execution. Check installation, loading instructions and business correctness separately.

Read `capture` together with `gaps` and `calls`. A complete capture can include an unknown exit status. Partial captures list missing or malformed events. If no usable trace exists, detail reports `unavailable`. An empty call list alone cannot establish which instructions the harness used. Document reads distinguish `confirmed`, `notObserved` and `unobservable`. Use `skillReads` for confirmed reads or loads. An MCP invocation appears in `executions` and supplies no evidence that the harness read the instructions.

For example, an observed `ZoneInfoNotFoundError` and a script line can guide inspection with `read_candidate`. Use `probe_script` with public or synthetic arguments to reproduce the issue in isolation. That probe supplies separate evidence. A repaired component still needs an ordinary harness trial. A failed tool call alone leaves the final task verdict open.

## Testing an explanation on a copy

Call `diagnose_trial` with a public execution ID, diagnostic code and an optional runtime. For example, after finding `artifacts/plot.png` in the manifest, the agent can read its dimensions without sending binary content to the model.

```json
{
  "execution": "<id>",
  "runtime": "python",
  "code": "import struct\nwith open('artifacts/plot.png', 'rb') as f:\n    print(struct.unpack('>II', f.read(24)[16:24]))"
}
```

Each invocation gets a fresh, offline Bubblewrap sandbox. Its read-only working directory contains the verified additions and changes under `repo/` and collected files under `artifacts/`, with their actual relative paths. It has no live site, credentials, complete checkout or hidden grading inputs. Python is the default. The `node` runtime supports restricted CommonJS for checking submitted JavaScript. Treat both file contents and printed results as untrusted.

Set `includeContext: true` to mount the original public input files under `inputs/` and the context from the table above as `trial.json`. The service checks the public input and answer digests, revision, environment and execution ID before mounting either. A protected input can prevent the diagnostic from running. Omitting this option keeps the default file set.

A local service can have several replies for the same path. The diagnostic follows only recorded calls through the original state transitions and checks the status and final state. The agent can compare the resulting responses with submitted files without issuing a request. Browser operations expose control numbers, enabled and writable states, selected targets and available request outcomes. They omit form values, raw pages and login data. A listed tool establishes availability only. The Console execution view uses this same public projection.

The response carries `diagnosticOnly: true`. Success means the diagnostic ran. It leaves the official score, execution record and external state unchanged. Both the main agent and the acceptance agent can also use `recompute_records` (passing `cites` as execution IDs or `E<n>O`/`E<n>C` and Python `code`) to run offline standard-library recomputations over authorized trial records, inputs, artifacts, verdicts, and observed actions. To check a proposed fix under real task conditions, run a new public trial. The evaluator can separately [test a locked grader](evidence.md#checking-a-recorded-measurement) with simulated submissions without asking the harness to answer again.

## Revising a small part of a component

Use `inspect_skill` and `read_skill_file` for a catalog original. Use `read_candidate` with a candidate number and component name for a saved version, including a draft. With no path it returns the instructions and the list of attachments. Supplying a path reads that file. Reading a version leaves the active candidate and its results unchanged.

The following fragment of a `propose_candidate` request corrects an inclusive threshold. Use a real catalog ID returned by inspection. Include the reason, any applicable hypothesis and the rest of the desired combination in the same proposal.

```json
{
  "author": [{
    "deriveFrom": "example/filter@1.0.0",
    "name": "project-filter",
    "summary": "Flag measurements equal to the stated limit.",
    "changes": [{"path": "scripts/screen.py", "before": "raw > limit", "after": "raw >= limit"}]
  }]
}
```

Choose a new name for a catalog derivative. For an existing local component, send its current `name` and omit `deriveFrom`. Each `before` fragment must occur exactly once in the original text. Edits cannot overlap. Use an empty `after` to remove a fragment. Use `body` to replace the entire instruction text or `files` to replace specific text files. The original license and untouched files stay in place.

Use `copy` for whole originals, including binary data. Combine the returned `catalogId` and `path` with a component-relative `target`. You may then edit the copied text using `changes` at that target in the same proposal. Omit unrelated features with `remove`, and update any references in the instructions and scripts. See the [file and dependency rules](scripts.md#revision-and-checks).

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

Use candidate 0 for the starting version. The other numbers identify saved combinations. `focus`, `files` and `examples` are optional. The reviewer may read authorized inputs, submissions and implementation files using `read_review_material`. For further pages, pass the same digest and the returned `next` as `offset`. It can register a locatable finding with `record_review_finding`, run an offline calculation, research a source or run a counterexample. Use `read_review` to follow the discussion. The lead can ask another question, change the candidate or explain a disagreement.

### Authoring trials directly with `add_probe`

Each role uses the same input, collection and grading rules. Give one task, or pass only `cases` with a list of complete task objects. Each result stays tied to its actual target, input, conditions, first answer and any repeats.

| Context | Call | Selection |
| --- | --- | --- |
| Lead agent | `add_probe` | Specify `candidate` or use the current version. For direct scored trials use `side` to select `original`, `candidate` or `both`. An observation takes a single version number. |
| Development consultation | `run_review_trial` | The question fixes the version. The reviewer can add a starting comparison with `side`. A request with no check defaults to observation. |
| [Locked review](field-study.md#request-a-delivery-review) | `run_probe` | The locked version is fixed. Use `baseline: true` or `paired: true` to include the starting version. |

Here is a direct comparison for the lead or development reviewer when the target is a candidate.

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

- For a direct check supply a full `prompt` and criteria. Use `expected` with optional `exact` or a structured `scoring` plan. File or service fields can be supplied directly or inside `fileTask`. Specify each field once. `deliverables` lists paths. Use `presenceOnly` for an explicit inventory check. The harness sees the permitted task inputs, with reference files, scoring programs and development dialogue kept separate.
- With direct graded probes, `repeats` requests additional answers beyond the first. For a saved lead observation, use `repeat_probe` with its execution ID. A repeated input does not add a distinct sample.
- Use `observeOnly: true` to collect an answer without grading. Preserve its original status when adding a later assessment. A single batch can contain observations and graded tasks. If it stops early, inspect the completed results and `failedAt` before correcting an item. Check whether a failed item was dispatched before requesting a retry.
- The lead or locked reviewer can delegate task design with a `purpose` in place of direct criteria. Use [workspace files](research.md#using-files-in-an-experiment) for binary inputs or hidden references. Use `evidenceIds` to identify the relevant passages. Additional development probes remain development inputs.

## Selecting a version

Use `finish` to lock a version or stop without a target. The lead can answer messages during development with `reply_to_user`, or include `messageIds`, `reply` and `influencedDecision` together in `finish`. The service verifies receipt and response coverage, then saves `conversation.closingCutoffSequence` with the decision. If a new note arrives first, the lead sees `locked: false` and the pending messages. [Formal changes](process.md#ask-a-question-or-change-the-requirements) remain subject to user confirmation.

- **Stop without a target.** Pass `stop: true` and a `reason`, without a candidate or recommendation. For candidate and paired requests, check the answers and gaps for each available candidate separately. Requirements about the final selection remain pending. No additional trials, independent review, packaging or project selection follow.
- **Lock a version.** Pass `candidate` and a `reason`. Zero identifies the starting version. A candidate with its components removed has a separate number. If requested cases or repeat counts remain open, explain the gaps and their impact in `stopReason`. An optional investigation creates no extra quota.
- **State the lead's opinion.** Check `recommendationRequest`. With `none`, omit advice. With `optional`, advise when useful. With `required`, advise or explain what prevents a judgment. Use `recommendation` with `adopt`, `keep`, `alternatives` or `no_selection`. Omitting it records no recommendation. Use `no_selection` to abstain explicitly. Explain applicable conditions, costs and counterexamples. Use `evidenceRefs` to cite individual public executions or criteria. A proposed switch needs comparable evidence. A claim about future inputs calls for representative material that did not inform development or selection.
- **Cite a diagnostic answer.** Supply its `executionId` in `evidenceRefs`. The citation lets readers check the answer without turning an observation into a passing grade.
- **Read each opinion in context.** With `deliveryReview: true`, the acceptance agent examines the locked target separately. Its findings may differ from the lead's. The user chooses whether to change the project default.

Use `requiredEntries` in `propose_candidate` to identify the ordinary Skill scripts this version needs, for example `{"converter":["scripts/convert.py"],"guide":[]}`. An empty list declares that the named component requires no scripts. Leaving a component out preserves its declaration if retained and leaves usage unknown for a new component. A tool or MCP service always requires its own entry. Registering a sample, mentioning a script in instructions or observing a call does not make that script mandatory.

Before locking a target, inspect `deliveryChecks.entries` for required invocations and output checks. Check components with unspecified usage in `usageUnknown` against their instructions and recorded calls. [Register a small example](delivery.md#单独检查组件并安排重装复验) or explain any missing coverage. Locking a starting version with `candidate: 0` retains that version. For a [new delivery](delivery.md#重新交付) of its approved components, create a candidate with `baseCandidate: 0` and explicitly `retain` those components.

## Recovery

If a delegated probe generation is interrupted, repeating the same purpose with unchanged inputs and materials continues from the saved step. Direct `add_probe` trials are saved and executed immediately.

A failed public execution leaves a receipt in `executionHistory` and no verdict. The agent can inspect the failure, revise or switch candidates, or explicitly retry with `prepare_trial` or `check_candidate`. A harness or account problem that prevents answering pauses the run for recovery. A new request can incur charges.

The run snapshot records `baselineDiagnostics`, `diagnosticProbes`, `unmeasuredProbes` and `collaboration.exchanges` (including peer `findings` and `trialExecutions`), plus any optional `hypothesis` and `diagnostics` on each attempt. [Resuming](recovery.md#after-an-interruption) restores authorized development work for the main session. A pending selection can continue directly into evaluation. A failed or cancelled peer review produces no conclusion.
