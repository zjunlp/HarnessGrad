# Scoring a customization

A requirement says what the user needs. A criterion states how to check one part of it. The answering harness submits text, files or both. The service can also record which tools ran. A finding records what a criterion observed on that submission. The adoption policy decides whether those findings justify choosing a version.

For example, an export can contain the correct total and omit one required record. Check the total and the set of records separately. If two equally recent source rows disagree and the user supplied no tie-break rule, keep the record check and flag the value choice for clarification. A guessed tie-break can reverse the comparison.

## Choose how to grade

For [local service tasks](file-tasks.md#local-service-operations), the host checks the recorded operations independently of the reply and files. The reserved finding `@service` records missing or forbidden successful actions. A submitted answer, a simulated grading control and a script's own log cannot establish that a service action occurred. A missing seal prevents a pass. Changing a scoring script leaves the original service observations intact.

For [Chromium tasks](browser.md), each recorded click must correspond to one backend operation in order. Looking at a page counts as an observation only. Clicking a prohibited purchase button and then cancelling the order fails the operation check even if the final state and delivered file are correct. An incomplete interaction record leaves the attempt unverified.

Apply the specified rule to each requested check. A single batch can contain both graded tasks and observations. Use `observeOnly: true` for an observation and omit its grading rules. `add_probe` and `run_probe` can delegate task design from a purpose. During development consultation `run_review_trial` defaults to observation when a direct input has no check. The same [trial rules](diagnosis.md#authoring-trials-directly-with-add_probe) apply to collection, grading and reuse across these entry points.

The [commission](process.md#check-the-commission) specifies which inputs and versions the user requires. For each case choose how to assess one submission.

* Use top-level `expected` for a written reply, including one based on attachments. Plain text tasks require a reply. Use an optional reply only with an attachment, file delivery, service or task environment. Only this shorthand accepts `exact: true` or, in probe tools, `match: "exact"`.
* Use `scoring` for custom criteria. Move any reply expectation into its own criterion. A nonempty top-level `expected` conflicts with `scoring`. Keep background material in authorized instructions or references.
* For [file delivery](file-tasks.md#combining-files-and-replies), specify `reply` as `required` or `optional` whenever checking the message. Give each file criterion a `path`. A pathless Python script can check a relation without requiring a message.

Paste or import plan JSON in Console or pass `--scoring plan.json` for a public trial in the [CLI](cli.md). The API accepts `scoring` next to `trial` or alongside `prompt` in each entry of `materialGroups[].cases`.

When authoring a file probe with `run_probe`, supply reference files in `outputs`. If the user already chose a comparator for a path, a criterion with the same path and kind can supply its `expected` value. For `kind: "json"`, pass `expected` as a string containing the original JSON text, including for arrays, objects and scalars. Preserve the exact numeric spelling when preparing the request. Passing a parsed object or array is invalid. The comparison uses JSON structure and numeric tolerances. Control samples still map criterion IDs to expected statuses. The comparator retains the user's key and tolerances. Conflicting or partial expectations require explicit `outputs`. A script cannot replace an explicit user comparator.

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

Suppose the task asks for `totals.csv` and a short explanation in the reply. Set `fileTask` to `{"deliverables":["totals.csv"],"reply":"required"}` and use this plan as `scoring`. The model reviews the explanation. The CSV criterion checks the submitted file.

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
| `model` | The [grading model](README.md#configure-models-and-network) receives the task, one expectation and anonymous response text or a named text file. It shares the customization model by default. The judge can cite lines or flag an invalid criterion. Model calls, including controls, can incur charges. |
| `python` | Compute checks from the task input, the response and delivered files. Optional trace access includes tool kinds and statuses. See the [runnable example with an external evaluator](script-evaluation.md). |

For a file task, each model check receives the original text inputs and a delivery inventory alongside its target file or reply. The broader user requirement stays available for context. The host detects missing files. Use [contextFiles](file-review.md) to read other declared text files for a joint check. A judge that lacks necessary evidence should report uncertainty. The same scope applies to control samples and actual submissions. When several samples or model checks are pending, the activity feed shows their positions without exposing private answers or criteria.

Each entry has a unique `id` and one `requirement`. Several checks can measure the same requirement. Each built-in comparison or model review uses its own `expected`. Omit `path` for the reply. A Python method names a script and can read the collected artifacts together. Use [open collection](file-tasks.md#collecting-the-submission) to check a set of files without requiring particular names. Use it for invariants, derived values or relations between files.

Use the optional `requiredFiles` array to declare which artifacts must be present for a criterion. For example, a Python check can require `["events.csv", "stations.csv"]` to compare station counts to actual events. A text, structured or binary check can require only its own `path`. A model check may also require a path listed in its `contextFiles`. The service rejects undeclared paths and conflicting declarations before grading. The reviewer sees the objects each method can read and checks that the chosen method can evaluate the actual requirement. A script's access to an artifact alone cannot establish that it inspected the relevant records.

Set a Python criterion's `path` when it checks that file's contents. A same-path criterion replaces the implicit comparator. Other referenced files keep their built-in rules. Declare paths needing no individual content check in `fileTask.presenceOnly`. All files still have to arrive and explicit `fileTask.evaluators` remain binding.

## Validate and freeze the method

1. A reviewer may check the task against the user's instructions and independently derive the expected result. Related calculation differences can share one explanation. For a generated literal comparison, consider equivalent answers. The reviewer can quote the relevant original wording with `literalBasis` or propose a more suitable criterion. A missing quotation leaves the declared scoring method unchanged. Only the user can resolve conflicts in their own criteria. The answering harness never receives the scoring program, reference output or controls.
2. A control is a simulated submission with expected outcomes keyed by criterion ID. Use `values` for exact numeric readings. Use controls when they help check a method. A passing control demonstrates only its own case. Independent coverage depends on the actual material and the source of the judgment. The reviewer links user-supplied criteria to requirements by ID where supported. Unmapped criteria still run. Their results cannot certify an unrelated requirement or cancel valid links.
3. The service checks paths, methods and references, then executes controls before the actors work on the case. A failed required control invalidates the method. A script error leaves the measurement unavailable. Neither counts as an incorrect actor answer. A reviewer sample used exclusively for exploration records its outcome without invalidating the method or satisfying a required control. Expand **Scoring methods** to compare expected and measured results.
4. The service fingerprints the task, evaluation settings, program, original controls and applicable judge configuration with SHA-256. Credentials and submitted answers stay out of the fingerprint. A separate digest binds the reviewer's input evidence and control assignments to the validated method. [Checking a recorded measurement](evidence.md#checking-a-recorded-measurement) preserves the original grading version. A changed method requires a separate assessment.
5. Use the same grading version for a controlled comparison. When an installed-version task repeats the original business check, inspect the actual inputs, conditions and criterion bindings. A technical installation example covers only its own checks. A completed text task with no answer fails a required reply check. A file task may finish without chat text. An interrupted response or failed harness process remains an execution problem.

### Reuse private programs across cases

During acceptance, `save_evaluation_method` can store a Python program with a title, procedure in `body`, `basis`, `script` and optional synthetic `tests`. Choose `kind` according to the job. Omit it for an ordinary [analysis method](research.md). The two program kinds use the isolated standard-library interpreter and report the number of supplied tests. A method with zero controls is untested. Tests use a `prompt` and optional `inputs` mapping of file names to text.

* A `reference` program defines `solve(task)`. It receives only the prompt and selected text inputs. Each test supplies an independently calculated `expected` mapping of output paths to exact text. The host checks the complete mapping, including final newlines.
* A `grader` defines [`grade(task, answer, params)`](script-evaluation.md). Each test also gives a control `name`, a simulated `output` or `artifacts`, and `expected` outcomes for all tested IDs. These program checks use empty parameters and omit execution traces and metrics. The case reviewer may check a different example or recompute an actual submission.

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

For a grader, use a `scoring.scripts` entry in `run_probe` or `attach_criterion` such as `{"count":{"id":"<saved ID>","version":1}}` with `"script":"count"` on the Python criterion. This shorthand is local to the acceptance workspace. The service resolves it to source before execution. A revision submitted with the latest ID and version creates another version, leaving existing plans and older references intact. The private workspace belongs to the independent review of the locked version.

In a mixed control, one failed assertion can invalidate the plan while a different assertion matched its target. On repair, the service can retain a matched assertion with the same control name and source, criterion dependencies, visible submission, expected outcome and expected metric. For example, correcting a simulated file can leave a model check of the unchanged reply intact. A failed or unmeasured assertion needs another check.

### Check an existing measurement

With a locked plan and a verified execution receipt, the acceptance agent can test a suspected grading gap without another harness run. Both paths retain the original answers, review and official scores.

For supplemental controls, the service saves confirmed model judgments privately as they complete. On retry it verifies the review, grading version, control sample and criterion before reusing a matching result. An implicit rubric runs as a group. A missing, disputed or interrupted judgment can require another call. Individual checkpoints supply no acceptance evidence until the entire check is validated.

* `check_evaluation_controls` takes a one-based `comparison`, its `grading.version` as `version`, and simulated submissions in `tests`. To compare two examples, add the target `criterion` and one-based `positive` and `negative` positions. Use `derivation` to explain the test. Eligible file tasks also accept `changes` in place of tests and positions. Model criteria can incur judge calls.
* `apply_evaluation_method` with a saved grader's `id` and `version`, its `criteria` when no tests supply the IDs, a `comparison` and its `gradingVersion` runs a private diagnostic on the selected side's saved answer. The optional one-based `repeat` selects a repeat instead of the first answer. The result lists criterion IDs and outcomes. A disagreement can be reported in [disputes](#record-a-dispute) via `submit_assessment.disputes`. A diagnostic cannot change an official finding or certify a new requirement.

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

To investigate a specific error, a reviewer may add an entry to `contrasts` with a one-based `requirement`, a `hypothesis`, its `derivation`, `positive: 1`, `negative: 2` and `criterion: "@file:events.csv"`. The positions refer to the reviewer's own `controls`. Use the custom criterion ID when a custom rule replaces a built-in check. The service records which checks actually rejected the submission. Explain which business error the submission illustrates and any uncertainty about what the scorer detected.

For built-in file tasks with a complete text reference and no required reply, the reviewer can describe [edits to the reference](evidence.md#testing-an-error-hypothesis) in `changes`. Each edit names a `path`. Use `remove: true` for an omitted file and `replace: ""` for an empty file. A unique `find` limits a literal replacement to that text. Without `find`, the replacement covers the entire file. Edits apply in order. Use `changes: []` when the proposed error produces the correct result on this input.

The service determines the expected checks before running the simulated submissions. An explicit target in the plan remains binding.

| Proposed change | How the service checks it |
| --- | --- |
| One file changes | The default target is `@file:<path>`. The correct submission must pass and the changed file must fail. A failure on a different file cannot verify this check. |
| One error changes multiple files | The default target is the built-in summary `Q1`. In a multi-condition case, both inventories must pass and at least one changed file must go from pass to fail. Only the observed failures support attribution. |
| The file list or reply requirement changes | Use `@delivery`. For a missing file, remove only the specified path from a complete delivery. Use explicit submissions for reply changes. |

Keep the inventory and reply unchanged for built-in content checks. Equivalent representations under the declared comparator can leave a change indistinguishable. A joint rejection can satisfy a joint check. Isolate the change to establish which individual criterion catches it. A simulated failure tests the scorer. Only an observed submission can establish that an actor made the error.

## Interpret a result

Probe tools return a `scope` summary. Read `mode` for the origin of the check, `reply` for the reply obligation, and `methods` for the planned criteria and their targets. For file tasks, `presenceOnly` lists paths that need only be delivered and `unchecked` lists paths still lacking a separate content check. Read the findings to see which checks actually ran.

Each finding records its status, reason and any supporting observation. An established violation fails the case even if another requirement remains open. Otherwise a gap in scope, invalid evidence or no applicable check leaves the case uncertain. A pass covers only the verified requirements. For example, an absent optional reply makes its ordinary text checks inapplicable. An environment being ready establishes only readiness. The service checks for conflicting judgments on identical evidence visible to a criterion.

Use `attach_criterion` for a saved observation or a graded submission. The lead specifies the `execution` ID of a first or repeated answer. An independent reviewer may use `execution` or a `comparison` number to cover the answers and repeats in that row. Include a `reason` and the new criteria. Use `presenceOnly` to check paths alone or supply file references to check contents. Use `serviceChecks` for the recorded [operation trace](service-rules.md).

Check the original answer, recorded repeats and [retrospective assessments](field-study.md#observe-a-new-synthetic-input-without-an-answer-key) separately. The original inputs, reply obligations and execution conditions stay fixed. A later check adds no fresh execution and cannot establish what an evaluator would have decided before seeing the answer.

The service binds each grade to its stable `caseId`, side, execution ID, criteria version, evaluation version, answer digest and the evidence visible to each method. When an execution receipt is available, the binding also records its digest, time range and reuse provenance (`reusedExecutions` on the comparison and `reusedFrom` on reused verdicts without counting a new execution). Modifying a candidate never copies another candidate's answers or scores. An answer without a verifiable receipt remains marked unverified. Identical visible evidence can share a judgment where allowed, while each answer retains its own binding. A changed answer or inconsistent receipt blocks reuse.

For a trace-enabled script, an empty event list means the recorder observed no calls. It cannot establish that a tool was never used. In a scoring dispute the service checks the sealed answers before disclosing them to the reviewer.

A numeric measurement retains its name, unit and direction. Explain the source of any acceptance boundary. Compare results and their spread across [matching repeats](contrasts.md). The service reports each metric separately and makes no inference about statistical significance.

Requested cases and criteria come from the commission. Additional checks can inform an opinion without expanding those commitments. The reviewer explains what the evidence covers. An unresolved criterion stays unresolved even if the reviewer favors the version. A calculation can identify a grading problem without changing the recorded grade.

A missing deliverable, an unsuccessful collection and a collected zero-byte file have different meanings. A collected empty file can be checked against an empty reference. A reviewer can cite its collection record without inventing a nonempty line. An absent required reply cannot pass an empty-string check. An absent optional reply is inapplicable. If every substantive check is inapplicable, the overall result remains undetermined unless only an inventory was requested.

## Record a dispute

During delivery-version acceptance, the evaluator can inspect any suspected scoring or criterion defect offline using `check_evaluation_controls`, `inspect_records`, `recompute_records` or a saved grader via `apply_evaluation_method`.

In [`submit_assessment.disputes`](field-study.md#recording-grading-disagreements), cite the specific answer and give a concrete reason. Include the recorded `criterion` ID to challenge one finding. Omit it for the whole answer. The original grade and disagreement remain available together. A whole-answer objection puts the overall conclusion in question. A condition independently established by an undisputed finding can still hold, even when there is only one finding. A condition title alone cannot establish that link. If the underlying submission is invalid, every judgment depending on it needs review.

The run database contains private evaluator inputs. Stop the service and [back it up](backup.md) with the build matching its [database format](recovery.md#database-formats). Console reports omit script source, raw test submissions and private review workspaces.
