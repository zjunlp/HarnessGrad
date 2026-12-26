# Independent review and field study

Use this experiment to ask which results can be used today, under what conditions the work can be repeated, and whether the evidence supports switching versions. There are two entry points.

## Request a delivery review

Request a single-pass delivery-version independent review with `deliveryReview: true` or `--delivery-review` (including on fixed reused bundles with `reuseSkill: true`). After the target is locked, the acceptance agent runs once in a fresh independent context bound to that target and reports directly to the user. Initial `scope` includes the goal, authorized development materials, `knownCounterexamples`, `unresolvedDisputes`, and a lazy `developmentDialogueCount`/`developmentDialogueIndex` (without pre-stuffing development dialogue prose or persuasive author narratives). The reviewer reads authorized development collaboration dialogues on demand via `read_development_dialogue` (live-gated by current permissions) and explicitly shared user-verification originals via `read_shared_material`. Isolated `user_only` verification runs separately and its results go strictly to the user.

1. The reviewer reads the request, known counterexamples, unresolved disputes, and authorized evidence, chooses what to check, and can report uncertainty or disagreement directly. Use `add_conditions` and `plan_cases` only when formal commitments need a plan; otherwise author and run single or batch tests directly with `run_probe` (`prompt`, optional `expected`/`exact`/`match`/`scoring`/`outputs`/`evaluators`/`inputs`/`deliverables`/`reply`/`service`, `provenance`, `conditions`, `doubts`, `baseline`/`paired`, `repeats`, `observeOnly`, or `cases: [...]`). Use `compare_probe` to add a starting-version comparison, `repeat_probe` for stability repeats, `attach_criterion` to attach post-hoc criteria atomically across an `observeOnly` row and all of its recorded `repetitions` (`priorBlind: false`), and `acceptance_state` to inspect current evidence and calculations. Describe any gaps and their impact.
2. The service executes user-supplied fixed file checks, exact answers and scoring programs after integrity and input checks. The reviewer can inspect the attached records and test new cases. A measured case can support a limited recommendation even if other cases lack evidence.
3. The reviewer uses `inspect_records` for input, output, observed actions, grading or reference material (passing `cites` + optional `sections`, or `comparison` + optional `conditionIds`). The server verifies each saved submission before disclosing it. The independent Python tool `recompute_records` (and `read_calculation` to revisit saved calculations) works on selected submissions in a fresh networkless sandbox without changing recorded scores. The reviewer can also inspect delivered components/sources (`inspect_component`, `inspect_citation`, `inspect_research`), test locked Python scripts (`probe_locked_script`), diagnose frozen graders (`probe_criterion`, `check_evaluation_controls`), and run authorized public research/discovery (or `run_public_research` in mixed-permission runs). Any disagreement with recorded grades is submitted directly in `submit_assessment.disputes`, preserving original verdicts and adding explicit limitations without triggering automatic arbitration or rework.
4. The reviewer can request a new trial (`run_probe`), add a missing baseline (`compare_probe`), or repeat an existing input (`repeat_probe`). Repeats are kept in order and do not count as new independent examples. The service records observable failures and missing results even when a recommendation omits them. A previously unseen input does not establish that its task family is new. For a matched comparison, `evidence.changes` lists the named checks on each input. A single task can contain both a repair and a regression even when neither answer passed as a whole. An unmeasured control is distinct from a deliberate single-version trial.
5. Console shows a recommendation tied to specific answers and a limited scope of use. Wording and business tradeoffs are the reviewer's responsibility. The server checks that each cited answer exists, belongs to this run and matches the assessed version. Reading a source or matching a file does not prove a correct interpretation. The ZIP carries only stable installation facts; scores, advice, and limitations are delivered separately in the report. A failed replay of the delivered version immediately withdraws a recommendation to adopt it and halts open ZIP release, even if a later replay succeeds.

If a revised candidate has already answered an earlier probe, use `compare_probe` to obtain a missing starting answer. Use `repeat_probe` with `paired: true` to repeat both versions. Its archived answers remain unchanged.

When the user supplies an everyday request (`dailyRequest`), check `coverage.daily` for qualifying records on each side. The reviewer can run the exact wording with fresh materials via `run_probe`; if no test under that exact wording exists at submission time, the reviewer records the coverage limitation honestly in `limitations`. Public trials, repeats and tasks reused after feedback do not establish unseen generalization on that wording.

Use `inspect_records` to request the relevant sections of a submission. The reviewer can inspect the grading criteria and reference directly. File reuse and previous executions help explain the scope of the results. The reviewer cites the original evidence and explains which differences matter for the requirement.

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

Use fresh synthetic material. Plain text tasks need only `purpose`, `prompt` and `observeOnly`. A file task uses UTF-8 `inputs` and can inherit the declared delivery paths. A simulated service supplies routes and responses in `service`. Omit `expected`, `match`, `outputs` and route checks. Tasks with a registered environment retain the existing reviewed path. Omit `observeOnly` for regular case design, verification and grading.

An observation runs the answering model and skips the answer writer, case reviewer and grader. A sealed answer is marked `observed` in the probe result and carries `observeOnly` in the evidence list. A missing receipt is unmeasured. Retrying the same materials on the same version reuses that trial. Use `compare_probe` for the other version and `repeat_probe` for fresh repetitions on the selected version. Repetitions have separate receipts. A later selection does not automatically rerun the observation.

Inspect the cited `input`, `answer` and `actions` together. Use `recompute_records` to check what was submitted against the supplied choices or recorded service responses. State the limits in the findings. A reviewer may suggest a limited trial with `area: "reuse"` and `action: "trial"` after reading the evidence. Omit `assessment` for a local observation. It cannot support a pass, an improvement count, a recommendation to adopt a version, a grade challenge or a repair request to the author.

### Investigate an earlier public observation

`acceptance_state.publicObservations.entries` lists each ungraded public observation from the main agent in this requirement revision. Call `acceptance_state` with `publicObservation` set to one of the listed numbers. A recorded attempt can lack a complete submission. Reading the answer requires a matching version, execution receipt and verified workspace.

An observation can suggest another test. It carries no score or permission. Its input remains part of the development record.

### Documenting repeated inputs and material reuse

The application preserves the grade and comparison for each trial. The `unseen` screen compares attachment bytes regardless of file names and order, preserving duplicate file counts. This records material reuse. It cannot establish whether a different task tests a new behavior.

Independent, daily, and reviewed-pair coverage (`verifiedCoverage`) is computed directly from actual sealed execution and verdict records. The reviewer may also supply private `requirementEvidence` to record explicit requirement↔evidence linkages; omitting `requirementEvidence` never erases measured execution facts. When supplying `requirementEvidence`, inspect the input and check, and the actions for a service fact. Cite a user requirement, the observed fact, the criterion when needed, how the fact tests the requirement and why its source is independent. Use `independent: false` for coverage alone. A different service response with the same attachments can test a different condition. If formatting matters, explain why and cite the applicable user requirement in `whitespaceRequirement`. None of these decisions grant public access to the input.

For a binary input, use `recompute_records` on the cited answer alone. Read the file from `records[cite]["inputs"]` and print a concrete fact about its contents. Set `source` to `binary`, `attachment` to the exact input path and `calculation` to the returned index. Quote the relevant part of `stdout` in `fact`. Explain in `basis` how it changes the task and in `provenance` why the input is independent. The reviewer can retrieve a paged result through `read_calculation`.

The host verifies delivery of the result, the file read, the sealed submission and the complete calculation before counting the claim. A file digest alone cannot establish independence. The reviewer judges whether the calculation actually demonstrates a material difference.

One verified candidate answer can establish an independent failure. Adding a matching baseline can establish a comparison without increasing the number of independent inputs. A public development pair can be comparable without being independent.

When grading a reviewer probe, the service checks earlier development and validation tasks from this project, including past attempts to select a different candidate. It records only the prior use category so later trials cannot change the original assessment. Other projects are excluded. Without this record, cross-run novelty is unknown.

Reusing all attachments rules out claiming independence from those files alone. A new service response can still qualify for the version that actually received it. A shared template accompanied by new business data can also qualify. Use `attachment` to specify the original input path when the same passage appears in multiple files. The service keeps this path private. A binary digest alone cannot establish how the input tests a requirement.

The reviewer sees the source of reuse in `fileReuse`. The Console lists affected cases without disclosing file contents or fingerprints. This check cannot establish semantic novelty, statistical independence or the absence of previously seen material in a changed attachment.

### Compare locked Python scripts on the same files

`acceptance_state.scriptProbes.entries` lists the Python entries available for the selected version. Reviews without an eligible entry omit this feature. The author uses `probe_candidate_script` to debug development candidates. The independent reviewer uses `probe_locked_script` for a private diagnostic on the locked version. Use `run_probe` to obtain a full answer from the answering model.

Choose a listed `component` and `path`. To check how both scripts handle files from an existing public trial, select a citation in `scriptProbes.publicInputs` and send it as `publicInput`. The tool copies only the verified, visible input files. Optional `argv` specifies script arguments. The visible delivery paths are the default `outputs`. For daily requests with hidden collection paths, specify the files to collect according to the script interface. The public file list excludes private, repeated, unverified, archived, binary, service and registered environment cases. This shortcut supplies neither the prompt nor an earlier answer to the script.

Alternatively, supply Python `code` to generate inputs. Both forms accept an optional per-item `timeout` in seconds. Choose the smallest set of synthetic inputs that can distinguish the suspected behavior. For a script that reads lines from standard input, a generator could vary the length or order of the lines.

```python
import json
rows = ["b", "a", "b"]
print(json.dumps([
    dict(name="original order", stdin="\n".join(rows)),
    dict(name="sorted", stdin="\n".join(sorted(rows))),
]))
```

Each item may specify a unique `name`, an array of arguments `argv`, text `stdin`, a mapping of relative filenames to read-only text `inputs`, an array of text file paths to collect in `outputs`, and its own `timeout`. Fractional seconds are valid. The generator runs offline with the standard library and receives no submissions, services, reference data or workspace files. Do not copy `user_only` samples, evaluators or answers into the generator. The whole input list must pass validation before the first run. Each item runs separately using the same isolation and dependency checks as the author's script probe. Existing analysis resource settings and review cancellation still apply.

A successful diagnosis includes ready-to-use arguments in `actions.read`. If both versions have the same entry name and path, `actions.replayOther` offers the complete call for the other version. The reviewer checks the interfaces first and decides whether to run it. A replay pairs each observation with its exact source. The comparison lists completion, timeout, error or missing observation, duration and the observed time limit. It compares only the requested text files and leaves incomplete pairs unknown. Extra files are counted separately. Equal bytes alone do not establish correctness. Two different files can both be valid answers.

For a comparison with a previous installation, `scriptProbes.originalEntries` lists available starting scripts separately from the candidate. Run one script, then submit the other target with its `component`, `path`, `side` (`original` or `candidate`) and the first batch number as `replay`. This starts new isolated processes on the exact saved inputs with the same arguments, requested outputs and timeouts. It never reruns the generator. It requires a compatible command interface. Different commands need separate batches. Inspect both outputs for correctness before comparing speed. This does not establish that either model used its script in a full run.

The first response summarizes timings, exit status when available and collected filenames. `timing.durationMs` includes sandbox startup. A local timeout ends that item and discards partial output. A script error or timeout does not decide feasibility or score a submission. A review interruption leaves the completed prefix available in that review. Find the batch in `acceptance_state.scriptProbes.batches` and pass `{"read":1,"item":2}` to inspect one invocation, or omit `item` to read the batch. Indices start at one. A null result indicates no completed observation. These reads never execute the script again. Inputs generated during review, collected text and batch identifiers stay private. The diagnosis grants no proof, grading change or return to the author.

For a verified public input, `measurements.scripts` identifies the review tool, revision, selection round, candidate (`0` for the starting version), side, entry and component digest. When recorded, `exitCode` and `truncated` distinguish a failed process from an incomplete capture. The `files` summary counts requested, collected, missing and extra files where observable. The reviewer can request files that differ from the user deliverables. A state of `unavailable` leaves collection unverified. Arguments, collection paths, raw errors and outputs stay in the review space. The observation number is local to this summary and cannot be used with `read_public_evidence`.

### Retry a diagnostic tool

After a failed `probe_locked_script`, `probe_criterion`, `recompute_records` or `read_calculation` call, the independent reviewer can check `acceptance_state.toolDiagnostics`. It groups failures in the same review by tool, stage and reason, including saved failures after a restart. Each entry includes the number of occurrences, the index of the latest failure and a retry hint. The index counts failures in recording order. Use the corresponding tool's own directory for batch and calculation numbers.

For example, `generate` with `timeout` means the input generator reached its limit. A timeout of the locked component appears in its batch results instead. A saved calculation remains available under its usual read permissions even if the calculation failed. Reading it again creates no new failure. These diagnostics do not open grades, issue proofs, or change the assessment.

The private audit links these codes to host activity IDs and timestamps. It stores no request or error text, citations, filenames, code or output. The activity label adds only the failed stage. Console and the author receive no diagnostic history. A missing entry gives no information about the cause of an earlier interruption.

### File access during independent calculation

Three separate observations matter when `recompute_records` receives an answer.

1. `calculationIds` means the answer was supplied to a completed, current calculation with nonempty output. A script that only prints a constant can meet this condition.
2. `fileReads` records file values fetched through the instrumented Python dictionaries, separately for each `cite`, `inputs` and `artifacts`. Successful access to a path counts once. Examining only names, membership or length does not count. A bulk copy or JSON serialization can fetch every value without checking any of them. A missing record means unknown. `read_calculation` returns `null` for missing telemetry. An empty list of paths means no retrieval was observed in that group.
3. The reviewer still has to judge what the calculation demonstrates. A fetch has no independent authority to validate an answer, approve a score change, recommend a version or allow an operation.

The input and artifact mappings are Python `dict` subclasses. String and byte values retain their ordinary types. Subscript access, `get`, and iteration over `items()` and `values()` are supported. JSON serialization of bytes needs the usual caller-supplied conversion. Code requiring exact built-in mapping or view types may behave differently. Some native operations can bypass tracking. The record comes from the same interpreter as the calculation, so it cannot attest to the behavior of adversarial code.

Only the private review stores paths. For binary material, `observations[].files.binary` counts inputs, submitted outputs and outputs without content criteria. Its optional `fetched` section gives the corresponding observed counts, plus `allFiles` across both text and binary files. Counts use unique paths by group and answer across successful current calculations. Unavailable observations can leave gaps. A stale or failed calculation contributes nothing.

When supplementing an absent content criterion, a positive judgment about the entire answer requires an observed value fetch for each ungraded binary output. An optional binary input may be irrelevant. The summary identifies incomplete binary coverage without forcing the reviewer to read every attachment. A negative or limited assessment can still describe a specific defect. A recommendation based on a supplemental comparison also requires the existing input and answer inspections and a calculation with file access on a side containing binary material. Stored reports from before this feature retain their original decisions.

### Diagnose a file scoring script

The reviewer can diagnose a Python criterion even when it passed. Calling `probe_criterion` with only one answer's `cite` and a `criterion` ID from `check.findings` lists the available IDs in `criteria` without running a script. The group includes only eligible items in the same invocation. Items using different parameters, modules or trace permissions stay separate even if they share source code.

Add independently written Python `code` to try variants. The generator gets the same `records[cite]` as `recompute_records` with `check` omitted. The reviewer chooses which variants to try and predicts the outcomes from the user's requirements. For example, if a JSON object must retain its values and the user permits any key order, the reviewer could use the following code for a matching submission.

```python
import json

record = records["E1C"]
path = "totals.json"
data = json.loads(record["artifacts"][path])
count = int(record["inputs"]["source.txt"])
assert data["count"] == count
print(json.dumps([
    dict(name="alternate order", expected="pass", reason="All required values are unchanged.",
         artifacts={path: json.dumps(dict(reversed(list(data.items()))))}),
    dict(name="incorrect count", expected="fail", reason="The count differs from the input.",
         artifacts={path: json.dumps(dict(data, count=count + 1))}),
]))
```

Print one nonempty JSON array. Each uniquely named entry replaces one or more declared text files already present in the submission. Deliveries must differ from the original and each other. The host keeps all other submitted data fixed. It checks the sealed answer and grading version and runs only the original script invocation with its original group of criteria, parameters and modules. Each variant runs in a fresh offline interpreter. The tool cannot use a model or replay operations. Missing required files, unverified grading, trace-dependent checks and unsupported methods produce an explanation.

A single `expected` value of `pass` or `fail` applies to the selected criterion. To predict several outcomes, provide a nonempty object keyed by any subset of the listed IDs. For example, if `count` and `label` run together, changing only a count could use `expected={"count": "fail", "label": "pass"}`. If only the count has a clear expected outcome, use `expected={"count": "fail"}`. An unknown ID or duplicate key rejects the batch.

Each variant's `results` contains the available item IDs and their actual outcomes from that one invocation. Only items with predictions include `expected`. The variant's own `actual` and optional `expected` refer to the selected item. The top-level counts retain that scope. `byCriterion` breaks down counts for each item. Definite outcomes with predictions contribute to `matches` or `mismatches`. Predictions without a definite outcome count as `unmeasured`. Items without predictions count as `observedOnly`.

A mismatch is a reason to examine the requirement and the actual answer. The expectations can themselves be wrong. Other checks, including the delivery inventory, can still reject a submission even if every item in this group passes.

Each variant starts a separate process in sequence. Use small batches within the existing Python output limits and review deadline. Failed generation, cancellation and evidence changes during a batch leave no partial batch. Completed batches survive interruptions in the same private review. Use `acceptance_state.sensitivity` to find an index and `probe_criterion({"read": 1})` to revisit the code, replacements and outcomes. `current` checks the saved record, execution, observation and grading version. A stale record is historical only. A damaged record is unavailable. These diagnostics do not create proofs, submissions, disputes or recalculations in the report. They never change a grade.

### Recording grading disagreements

Use the optional `submit_assessment.disputes` array to record any disagreement between your independent judgment and an existing automated verdict. Each entry gives:
- `cite`: an answer cited in `findings`
- `criterion`: the criterion ID from `inspect_records`'s `check.findings` (or `@result` when there are no itemized findings)
- `reason`: the concrete discrepancy against the user's requirements
- `recordOnly` (optional boolean, defaults to `true`): retains the disagreement directly alongside the original verdict

Recorded disagreements are preserved alongside the original automated verdict, with their credential-safe `cite`, `criterion`, and `reason` text surfaced in `acceptance.field.report.disputes`, JSON delivery reports (`?format=report` top-level `disputes`), CLI `show`, and Console alongside an explicit limitation noting the disputed comparisons. To re-evaluate stored answers on a completed run under a revised scoring plan, users can run `regrade` or `regrade-scoped`.

### Report and feedback

When explicitly delegated for a delivery-version independent review, the acceptance agent runs once in a fresh independent context bound to the locked target and submits its findings directly to the user.

For example, `repeat_probe` with `{"comparison":2,"total":2,"paired":true,"reason":"Check both versions for instability"}` requests two additional attempts per side, alternating which side runs first. Resending the same cumulative target reuses the completed slots. The first pair counts once, even when the control was added later. An efficiency target registered against the initial paired sample uses only that sample.

When recommending a switch, state the scope and include only comparisons that support the recommendation. Explain counterexamples outside that scope in a separate `batch` finding or a `replacement` finding with `defer`. Within scope, cite contrary or unverified repeats of the recommended side on the same input in the recommendation itself. A failed repeat remains visible even if the first answer was correct. A later successful repeat cannot turn a failed first answer into a first-attempt gain.

The report counts distinct answers requested through `inspect_records`, calls recorded by `recompute_records`, complete nonempty results still bound to the current answers, and distinct answers supplied to those results. This excludes other tools, including ad hoc calculations. A tool invocation does not establish that a reviewer read an entire result or that the calculation used each input correctly. No source code or private stdout is included in these counts.

The report also lists what each verified submission contributed. `observations[].delivered` records the sections returned as verifiable complete records to the review tool on this version of the evidence—supporting sequential reads, jump-reads, and merged byte ranges while keeping partial, truncated, or index-only reads strictly scoped to what was actually delivered (an unread remainder or truncated page cannot satisfy the receipt). `calculationIds` lists complete current calculations supplied with that submission. The file counts distinguish a declared output from an output covered by a reference or criterion. The inventory result can remain uncertain even if all files exist.

The final field tool takes `findings`, `limitations` and `disputes`. The reviewer can group several citations under the same finding and omit irrelevant areas. Multiple conditional opinions can coexist for the same version and side (`choices.reuse[]`, `choices.replacement[]`, each with natural-language `condition`), and stating facts or doubts never forces a recommendation direction (`action` optional or `defer`). Every answer/evaluation link carries stable `caseId`, `executionId`, `criteriaVersion`, and `evaluationVersion`; findings about unexecuted cases, plans, materials, components, sources, deliveries, or recomputations use `originalRefs` without fabricating execution IDs. For example, a reviewer can recommend using the present results and trying the candidate again while leaving replacement undecided.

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

- A `batch` finding can mark each cited answer as a whole with `meets`, `violates` or `undetermined`. Leave this field out when discussing one detail. The summary counts the assessed version's first submissions. An explicit positive judgment backed by a recorded pass goes into `ready`. If only a file content criterion is missing, the reviewer can supplement it after receiving the current inputs and answers or a completed calculation covering them. Such judgments count separately in `reviewed`. A failure or a negative review goes into `hold`. Remaining unmeasured cases go into `open`. Repeats and controls retain their own measurements.
- A `reuse` finding can optionally recommend `trial`, `use` or `avoid` for one version, with an optional natural-language `condition` (multiple conditional entries may coexist in `choices.reuse[]` for the same side). A bounded trial can cite both supporting evidence and counterexamples. A recorded pass can support a trial even when the reviewer is unsure whether the result can go into service. A negative review cannot support trying the version. A recommendation for use requires support from every cited submission. No baseline run is required.
- A `replacement` finding can optionally recommend `replace`, `retain` or `split` (multiple conditional entries may coexist in `choices.replacement[]`). Cite both first submissions of each matched case in this finding. You can include repeats of those cases to discuss variation. Only the first submissions establish the comparison. Both grades must be settled and each recommended version needs support. When proposing a split, explain which conditions favor each version. The reviewer decides the tradeoff even if the grades tie. A measured improvement alone cannot establish the cause.
- Omit `action` or use `defer` in a reuse or replacement finding when reporting facts, counterexamples, or open doubts without making a directional recommendation. A `permission` or `note` finding provides context only. An objection to a grade belongs in `disputes`. An outstanding dispute prevents a positive decision on the affected comparison. A comment on an ungraded inventory can accompany a supplemental judgment.

The field report stores multi-scoped `choices` (`batch`, `reuse[]`, `replacement[]`) and generates a short summary. Business recommendations (`field.report.findings`, `field.report.choices`, `field.report.selection`, and `delivery.assessment.decision`) stay separate from operational technical gates and downloads: incomplete or unverified offline technical probes constrain top-level `decision` and export/sharing permissions without rewriting valid business opinions, whereas true technical failures (failed required install/entry/reinstall checks), formal regrades overturning explicitly cited results, identical deployments on both sides, or incomplete/failed mandatory `user_only` checks in the user view selectively mark dependent opinions `invalidated` or `pending_review` without blanking clean text or clearing unrelated opinions. When a formal regrade flips an uncited repeat, the original opinion stays intact while the repeat counterexample is surfaced in `limitations`. Delivery reports (`?format=report`), run views, and the `X-HarnessGrad-Scope` download header carry projected opinions, `choices`, and unified credential-safe `limitations` (including `field.report.limitations`, valid opinion-revision limitations, and active control or regrade notices), while the ZIP manifest/README keep only stable installation facts. These updates leave measured grades and independent sample counts unchanged.

A review grants no operational permissions. [Interaction coverage](interaction-evidence.md) is limited to recorded observations. When the service reconstructs a local response from the locked state and actual calls, it verifies recorded page hashes. It cannot establish whether a model read that response or an external account changed. Disagreements between the acceptance agent and the main agent or automatic grader are retained directly in the report for the user without forcing automatic rework.

## Offline command

Run the [controlled examples](../../customization/analysis/field-scenarios/README.md) first. Node.js 26 is sufficient for reading the resulting records.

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

From the repository root run `node --test customization/test/field-study.test.ts`. The [example instructions](../../customization/analysis/field-scenarios/README.md) include independent software, browser and simulation controls.

### Comparing file deliveries without an answer key

Two first submissions can be comparable even if the user supplied no reference file. The reviewer sees which pairs lack a content check in `coverage.reviewablePairs`. An absent submission, a disputed or broken check, a different environment, or a different grading scope does not qualify. A repeat cannot stand in for either first answer.

To suggest a switch, inspect the input and the submitted files of each ungraded side, run an independent calculation for binary content, and state whether each meets or violates the request in a batch finding. Cite both first answers in one replacement finding and explain the conditions. A side that failed a required check cannot be recommended. A reviewer may defer judgment. The application can verify delivery of evidence to the reviewer, but cannot guarantee correct interpretation.

The advice counts these comparisons separately in `reviewedPairs`. A fully reviewed pair with verified independent evidence can support an everyday recommendation through `coverage.reviewedIndependentPairs`. The automatic pass, gain and `independent.paired` counts stay unchanged. The execution record and the original grades remain available. A recorded `durationMs` includes execution and artifact collection. Use `timeSource` to tell a fresh measurement (`measured`) from a reused submission (`reused`). A single answer time does not isolate script performance.

For verified submissions `inspect_records` and `recompute_records` can show `actions.observedTools`. An entry such as `program: "python3"` identifies a command category. Only a matching execution in the answer and an installed component can identify a specific `component` and `entry`. A successful call alone says nothing about correctness or contribution. The reviewer receives no raw commands, arguments, output, error text, absolute paths or lists of unread files from this view.

`observedMs` measures the gap between the adapter receiving start and end events. It can include waiting, overlap or buffering. Zero means both events arrived in the same millisecond. Missing intervals are unknown. Do not add these intervals or report them as solver CPU time. `capture` describes adapter coverage. Even a complete event stream can omit work internal to a tool. A missing start, for example on an OpenCode call with only a result event, leaves the duration unknown. A reused answer or a missing event stream may retain explicitly attributed calls from the saved answer (`basis: "answer"`) without a fresh measurement. Timing and diagnostics never count as a business action.

For a matched pair, identical submissions with identical actions must receive consistent content judgments even when the answer or tool timings differ. The reviewer can explain timing and implementation preferences in the replacement finding.

When a submission has service calls, browser observations, managed operations or rejected attempts, read `actions` before marking the whole answer `meets` or `violates`. The default `inspect_records` view includes them. If any were missed, `submit_assessment` returns the outstanding records together and leaves the decision open. Read all pages, then confirm or revise the advice and resubmit. A configured but unused service requires no extra step. The reviewer can also leave the outcome undetermined.
