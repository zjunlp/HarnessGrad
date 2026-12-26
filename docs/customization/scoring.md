# Scoring a customization

A requirement says what the user needs. A criterion states how to check one part of it. The answering harness submits text, files or both. The service can also record which tools ran. A finding records what a criterion observed on that submission. The adoption policy decides whether those findings justify choosing a version.

For example, an export can contain the correct total and omit one required record. Check the total and the set of records separately. If two equally recent source rows disagree and the user supplied no tie-break rule, keep the record check and flag the value choice for clarification. A guessed tie-break can reverse the comparison.

## Choose how to grade

For [local service tasks](file-tasks.md#local-service-operations), the host checks the recorded operations independently of the reply and files. The reserved finding `@service` records missing or forbidden successful actions. A submitted answer, a simulated grading control and a script's own log cannot establish that a service action occurred. A missing seal prevents a pass. Changing a scoring script leaves the original service observations intact.

For [Chromium tasks](browser.md), each recorded click must correspond to one backend operation in order. Looking at a page counts as an observation only. Clicking a prohibited purchase button and then cancelling the order fails the operation check even if the final state and delivered file are correct. An incomplete interaction record leaves the attempt unverified.

Leave the scoring field empty to let the task author and reviewer choose checks. A specified answer can use literal comparison when the user requires it. An open answer can use an anonymous model review. Each output file has a [built-in content comparator](file-tasks.md). In a trial with no expectation or scoring method, Console can show the answer without a grade.

A [case plan](process.md#read-the-case-plans) specifies which inputs to try and which versions should answer. A scoring plan defines how to assess one answer. To supply a scoring plan, paste or import JSON in the scoring editor for the trial or a private check. Console also offers downloadable templates. In the [CLI](cli.md), use `--scoring plan.json` for a public trial. The API accepts a `scoring` object next to `trial` or alongside `prompt` in an acceptance case. Give each case its own scoring plan. Omit the outer `exact` flag when using a plan.

When the independent evaluator authors a file task with `run_probe`, it supplies inputs and expected `outputs` directly (or attaches `scoring` post-hoc with `attach_criterion`, which verifies receipts and grades both the first observation and every recorded repeat atomically while marking them `priorBlind: false`). If the user already chose a comparator for an output path, a criterion with the same path and kind can supply its `expected` value. A JSON criterion accepts a JSON string, an object or an array. The service preserves the submission and derives a text reference for the file comparator while retaining the user's key and tolerances. Conflicting or partial expectations require explicit `outputs`. A script cannot replace an explicit user comparator.

This example asks for a JSON response containing the total and a currency. The numeric spelling can vary. The two controls test the same comparison on a correct delivery and a wrong currency.

```json
{
  "criteria": [
    {
      "id": "invoice",
      "requirement": "Return only the total and currency as JSON.",
      "kind": "json",
      "expected": "{\"total\":18,\"currency\":\"EUR\"}"
    }
  ],
  "tests": [
    {
      "name": "Equivalent number and field order",
      "output": "{\"currency\":\"EUR\",\"total\":18.00}",
      "expected": { "invoice": "pass" }
    },
    {
      "name": "Wrong currency",
      "output": "{\"total\":18,\"currency\":\"USD\"}",
      "expected": { "invoice": "fail" }
    }
  ]
}
```

Use more than one criterion to combine methods. Suppose the task asks for `totals.csv` and a short explanation in the reply. Declare the requested path in `fileTask.outputs` and put this plan alongside `fileTask`. The model reviews only the explanation for its assigned criterion. It cannot verify an unstated fact about the delivered file.

```json
{
  "criteria": [
    {
      "id": "amounts",
      "requirement": "Report one total per ID in any order.",
      "kind": "csv",
      "path": "totals.csv",
      "expected": "id,total\n001,18\n002,24",
      "key": "id",
      "absoluteTolerance": 0
    },
    {
      "id": "explanation",
      "requirement": "Explain the treatment of refunds.",
      "kind": "model",
      "expected": "The reply must explain that refunds reduce the total. Allow equivalent wording."
    }
  ]
}
```

| Method | Evidence and configuration |
| --- | --- |
| `text` | Exact characters in the answer or a declared file. Use only for literal requirements. |
| `csv`, `json` | Structured records in the answer or a declared file. Optional `key`, `absoluteTolerance` and `relativeTolerance` follow the file comparison rules. |
| `bytes` | Exact bytes of a declared binary output. Supply canonical Base64. |
| `model` | The customization model receives the task, one expectation and anonymous response text or a named text file. The judge can cite lines or flag an invalid criterion. Model calls, including controls, can incur charges. |
| `python` | Compute checks from the task input, the response and delivered files. Optional trace access includes tool kinds and statuses. See the [runnable example with an external evaluator](script-evaluation.md). |

For a file task, each model check receives the original text inputs and a delivery inventory alongside its target file or reply. The broader user requirement stays available for context. The host detects missing files. Use [contextFiles](file-review.md) to read other declared text files for a joint check. A judge that lacks necessary evidence should report uncertainty. The same scope applies to control samples, initial grading and regrading. When several samples or model checks are pending, the activity feed shows their positions without exposing private answers or criteria.

Each entry has a unique `id` and one `requirement`. Several checks can measure the same requirement. Each built-in comparison or model review uses its own `expected`. Omit `path` for the reply. A Python method names a script and can read the declared artifacts together. Use it for invariants, derived values or relations between files.

Use the optional `requiredFiles` array to declare which artifacts must be present for a criterion. For example, a Python check can require `["events.csv", "stations.csv"]` to compare station counts to actual events. A text, structured or binary check can require only its own `path`. A model check may also require a path listed in its `contextFiles`. The service rejects undeclared paths and conflicting declarations before grading. The reviewer sees the objects each method can read and checks that the chosen method can evaluate the actual requirement. A script's access to an artifact alone cannot establish that it inspected the relevant records.

The file inventory always checks missing and extra outputs. Explicit `fileTask.evaluators` remain binding. A criterion targeting a path supplies its content rule in place of the implicit default. Set a Python criterion's `path` when it supplies the content check for that file. The script still sees all delivered artifacts. Untargeted files keep their built-in rule. A correct file list alone cannot establish content correctness.

## Validate and freeze the method

1. The reviewer checks the task against the user's instructions and independently derives the expected result. Related calculation differences can share one explanation. A generated whole-reply literal match needs explicit user support. Otherwise use a rubric or revise the method to accept equivalent answers. Only the user can resolve conflicts in their own criteria. The answering harness never receives the scoring program, reference output or controls.
2. A control is a simulated submission with expected outcomes keyed by criterion ID. Use `values` for exact numeric readings. Every Python criterion needs passing and failing controls. Independent coverage requires separate reviewer controls for that criterion. The reviewer links user-supplied criteria to requirements by ID where supported. Unmapped criteria still run. Their results cannot certify an unrelated requirement or cancel valid links.
3. The service checks paths, methods and references, then executes controls before the actors work on the case. A failed required control invalidates the method. A script error leaves the measurement unavailable. Neither counts as an incorrect actor answer. A reviewer sample used exclusively for exploration records its outcome without invalidating the method or satisfying a required control. Expand **Scoring methods** to compare expected and measured results.
4. The service fingerprints the task, evaluation settings, program, original controls and applicable judge configuration with SHA-256. Credentials and submitted answers stay out of the fingerprint. A separate digest binds the reviewer's input evidence and control assignments to the validated method. [Checking a recorded measurement](evidence.md#checking-a-recorded-measurement) preserves the original grading version. A changed method requires a separate assessment.
5. The same method applies to the starting version, the candidate, comparable replays and the public tasks repeated after installation. A completed text task with no answer fails a required reply check. A file task may finish without chat text. An interrupted response or failed harness process remains an execution problem. A script may explicitly accept an empty result when the task permits one.

### Reuse private programs across cases

During acceptance, `save_evaluation_method` can store a Python program with a title, procedure in `body`, `basis`, `script` and synthetic `tests`. Choose `kind` according to the job. Omit it for an ordinary [analysis method](research.md). The two program kinds use the isolated standard-library interpreter and require at least two checks. Tests use a `prompt` and optional `inputs` mapping of file names to text.

* A `reference` program defines `solve(task)`. It receives only the prompt and selected text inputs. Each test supplies an independently calculated `expected` mapping of output paths to exact text. Use distinct inputs and outputs. The host checks the complete mapping, including final newlines.
* A `grader` defines [`grade(task, answer, params)`](script-evaluation.md). Each test also gives a control `name`, a simulated `output` or `artifacts`, and `expected` outcomes for all tested IDs. Exercise a pass and a failure for each ID. These program checks use empty parameters and omit execution traces and metrics. The case reviewer still supplies independent controls for the actual plan.

For example, the following method counts lines in a text file.

```json
{
  "title": "Line count",
  "body": "Count records in lines.txt, including blank lines.",
  "basis": "Each line represents a record.",
  "kind": "reference",
  "script": "def solve(task):\n    return {'count.txt': str(len(task['inputs']['lines.txt'].splitlines()))}",
  "tests": [
    { "prompt": "Count", "inputs": { "lines.txt": "a\n" }, "expected": { "count.txt": "1" } },
    { "prompt": "Count", "inputs": { "lines.txt": "a\n\nb" }, "expected": { "count.txt": "3" } }
  ]
}
```

Use the returned `id` and integer `version` with `apply_evaluation_method`. For a reference, pass the exact case `prompt` and `fileIds` (an empty list when there are no attachments); read the generated workspace outputs via `read_evaluation_file` and pass them as `outputs` in `run_probe`. Calculate a new set for each different input. Generated references stay out of the answering harness's inputs.

For a grader, use a `scoring.scripts` entry in `run_probe` or `attach_criterion` such as `{"count":{"id":"<saved ID>","version":1}}` with `"script":"count"` on the Python criterion. This shorthand is local to the acceptance workspace. The service resolves it to source before execution. A revision submitted with the latest ID and version creates another version, leaving existing plans and older references intact. The private workspace belongs to one run and acceptance round.

In a mixed control, one failed assertion can invalidate the plan while a different assertion matched its target. On repair, the service can retain a matched assertion with the same control name and source, criterion dependencies, visible submission, expected outcome and expected metric. For example, correcting a simulated file can leave a model check of the unchanged reply intact. A failed or unmeasured assertion needs another check.

### Check an existing measurement

With a locked plan and a verified execution receipt, the acceptance agent can test a suspected grading gap without another harness run. Both paths retain the original answers, review and official scores.

For supplemental controls, the service saves confirmed model judgments privately as they complete. On retry it verifies the review, grading version, control sample and criterion before reusing a matching result. An implicit rubric runs as a group. A missing, disputed or interrupted judgment can require another call. Individual checkpoints supply no acceptance evidence until the entire check is validated.

* `check_evaluation_controls` takes a one-based `comparison`, its `grading.version` as `version`, and simulated submissions in `tests`. To check a registered risk, add `riskId`, `derivation`, the target `criterion` and one-based `positive` and `negative` positions. Eligible file tasks also accept `changes` in place of tests and positions. Model criteria can incur judge calls.
* `apply_evaluation_method` with a tested grader's `id` and `version`, a `comparison` and its `gradingVersion` runs a private diagnostic on the selected side's saved answer. The optional one-based `repeat` selects a repeat instead of the first answer. The result lists criterion IDs and outcomes. A disagreement can be reported in [disputes](#resolve-a-dispute) via `submit_assessment.disputes`. A diagnostic cannot change an official finding or certify a new requirement.

### Check one failure at a time

Suppose both CSV files must be sorted. Start with correct files. Reverse only the events, then restore them and reverse only the stations. For built-in file comparisons the reviewer can supply these controls.

```json
[
  {
    "name": "Both files sorted",
    "artifacts": { "events.csv": "time\n1\n2", "stations.csv": "id\nA\nB" },
    "expected": { "@file:events.csv": "pass", "@file:stations.csv": "pass" }
  },
  {
    "name": "Reversed events",
    "artifacts": { "events.csv": "time\n2\n1", "stations.csv": "id\nA\nB" },
    "expected": { "@file:events.csv": "fail", "@file:stations.csv": "pass" }
  },
  {
    "name": "Reversed stations",
    "artifacts": { "events.csv": "time\n1\n2", "stations.csv": "id\nB\nA" },
    "expected": { "@file:events.csv": "pass", "@file:stations.csv": "fail" }
  }
]
```

To link the second submission to a registered error, the reviewer adds an entry to `contrasts` with `riskId`, a `derivation`, `positive: 1`, `negative: 2` and `criterion: "@file:events.csv"`. The positions refer to the reviewer's own `controls`. Use the custom criterion ID when a custom rule replaces a built-in check. The service records which checks actually rejected the submission. The reviewer separately judges whether the change represents the proposed business error in `supportsHypothesis`. Omit that judgment when unsure.

For built-in file tasks with a complete text reference and no required reply, the reviewer can describe [edits to the reference](evidence.md#testing-an-error-hypothesis) in `changes`. Each edit names a `path`. Use `remove: true` for an omitted file and `replace: ""` for an empty file. A unique `find` limits a literal replacement to that text. Without `find`, the replacement covers the entire file. Edits apply in order. Use `changes: []` when the proposed error produces the correct result on this input.

The service determines the expected checks before running the simulated submissions. An explicit target in the plan remains binding.

| Proposed change | How the service checks it |
| --- | --- |
| One file changes | The default target is `@file:<path>`. The correct submission must pass and the changed file must fail. A failure on a different file cannot verify this check. |
| One error changes multiple files | The default target is the built-in summary `Q1`. In a multi-condition case, both inventories must pass and at least one changed file must go from pass to fail. Only the observed failures support attribution. |
| The file list or reply requirement changes | Use `@delivery`. For a missing file, remove only the specified path from a complete delivery. Use explicit submissions for reply changes. |

Keep the inventory and reply unchanged for built-in content checks. Equivalent representations under the declared comparator can leave a change indistinguishable. A joint rejection can satisfy a joint check. Isolate the change to establish which individual criterion catches it. A simulated failure tests the scorer. Only an observed submission can establish that an actor made the error.

## Interpret a result

Each finding has a status, reason and supporting observation where available. Scripts can also request clarification, report an execution error or say a check does not apply. A case with no applicable checks remains unverified. A real failure on one requirement remains visible even when another requirement is unresolved. The service detects conflicting judgments on identical inputs visible to a criterion. A differing trace matters only when the method uses it.

The service binds each grade to its stable `caseId`, side, execution ID, criteria version, evaluation version, answer digest and the evidence visible to each method. When an execution receipt is available, the binding also records its digest, time range and reuse provenance (`reusedExecutions` on the comparison and `reusedFrom` on reused verdicts without counting a new execution). Modifying a candidate never copies another candidate's answers or scores. An answer without a verifiable receipt remains marked unverified. Identical visible evidence can share a judgment where allowed, while each answer retains its own binding. A changed answer or inconsistent receipt blocks reuse.

For a trace-enabled script, an empty event list means the recorder observed no calls. It cannot establish that a tool was never used. Regrading cannot add a trace requirement to an answer that lacks both an execution log and a complete workspace receipt. In a scoring dispute the service checks the sealed answers before disclosing them to the reviewer and again before applying a correction.

A numeric measurement keeps its name, unit and direction. The author must justify any acceptance boundary in the business requirements. The service reports paired changes and the spread across [matching repeats](contrasts.md). It does not combine unrelated measurements into a score or infer statistical significance.

For [independent acceptance](evidence.md), the reviewer must establish what a task actually covers. An unresolved criterion, an unverified check and a diagnostic suggestion cannot justify adoption. A calculation used for diagnosis can flag a disagreement. Only a reviewed correction can change the official result. The policy selected for the run determines which cases and evidence are required.

## Resolve a dispute

During delivery-version acceptance, the evaluator can inspect any suspected scoring or criterion defect offline using `probe_criterion`, `check_evaluation_controls`, `inspect_records`, `recompute_records` or a saved grader via `apply_evaluation_method`.

To formally report a disputed criterion, judgment or scoring script without rewriting the original execution receipt, record it in `submit_assessment.disputes` with `cite`, `criterion`, a concrete `reason` and optional `recordOnly: true`. Credential-safe `cite`, `criterion`, and `reason` text is surfaced directly in `acceptance.field.report.disputes`, JSON delivery reports (`?format=report` `disputes`), CLI `show`, and Console alongside an explicit limitation noting the disputed comparisons.

For a completed run, use [manual regrading](recovery.md#manual-regrades) (`regrade` or `regrade-scoped`) on public development or authorized comparison cases. Provide a reason and a complete replacement plan. `block_publication` does not block authorized internal regrading (`operationPermissions.regrade` / `canRegradeComparison`). `regrade` scores stored top-level answers and `repetitions` and saves regraded `repetitions` in a separate report without running another answering harness, changing the adopted version or replacing the ZIP. `regrade-scoped` supports a durable `operationId` (`GET /api/customization/runs/:id/regrade-scoped/:operationId`), preserves completed row results on partial failure, suspends only affected comparisons (`regradeSuspension`), checks both top-level and repeat flips when projecting opinions, and meters grading model calls under `usageByWork.grading`. Client disconnect does not cancel in-flight regrades (use `POST /api/customization/operations/:operationId/cancel` to stop an active operation explicitly). Start a new comparison to base a new delivery on a different criterion.

The run database contains private evaluator inputs. Stop the service and [back it up](backup.md) with the build matching its [database format](recovery.md#database-formats). Console reports omit script source, raw test submissions and private review workspaces.
