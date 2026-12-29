# Independent review and field study

An acceptance agent can answer a question during development or give the user an independent opinion on a locked version. Both roles can inspect authorized originals, test a counterexample and explain disagreements. The [offline study](#offline-command) is a separate exercise using supplied records.

## Request a delivery review

Set `deliveryReview: true` or use `--delivery-review` to commission a review, including for a fixed bundle with `reuseSkill: true`. Once a target is locked, the reviewer starts with a fresh context containing the request, target, authorized evidence, known counterexamples and unresolved disputes. `read_development_dialogue` opens an indexed exchange under current permissions. A development consultation through [`request_review`](diagnosis.md#peer-review-and-direct-trial-probes) leaves this separate commission outstanding. Stopping without a target ends development without starting a review.

A fixed bundle has no main development agent. To require advice on that bundle, set both `recommendationRequest: "required"` and `deliveryReview: true`. The reviewer can give an action for `reuse` or `replacement`, including `defer` with a reason when a judgment would be premature. Optional advice does not start a review. A new fixed run does not inherit a previous `required` setting. In the report, `recommendationAuthor` identifies the commissioned role (`planner` or `reviewer`) when advice is in scope and a respondent is available. Read `opinions` for what each author actually said.

A component contrast (`variant` or `omitSkill`) replays the specified scope. It accepts neither a commissioned independent review nor a requirement to provide advice. Use a fixed-bundle review to request a separate opinion.

The reviewer starts with the current interpretation of the request when available. To check the lead’s reasoning, call `read_development_dialogue` without arguments and use the returned index.

- Pass `selectionId` as `id` to read the lead’s reasons for locking the target, any advice, evidence references and the explanation for stopping further trials (`authorNote`). Use the opinion ID in `rebuts` to challenge a specific claim.
- Pass an `interpretationVersion` from `interpretationVersions` to read that version of the requirements and any explanation for the change.
- Pass an exchange ID as `id` to read a development discussion. If `replyMissing` is true, registered findings and execution references can still be available.

Each lookup checks current permissions. When citing an original with `sourceRunId`, use a source run that contains the cited object.

Use `acceptance_state` to see the commission, current evidence, comparisons, calculations and returned drafts. Check `commissionProgress` alongside the original request. A reviewer can answer directly, inspect existing submissions or gather more evidence.

| Review task | Tool and scope |
| --- | --- |
| Read a sealed submission | `inspect_records` with `cites` and optional `sections`, or `comparison` with optional `conditionIds`. Check inputs, outputs, actions, criteria and references. |
| Investigate an explanation | `recompute_records` runs offline Python on selected records. Use `read_calculation` for saved work, `check_evaluation_controls` for the grader and `probe_script` for a Python or Node.js entry. |
| Trace sources | `inspect_component`, `inspect_citation`, `inspect_research` and [authorized research](research.md#independent-acceptance-research) let the reviewer check a claim or find further sources. |
| Try a new input | `run_probe` takes a single task or a `cases` array. Choose `observeOnly: true` to collect an answer without grading, give [criteria](scoring.md#choose-how-to-grade) for a direct check, or provide a purpose to delegate design. |
| Compare or repeat | `compare_probe` adds a missing starting answer to a candidate case. `repeat_probe` requests a cumulative number of extra answers on that input. `paired: true` repeats both sides. |
| Record what was found | Use `record_assessment` or `submit_assessment.results` for individual conditions, then [report](#report-and-feedback) the findings, limits and disagreements to the user. |

The same [trial rules](diagnosis.md#authoring-trials-directly-with-add_probe) apply to input files, service state, criteria and receipts. The independent reviewer tests the locked target. Set `baseline: true` or `paired: true` for a comparison with the starting version. A repeat, a recovered submission or an extra baseline answer adds no new input. An independent conversation alone cannot establish that the input was unseen.

If the user supplied a `dailyRequest`, check `coverage.daily` for the exact wording on each side. A longer development example may exercise the same operation with additional hints. Explain the scope of any gap, and use the original wording with fresh authorized material when further evidence would help.

For a proposed everyday scenario, use `source: "goal"` only when the user gave the wording explicitly. The service checks the quotation. Other proposals remain agent-authored, even when the same words appear in the goal. A separate `dailyRequest` supplied by the user retains its original attribution.

Use `inspect_records` to request the relevant sections of a submission. The reviewer can inspect the grading criteria and reference directly. File reuse and previous executions help explain the scope of the results. The reviewer cites the original evidence and explains which differences matter for the requirement. For a scripted check, `check.scripts` records the criterion and any actual control outcomes. A new user input alone cannot establish what a custom program verified. Inspect the relevant submission or perform an independent calculation when needed.

### Review a repository submission

Use `inspect_records` to see the component tools offered during that execution in `input.components`. Where recorded, the view includes guest instructions and hints for offered built-in tools. Extension tools appear by name only. If tool metadata is missing, availability is unknown.

Both `inspect_records` and `recompute_records` expose verified component observations under `actions.observedEnvironment`. The reviewer can inspect actual calls, public operation facts, neutral readings, component verdicts, checker counts, and metrics directly.

A repository entry in a new review can include `repository.commit` for the starting commit, the two tree digests and `repository.changes`. Each change names its relative path and kind. Additions and modifications carry the final mode, byte count, SHA-256 and available UTF-8 text. Binary entries carry metadata only. A deletion has no file body. A `withheld` marker means the corresponding content or change set could not be shown. The review never opens the source repository. Existing reports retain their original evidence.

Treat submitted code as untrusted data. A change to a test can warrant inspection. The final bytes alone cannot identify which assertions were removed. Compare behavior against an independent check when available, and describe any remaining uncertainty. A passing check establishes only what that check covered.

### Observe a new synthetic input without an answer key

When more than one answer could work, the reviewer can use `run_probe` to see what the locked version would do. For example, the following request supplies two valid choices.

```json
{
  "observeOnly": true,
  "purpose": "Check whether the assistant preserves the offered names.",
  "prompt": "Pick either of the two available slots and write its exact name in slot.txt.",
  "inputs": { "options.txt": "North AM\nSouth PM" },
  "deliverables": ["slot.txt"],
  "baseline": false
}
```

Use fresh synthetic material. Supply UTF-8 attachments in `inputs` and any local service routes and responses in `service`. Omit grading rules, including `presenceOnly`, reference files and route checks. An empty `outputs` map supplies no reference.

An observation runs the answering model and skips the answer writer, case reviewer and grader. A sealed answer is marked `observed` in the probe result and carries `observeOnly` in the evidence list. A missing receipt is unmeasured. Retrying the same materials on the same version reuses that trial. Use `compare_probe` for the other version and `repeat_probe` for fresh repetitions on the selected version. Repetitions have separate receipts. A later selection does not automatically rerun the observation.

Use the cited input, answer and observed actions to explain what happened. A reviewer may check the chosen name or the service responses with `recompute_records`. Such an observation can inform a signed opinion. It earns no automatic pass or gain.

To evaluate a saved observation or a graded answer, call `attach_criterion` with a `reason` and a new [scoring plan](scoring.md#interpret-a-result). Choose `execution` to check one answer or `comparison` to check the first answers and repeats together. See `check.assessments` for later judgments. The original criterion, grades and receipts remain available.

### Investigate an earlier public observation

`acceptance_state.publicObservations.entries` lists each ungraded public observation from the main agent in this requirement revision. Call `acceptance_state` with `publicObservation` set to one of the listed numbers. A recorded attempt can lack a complete submission. Reading the answer requires a matching version, execution receipt and verified workspace.

An observation can suggest another test. It carries no score or permission. Its input remains part of the development record.

### Documenting repeated inputs and material reuse

Compare the recorded input, version, starting state, exposure history and execution receipts. Earlier use during development, feedback or selection matters even if the task now has a different label. Check `fileReuse` for shared material. Matching attachment bytes can reveal reuse across filenames. A changed digest alone cannot establish a new business scenario.

Inspect `coverage.measured`, `pairedCases`, `reusedFiles` and `exceptions`. One new candidate answer can reveal a failure. To identify a gain or regression, compare both versions under matching conditions. Reviewers should explain the relevance of the inputs to the intended use.

### Comparing file deliveries without an answer key

Compare the verified first submissions, the files actually received and the service or browser actions. A file can be present and still lack a content check. A reviewer can use a separate calculation on the original bytes, record the observation and explain why it matters. A judgment about an unchecked file leaves the automatic result unchanged. A missing submission or a different initial state limits the comparison.

A recorded `durationMs` includes execution and collection. Use `timeSource` to distinguish a fresh measurement (`measured`) from an earlier submission (`reused`). One answer time cannot isolate script performance.

For verified submissions `inspect_records` and `recompute_records` can show `actions.observedTools`. An entry such as `program: "python3"` identifies a command category. Only a matching execution in the answer and an installed component can identify a specific `component` and `entry`. A successful call alone says nothing about correctness or contribution. The reviewer receives no raw commands, arguments, output, error text, absolute paths or lists of unread files from this view.

`observedMs` measures the gap between the adapter receiving start and end events. It can include waiting, overlap or buffering. Zero means both events arrived in the same millisecond. Missing intervals are unknown. Do not add these intervals or report them as solver CPU time. `capture` describes adapter coverage. Even a complete event stream can omit work internal to a tool. A missing start, for example on an OpenCode call with only a result event, leaves the duration unknown. A reused answer or a missing event stream may retain explicitly attributed calls from the saved answer (`basis: "answer"`) without a fresh measurement. Timing and diagnostics never count as a business action.

For service calls, browser observations, managed operations or rejected attempts, inspect `actions` and any `check.assessments`. Compare the original judgment with the [additional service check](service-rules.md) and note any gaps in the recorded actions.

### Compare locked scripts on the same files

Use `probe_script` in development for a saved candidate or in independent review for an eligible locked entry. In the latter role, `acceptance_state.scriptProbes.entries` lists available Python and Node.js entries. Use `run_probe` to obtain a full answer from the answering model.

Choose a listed `component` and `path`. To check how both scripts handle files from an existing public trial, select a citation in `scriptProbes.publicInputs` and send it as `publicInput`. The tool copies only the verified, visible input files. Optional `argv` specifies script arguments. The visible delivery paths are the default `outputs`. For daily requests with hidden collection paths, specify the files to collect according to the script interface. The public file list excludes repeated, unverified, archived, binary, service and registered environment cases. This shortcut supplies neither the prompt nor an earlier answer to the script.

Alternatively, supply Python `code` to generate inputs. Both forms accept an optional per-item `timeout` in seconds. Choose the smallest set of synthetic inputs that can distinguish the suspected behavior. For a script that reads lines from standard input, a generator could vary the length or order of the lines.

```python
import json
rows = ["b", "a", "b"]
print(json.dumps([
    dict(name="original order", stdin="\n".join(rows)),
    dict(name="sorted", stdin="\n".join(sorted(rows))),
]))
```

Each item may specify a unique `name`, an array of arguments `argv`, text `stdin`, a mapping of relative filenames to read-only text `inputs`, an array of text file paths to collect in `outputs`, and its own `timeout`. Fractional seconds are valid. The generator runs offline with the standard library and receives no submissions, services, reference data or workspace files. Keep evaluators and prior answers out of the generator. The whole input list must pass validation before the first run. Each item runs separately using the same isolation and dependency checks as the author's script probe. Existing analysis resource settings and review cancellation still apply.

A successful diagnosis includes ready-to-use arguments in `actions.read`. If both versions have the same entry name and path, `actions.replayOther` offers the complete call for the other version. The reviewer checks the interfaces first and decides whether to run it. A replay pairs each observation with its exact source. The comparison lists completion, timeout, error or missing observation, duration and the observed time limit. It compares only the requested text files and leaves incomplete pairs unknown. Extra files are counted separately. Equal bytes alone do not establish correctness. Two different files can both be valid answers.

For a comparison with a previous installation, `scriptProbes.originalEntries` lists available starting scripts separately from the candidate. Run one script, then submit the other target with its `component`, `path`, `side` (`original` or `candidate`) and the first batch number as `replay`. This starts new isolated processes on the exact saved inputs with the same arguments, requested outputs and timeouts. It never reruns the generator. It requires a compatible command interface. Different commands need separate batches. Inspect both outputs for correctness before comparing speed. This does not establish that either model used its script in a full run.

The first response summarizes timings, exit status when available and collected filenames. `timing.durationMs` includes sandbox startup. A local timeout ends that item. The private record keeps permitted output captured before the deadline and excludes unfinished files. A script error or timeout does not decide feasibility or score a submission. A review interruption leaves the completed prefix available in that review. Find the batch in `acceptance_state.scriptProbes.batches` and pass `{"read":1,"item":2}` to inspect one invocation, or omit `item` to read the batch. Indices start at one. A null result indicates no completed observation. These reads never execute the script again. Inputs generated during review, collected text and batch identifiers stay private. The diagnostic leaves the recorded grade and locked version unchanged.

### Retry a diagnostic tool

After a failed `probe_script`, `recompute_records` or `read_calculation` call, the independent reviewer can check `acceptance_state.toolDiagnostics`. It groups failures in the same review by tool, stage and reason, including saved failures after a restart. Each entry includes the number of occurrences, the index of the latest failure and a retry hint. The index counts failures in recording order. Use the corresponding tool's own directory for batch and calculation numbers.

For example, `generate` with `timeout` means the input generator reached its limit. A timeout of the locked component appears in its batch results instead. A saved calculation remains available under its usual read permissions even if the calculation failed. Reading it again creates no new failure. These diagnostics do not open grades, issue proofs, or change the assessment.

The private audit links these codes to host activity IDs and timestamps. It stores no request or error text, citations, filenames, code or output. The activity label adds only the failed stage. Console and the author receive no diagnostic history. A missing entry gives no information about the cause of an earlier interruption.

### File access during independent calculation

Three separate observations matter when `recompute_records` receives an answer.

1. `calculationIds` means the answer was supplied to a completed, current calculation with nonempty output. A script that only prints a constant can meet this condition.
2. `fileReads` records file values fetched through the instrumented Python dictionaries, separately for each `cite`, `inputs` and `artifacts`. Successful access to a path counts once. Examining only names, membership or length does not count. A bulk copy or JSON serialization can fetch every value without checking any of them. A missing record means unknown. `read_calculation` returns `null` for missing telemetry. An empty list of paths means no retrieval was observed in that group.
3. The reviewer still has to judge what the calculation demonstrates. A fetch has no independent authority to validate an answer, approve a score change, recommend a version or allow an operation.

The input and artifact mappings are Python `dict` subclasses. String and byte values retain their ordinary types. Subscript access, `get`, and iteration over `items()` and `values()` are supported. JSON serialization of bytes needs the usual caller-supplied conversion. Code requiring exact built-in mapping or view types may behave differently. Some native operations can bypass tracking. The record comes from the same interpreter as the calculation, so it cannot attest to the behavior of adversarial code.

Use `read_calculation` for the code, output, errors and recorded file accesses under the current permissions. Compare each calculation with the cited submission, including any missing or uncollected files. A file read, a line of output or a quoted passage documents what was available. The reviewer explains the relevance and limits of that evidence. A binary file without a content check stays unverified by the grader even when the reviewer gives an opinion on its contents.

### Diagnose a file scoring script

Construct positive and negative submissions for [`check_evaluation_controls`](scoring.md#check-an-existing-measurement). For example, if the user allows JSON keys in any order but requires an exact count, try one file with reordered keys and another with an incorrect count. Check which criterion responds to each change.

Use `recompute_records` to calculate the expected count independently from the inputs. Keep the original grade and describe any discrepancy with the submitted report.

### Recording grading disagreements

Use `submit_assessment.disputes` to challenge a grade. For example, `{"cite":"E1C","criterion":"terms","reason":"The source permits both translations."}` concerns one criterion on one answer.

- Use the `cite` for the affected side and attempt. Cite each affected answer when the same issue recurs.
- Give the actual `criterion` ID from `check.findings` in `inspect_records`. Omit `criterion` for the whole answer. An ID such as `@result` can name a custom criterion.
- Explain the discrepancy against the user's requirement in `reason`.

The disagreement stays alongside the original result.

Check `acceptance.field.report.disputes`, the JSON delivery report, CLI `show` or Console for authorized details and limitations. The recorded `scope` distinguishes `answer` from `criterion` even when details are withheld. A disputed criterion can prevent confirmation of a pass that depends on it. Other findings, including independently established failures, remain usable. A concern about ungraded content leaves existing grades intact. A dispute about a repeat affects that attempt.

A whole-answer objection leaves independently verified criteria available, even when there is only one criterion. A condition needs evidence from the check that measures it. A matching title alone is insufficient. The service checks the first answers and all repeats for inconsistent grades on the same observed facts. Different answers can legitimately earn different grades.

### Report and feedback

The reviewer can submit a direct reply in `submit_assessment.text` or use `findings` for distinct judgments. Record unresolved issues in `limitations` and use `stopReason` to explain any incomplete checks. The reviewer can include a `question` for the user. The review closes with the available findings and does not wait for a reply.

For example, `repeat_probe` with `{"comparison":2,"total":2,"paired":true,"reason":"Check whether both versions preserve leading zeros."}` requests two extra answers per side. Inspect each attempt separately before making a stability claim. Reference calculations and actions when they help explain a difference.

In `submit_assessment.findings[].evidence`, cite a whole answer with `"E1C"` or a single finding with `{"cite":"E1C","criterion":"terms"}`. These forms may be combined. The service checks the case, version, side, execution and grading version behind each citation. Use `originalRefs` for other sources such as plans or components. For example, the reviewer can recommend checking totals while leaving replacement undecided.

```json
{
  "findings": [
    {"area":"batch","assessment":"meets","text":"Both files meet the handoff requirements.","evidence":["E1C","E2C"]},
    {"area":"reuse","action":"trial","condition":"Verify totals before importing.","text":"Check each total before importing.","evidence":["E1C","E2C"]},
    {"area":"replacement","action":"defer","text":"No matched baseline was measured.","evidence":["E1C","E2C"]}
  ],
  "limitations": ["Only these two inputs were examined."],
  "disputes": []
}
```

- Use `area: "batch"` for work already received. Its optional `assessment` of `meets`, `violates` or `undetermined` is the reviewer's view of the whole submission. It leaves recorded grades, pass counts and independent coverage unchanged.
- Use `area: "reuse"` for future work. An optional `action` can be `trial`, `use` or `avoid`. Describe the conditions in `condition`.
- Use `area: "replacement"` for a version change. Actions are `replace`, `retain` or `split`. Explain comparable results, regressions and costs. Advice about a different workload may point in another direction.
- Omit the action or choose `defer` for reuse or replacement when a decision would be premature. An `area: "permission"` note records context and takes no action. Only the applicable operation checks can grant access.

Each finding can identify its `target` and carry references, an optional stable `id`, a correction to that author's earlier opinion (`supersedes`) or an objection to another opinion (`rebuts`). Inspect the original statement, related failures and disputed checks together. The user decides whether to change the project selection.

Read current `limitations` and permissions separately from business advice. The ZIP manifest and README retain stable installation facts.

A review grants no operational permissions. [Interaction coverage](interaction-evidence.md) is limited to recorded observations. When the service reconstructs a local response from the locked state and actual calls, it verifies recorded page hashes. It cannot establish whether a model read that response or an external account changed. The report shows where the reviewer disagrees with the lead agent or the automatic grader.

## Offline command

The following commands operate on the standalone [controlled examples](../../customization/analysis/field-scenarios/README.md). Their input schema and advice validation apply only to that offline exercise. Use Node.js 26 to read the resulting records.

## Reproduce a review

Start with the directory produced by both example scripts. Each invocation reads its arguments and writes JSON to stdout. It does not install components, start models, resolve file references or change the input files.

```bash
dir="$work/scenarios"
tool=customization/src/field/cli.ts
node "$tool" brief "$dir/bound.json" "$dir/strict.json" > "$work/brief.json"
node "$tool" inspect "$dir/bound.json" "$dir/strict.json" > "$work/report.json"
node "$tool" review "$dir/bound.json" "$dir/strict.json" "$work/advice.json"
```

The first command produces the reviewer's summary. The second includes private references and the facts used or excluded from each finding. Supply your own advice for the third command, using this shape and replacing the placeholders with the values in your brief.

```json
{
  "revision": "<revision from brief>",
  "use": "Try this build in the read-only test account.",
  "findings": [
    { "text": "One trial lacks a record of rejected requests.", "evidence": ["<observation id>"] }
  ],
  "limitations": ["The trials are synthetic and do not cover future orders."]
}
```

All modes accept additional files containing arrays of events after their required arguments. Replay a prefix to recover an earlier view. A stale or wrongly cited recommendation is withheld. The report retains contrary observations, missing trials and missing comparisons even when the reviewer ignored them. `current` only establishes that the revision and citations are current. `referenced` also requires a cited finding. Neither verifies the meaning of the text or authorizes an action.

## Bind evidence to a question

The [data types](../../customization/src/field/study.ts) define the input. Use only trusted records. The host must bind the request to its actual version, specify the original population where known, identify the artifact, check execution conditions, record failures and interruptions, assign disclosure history and verify who may inspect or correct evidence. A JSON file is not proof of any of those properties.

- Give each attempt an immutable ID. Keep repeat attempts visible and reuse the same scenario ID for the same business input and initial state. A pair key is valid only if inputs, environment, account, measurement conditions and starting state match. Only one observation of each side with that key can form a comparison. Individual fixes and regressions remain visible even if both sides fail overall.
- List the methods that can answer each question. `contextOnly: true` retains a diagnostic as evidence without counting it against the request. If a question has no applicable observation it is unknown. Contradictory positive and negative findings for the same question remain in conflict. A demonstrated failure of a required condition settles that conjunction even when another question is unresolved. No number of attempts establishes generalization.
- The scope may list expected scenarios. Missing ones stay separate from inconclusive attempts. An omitted population describes only what ran. Held-out labels rely on a trustworthy recorder. A prior development appearance disqualifies a later claim of novelty. Record disclosure explicitly with `expose` when results informed a later selection. The lab cannot detect a paraphrased duplicate or reconstruct exposure that was never recorded.
- `inspect` appends a finding to a saved trial, optionally replacing one earlier observation on the same question with a reason. `withdraw` disables a method for one question across all affected versions after a counterexample. Preserve the original events in both cases. A new observation in scope invalidates older advice even if the reviewer did not cite it.
- For an independent agent, [desk](../../customization/src/field/desk.ts) supplies local aliases such as `E1`. Keep its resolver with the original request. The host binds the submitted aliases to that revision and checks them against the current report. To inspect original bytes, the trusted host must supply a scoped reader and the recording must include their SHA-256. The host must decide which fields can be returned. Never pass unchecked model paths to a filesystem reader.

No projection is a security boundary. Record descriptions can contain private or untrusted material. Keep these files separate from the development agent, user uploads and active service stores. The command operates only on supplied records. It cannot collect evidence from production systems, grant permissions, certify evaluators or decide which build should be used.

## Tests

From a temporary directory outside the checkout run `node --test "$repo/customization/test/field-study.test.ts"` with `repo` set to the checkout path. The [example instructions](../../customization/analysis/field-scenarios/README.md) include independent software, browser and simulation controls.
