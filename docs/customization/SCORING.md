# Scoring a customization

A requirement says what the user needs. A criterion states how to check one part of it. The answering harness submits text, files or both. The service can also record which tools ran. A finding records what a criterion observed on that submission. The adoption policy decides whether those findings justify choosing a version.

For example, an export can contain the correct total and omit one required record. Check the total and the set of records separately. If two equally recent source rows disagree and the user supplied no tie-break rule, keep the record check and flag the value choice for clarification. A guessed tie-break can reverse the comparison.

## Choose how to grade

For [local service tasks](FILE-TASKS.md#local-service-operations), the host checks the recorded operations independently of the reply and files. The reserved finding `@service` records missing or forbidden successful actions. A submitted answer, a simulated grading control and a script's own log cannot establish that a service action occurred. A missing seal prevents a pass. Changing a scoring script leaves the original service observations intact.

For [Chromium tasks](BROWSER.md), each recorded click must correspond to one backend operation in order. Looking at a page counts as an observation only. Clicking a prohibited purchase button and then cancelling the order fails the operation check even if the final state and delivered file are correct. An incomplete interaction record leaves the attempt unverified.

Leave the scoring field empty to let the task author and reviewer choose checks. A specified answer can use literal comparison when the user requires it. An open answer can use an anonymous model review. Each output file has a [built-in content comparator](FILE-TASKS.md). In a trial with no expectation or scoring method, Console can show the answer without a grade.

A [case plan](PROCESS.md#read-the-case-plans) specifies which inputs to try and which versions should answer. A scoring plan defines how to assess one answer. To supply a scoring plan, paste or import JSON in the scoring editor for the trial or a private check. Console also offers downloadable templates. In the [CLI](CLI.md), use `--scoring plan.json` for a public trial. The API accepts a `scoring` object next to `trial` or alongside `prompt` in an acceptance case. Give each case its own scoring plan. Omit the outer `exact` flag when using a plan.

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
| `python` | Compute checks from the task input, the response and delivered files. Optional trace access includes tool kinds and statuses. See the [runnable example with an external evaluator](SCRIPT-EVALUATION.md). |

Each entry has a unique `id` and one `requirement`. Several checks can measure the same requirement. Each built-in comparison or model review uses its own `expected`. Omit `path` for the reply. A Python method names a script and can read the declared artifacts together. Use it for invariants, derived values or relations between files.

Use the optional `requiredFiles` array to declare which artifacts must be present for a criterion. For example, a Python check can require `["events.csv", "stations.csv"]` to compare station counts to actual events. A text, structured, binary or model check can require only its own `path`. The service rejects undeclared paths and conflicting declarations before grading. The reviewer sees the objects each method can read and checks that the chosen method can evaluate the actual requirement. A script's access to an artifact alone cannot establish that it inspected the relevant records.

The file inventory always checks missing and extra outputs. Explicit `fileTask.evaluators` remain binding. A criterion targeting a path supplies its content rule in place of the implicit default. Set a Python criterion's `path` when it supplies the content check for that file. The script still sees all delivered artifacts. Untargeted files keep their built-in rule. A correct file list alone cannot establish content correctness.

## Validate and freeze the method

1. The author proposes the method. The reviewer can challenge a generated criterion, check its authority and test it independently. A reviewer cannot replace a user-supplied program. The answering harness receives the public prompt, input files and output paths. It never receives the scoring program, reference output or control answers.
2. A control is a simulated submission with expected outcomes keyed by criterion ID. Optionally check exact numeric readings with `values`. Every Python criterion needs both a passing and a failing control. The reviewer supplies separate controls for agent-authored programs. User-provided criteria can be linked to reviewed requirements by ID. When the assignment is incomplete or a Python criterion lacks independent controls, the user check can run but cannot certify independent coverage. A new case may reference a reusable script by name. It needs its own expectations and controls.
3. The service validates paths, methods and references, then executes controls before the actors work on that case. A control targeting a Python criterion need not invoke an unrelated model judge. A failing control invalidates the proposed method. If your own plan fails validation, expand **Scoring methods** to compare expected and measured control results. Correct the plan and start a new run. A script error leaves the measurement unavailable. Neither counts as an incorrect actor answer.
4. The service fingerprints the task, evaluation settings, program, original controls and applicable judge configuration with SHA-256. Credentials and submitted answers stay out of the fingerprint. A separate digest binds the reviewer's input evidence and control assignments to the validated method. [Completing a pending control](EVIDENCE.md#completing-a-pending-control) on a sealed task preserves the original grading version. A changed method requires a separate assessment.
5. The same method applies to the starting version, the candidate, comparable replays and the public tasks repeated after installation. A completed text task with no answer fails a required reply check. A file task may finish without chat text. An interrupted response or failed harness process remains an execution problem. A script may explicitly accept an empty result when the task permits one.

### Reuse private programs across cases

During acceptance, `save_evaluation_method` can store a Python program with a title, procedure in `body`, `basis`, `script` and synthetic `tests`. Choose `kind` according to the job. Omit it for an ordinary [analysis method](RESEARCH.md). The two program kinds use the isolated standard-library interpreter and require at least two checks. Tests use a `prompt` and optional `inputs` mapping of file names to text.

* A `reference` program defines `solve(task)`. It receives only the prompt and selected text inputs. Each test supplies an independently calculated `expected` mapping of output paths to exact text. Use distinct inputs and outputs. The host checks the complete mapping, including final newlines.
* A `grader` defines [`grade(task, answer, params)`](SCRIPT-EVALUATION.md). Each test also gives a control `name`, a simulated `output` or `artifacts`, and `expected` outcomes for all tested IDs. Exercise a pass and a failure for each ID. These program checks use empty parameters and omit execution traces and metrics. The case reviewer still supplies independent controls for the actual plan.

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

Use the returned `id` and integer `version` with `apply_evaluation_method`. For a reference, pass the exact case `prompt` and `fileIds` (an empty list when there are no attachments). Supply the resulting `outputFiles` together in `run_case`. The service checks the prompt and input contents against that calculation. Calculate a new set for each different input. Generated references stay out of the answering harness's inputs and go through ordinary independent review.

For a grader, use a private draft's `scoring.scripts` entry such as `{"count":{"id":"<saved ID>","version":1}}` with `"script":"count"` on the Python criterion. This shorthand is local to the acceptance workspace. The service resolves it to source before review. A revision submitted with the latest ID and version creates another version, leaving existing plans and older references intact. The private workspace belongs to one run and acceptance round.

In a mixed control, one failed assertion can invalidate the plan while a different assertion matched its target. On repair, the service can retain a matched assertion with the same control name and source, criterion dependencies, visible submission, expected outcome and expected metric. For example, correcting a simulated file can leave a model check of the unchanged reply intact. A failed or unmeasured assertion needs another check.

During preparation, the evaluator can call `apply_evaluation_method` with the tested reference program's `id`, integer `version` and a one-based `reservedIndex` as its only arguments. This works with a complete user reference for text files, built-in file comparison and no required reply. The program receives the prompt and inputs in isolation. The evaluator gets the comparison status. Repeating the same request for unchanged materials returns the saved result with `reused: true`. The calculation neither executes the harness nor contributes a grade.

### Check an existing measurement

With a locked plan and a verified execution receipt, the acceptance agent can test a suspected grading gap without another harness run. Both paths retain the original answers, review and official scores.

For supplemental controls, the service saves confirmed model judgments privately as they complete. On retry it verifies the review, grading version, control sample and criterion before reusing a matching result. An implicit rubric runs as a group. A missing, disputed or interrupted judgment can require another call. Individual checkpoints supply no acceptance evidence until the entire check is validated.

* `check_evaluation_controls` takes a one-based `comparison`, its `grading.version` as `version`, and additional simulated submissions in `tests`. To check a registered risk, supply `riskId`, `criterion`, a `derivation` and the one-based `positive` and `negative` test positions. These checks record what the frozen scorer detects. Model criteria can incur judge calls.
* `apply_evaluation_method` with a tested grader's `id` and `version`, a `comparison` and its `gradingVersion` runs a private diagnostic on the selected side's saved answer. The optional one-based `repeat` selects a sealed repeat instead of the first answer. The result lists criterion IDs and outcomes. A disagreement can support a request for [review](#resolve-a-dispute) through `challenge_criterion`. A diagnostic cannot change an official finding or certify a new requirement.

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

To link the second submission to a registered error, the private reviewer adds an entry to `contrasts` with `riskId`, a `derivation`, `positive: 1`, `negative: 2` and `criterion: "@file:events.csv"`. The indexes refer to the reviewer's own `controls` list. Use the custom criterion ID when a custom rule replaces a built-in check.

For built-in file tasks with a complete text reference and no required reply, the reviewer can instead describe [edits to the reference](EVIDENCE.md#testing-an-error-hypothesis) in `changes`. Each edit has a `path` and a literal `replace` string. Provide a unique `find` string to change only that text. Omitting `find` replaces the entire file. The service applies edits in order and keeps all other files intact. Use `changes: []` when the proposed error produces the correct result on this input.

The service determines the expected checks before running the simulated submissions. An explicit target in the plan remains binding.

| Proposed change | How the service checks it |
| --- | --- |
| One file changes | The default target is `@file:<path>`. The correct submission must pass and the changed file must fail. A failure on a different file cannot verify this check. |
| One error changes multiple files | The default target is the built-in delivery summary `Q1`. The service registers the changed file checks and expects the inventory to pass. For a multi-condition case, joint credit requires the positive and negative results on the summary and every linked file, with the inventory passing on both. |
| The file list or reply requirement changes | Use explicit control submissions and `@delivery`. This check cannot establish whether file contents are correct. |

For a joint content check, keep both submissions complete, the reply unchanged, the files well formed and CSV headers intact. Test header or format changes separately on the relevant file. A whole-delivery rejection cannot isolate a failed condition. The service records the expected and measured outcomes, control source and triggered IDs. The reviewer still needs a reproducible explanation of why the proposed error produces those outputs on the given input.

## Interpret a result

Each finding has a status, reason and supporting observation where available. Scripts can also request clarification, report an execution error or say a check does not apply. A case with no applicable checks remains unverified. A real failure on one requirement remains visible even when another requirement is unresolved. The service detects conflicting judgments on identical inputs visible to a criterion. A differing trace matters only when the method uses it.

The service binds each grade to its side, execution ID, answer digest and the evidence visible to each method. When an execution receipt is available, the binding also records its digest, time range and reuse origin. An older answer without a verifiable receipt remains marked unverified. Identical visible text can share a judgment where allowed, while each answer retains its own binding. A changed answer or inconsistent receipt blocks reuse.

For a trace-enabled script, an empty event list means the recorder observed no calls. It cannot establish that a tool was never used. Regrading cannot add a trace requirement to an older answer that lacks both an execution log and a complete workspace receipt. In a scoring dispute the service checks the sealed answers before disclosing them to the reviewer and again before applying a correction.

A numeric measurement keeps its name, unit and direction. The author must justify any acceptance boundary in the business requirements. The service reports paired changes and the spread across [matching repeats](CONTRASTS.md). It does not combine unrelated measurements into a score or infer statistical significance.

For [independent acceptance](EVIDENCE.md), the reviewer must establish what a task actually covers. An unresolved criterion, an unverified check and a diagnostic suggestion cannot justify adoption. A calculation used for diagnosis can flag a disagreement. Only a reviewed correction can change the official result. The policy selected for the run determines which cases and evidence are required.

## Resolve a dispute

For an approved revision the service compares the dependencies of each named criterion. Updating controls alone revalidates the checks and retains existing findings. Editing shared Python code invalidates every criterion using that script. Independent methods keep their previous findings. The revision records affected and retained IDs and who authorized it. Both sides must complete before the revised scores take effect. A failed revision preserves the earlier results.

When a reviewer approves a correction to an agent-authored program, the service checks the receipts of all sealed repeats of that input. It validates the corrected method once and regrades the affected criteria on both original submissions and each repeat. Any error leaves the entire group on its earlier version. An appeal about how a judge applied an unchanged rule to the original pair leaves repeat judgments intact.

An independent review can challenge the reference, the grade or the program. Program corrections are limited to scripts authored by the agent for this run. A user program or an archived script requires a separate user decision. The service keeps the original result and the basis of the ruling. A narrowly approved change rechecks affected criteria against the saved answers under one validated version. If regrading fails on either side, both original records remain available. A withdrawn assertion cannot count as evidence. Independent checks may survive withdrawal when they can be separated without running a shared, disputed script.

For a completed run, use [manual regrading](RECOVERY.md#manual-regrades) on a public development example. Provide a reason and a complete replacement plan. The service scores the saved responses and stores a separate report. This does not run another answering harness, change the adopted version or replace the ZIP. Start a new comparison to base a new delivery on a different criterion.

The run database contains private evaluator inputs. Stop the service and [back it up](BACKUP.md) before upgrading to [schema 9](RECOVERY.md#schema-upgrades). Console reports omit script source, raw test submissions and private review workspaces.
