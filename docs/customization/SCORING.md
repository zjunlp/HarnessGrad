# Scoring a customization

A requirement says what the user needs. A criterion states how to check one part of it. The answering harness submits text, files or both. The service can also record which tools ran. A finding records what a criterion observed on that submission. The adoption policy decides whether those findings justify choosing a version.

For example, an export can contain the correct total and omit one required record. Check the total and the set of records separately. If two equally recent source rows disagree and the user supplied no tie-break rule, keep the record check and flag the value choice for clarification. A guessed tie-break can reverse the comparison.

## Choose how to grade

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
4. The service fingerprints the task, evaluation settings, program, controls and applicable judge configuration with SHA-256. Credentials and submitted answers stay out of the fingerprint. A saved validated version can be reused on resume. A changed method requires a separate assessment.
5. The same method applies to the starting version, the candidate, comparable replays and the public tasks repeated after installation. A completed text task with no answer fails a required reply check. A file task may finish without chat text. An interrupted response or failed harness process remains an execution problem. A script may explicitly accept an empty result when the task permits one.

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

Use a custom criterion's ID when it replaces the built-in file comparison. `@delivery` checks the file inventory and reply requirement. `Q1` on a built-in file submission summarizes the whole delivery. Its failure alone says nothing about which table caused the rejection. The service records control origin, expected outcomes, measured outcomes and failed IDs. Simultaneous failures provide joint evidence only. A simulated output checks the scorer. To establish that a particular algorithm would fail on this input, the reviewer also needs a reproducible derivation or an observed run of that algorithm.

## Interpret a result

Each finding has a status, reason and supporting observation where available. Scripts can also request clarification, report an execution error or say a check does not apply. A case with no applicable checks remains unverified. A real failure on one requirement remains visible even when another requirement is unresolved. The service detects conflicting judgments on identical inputs visible to a criterion. A differing trace matters only when the method uses it.

The service binds each grade to its side, execution ID, answer digest and the evidence visible to each method. When an execution receipt is available, the binding also records its digest, time range and reuse origin. An older answer without a verifiable receipt remains marked unverified. Identical visible text can share a judgment where allowed, while each answer retains its own binding. A changed answer or inconsistent receipt blocks reuse.

For a trace-enabled script, an empty event list means the recorder observed no calls. It cannot establish that a tool was never used. Regrading cannot add a trace requirement to an older answer that lacks both an execution log and a complete workspace receipt. In a scoring dispute the service checks the sealed answers before disclosing them to the reviewer and again before applying a correction.

A numeric measurement keeps its name, unit and direction. The author must justify any acceptance boundary in the business requirements. The service reports paired changes and the spread across [matching repeats](CONTRASTS.md). It does not combine unrelated measurements into a score or infer statistical significance.

For [independent acceptance](EVIDENCE.md), the reviewer must establish what a task actually covers. An unresolved criterion, an unverified check and a diagnostic suggestion cannot justify adoption. A calculation used for diagnosis can flag a disagreement. Only a reviewed correction can change the official result. The policy selected for the run determines which cases and evidence are required.

## Resolve a dispute

For an approved revision the service compares the dependencies of each named criterion. Updating controls alone revalidates the checks and retains existing findings. Editing shared Python code invalidates every criterion using that script. Independent methods keep their previous findings. The revision records affected and retained IDs and who authorized it. Both sides must complete before the revised scores take effect. A failed revision preserves the earlier results.

An independent review can challenge the reference, the grade or the program. Program corrections are limited to scripts authored by the agent for this run. A user program or an archived script requires a separate user decision. The service keeps the original result and the basis of the ruling. A narrowly approved change rechecks affected criteria against the saved answers under one validated version. If regrading fails on either side, both original records remain available. A withdrawn assertion cannot count as evidence. Independent checks may survive withdrawal when they can be separated without running a shared, disputed script.

For a completed run, use [manual regrading](RECOVERY.md#manual-regrades) on a public development example. Provide a reason and a complete replacement plan. The service scores the saved responses and stores a separate report. This does not run another answering harness, change the adopted version or replace the ZIP. Start a new comparison to base a new delivery on a different criterion.

The run database contains private evaluator inputs. Stop the service and [back it up](BACKUP.md) before upgrading to [schema 8](RECOVERY.md#schema-upgrades). Console reports omit script source, raw test submissions and private review workspaces.
