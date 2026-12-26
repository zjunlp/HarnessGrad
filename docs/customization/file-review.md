# Reviewing a multi-file answer

Start with the delivery inventory. It answers whether each requested file arrived, including files with no reference content and files with zero bytes. Then check the contents against the original input. If the requirement relates two files, give the check access to both.

## Example

A user supplies interview notes and asks for a summary and a list of unresolved questions. Every source topic needs an entry in the summary or the list. A plausible summary can omit a topic altogether. To test that possibility, remove one topic from the list while leaving every remaining entry valid.

Declare `summary.md` and `questions.md` in `fileTask.deliverables`. This [scoring plan](scoring.md) assigns the completeness check to the summary and lets that check consult the list.

```json
{
  "criteria": [
    {
      "id": "coverage",
      "kind": "model",
      "path": "summary.md",
      "contextFiles": ["questions.md"],
      "requirement": "Account for every interview topic.",
      "expected": "Check the summary against each topic in the notes. A topic may be absent from the summary only if the questions file identifies it as unresolved. Preserve the interviewees' meaning."
    },
    {
      "id": "questions",
      "kind": "model",
      "path": "questions.md",
      "requirement": "Identify the unresolved questions.",
      "expected": "Include every open question in the notes and exclude questions already answered."
    }
  ]
}
```

The second check sees that `summary.md` arrived. Only the first reads both texts. Both receive the original text attachments. When record IDs, totals or ordering allow a direct calculation, a [Python evaluator](script-evaluation.md) can check the relation from the input records.

* `path` selects the file to assess. Omit it to assess the reply. Evidence line numbers refer to that target. An invalid criterion cites its own expectation.
* `contextFiles` is optional and available only to `model`. List other declared text outputs once each. The service rejects unknown paths, input paths, binary files and the target itself. Reading another file does not replace its own content check or change the user's explicit comparators.
* A missing context file fails the host's `@delivery` check. The joint content check stays uncertain when it lacks readable context. To make absence fail that specific criterion as well, include the path in `requiredFiles`. An empty context file is present and its empty text remains available.
* A missing target fails its own check. A completed submission with an empty model target keeps the existing empty-answer rule. The reply policy still applies.

## What the reviewer can inspect

The independent task reviewer sees the original sources, declared paths and the method scopes in `scoringInputs`. During grading the service gives each anonymous answer its own inventory. The inventory lists `present` and `missing` paths. It reports only an `extra` count for unrequested files and uses `null` for an invalid count. `replyPresent` reports whether a nonblank reply arrived. The host evaluates delivery rules separately from content.

| Recorded read | What the file judge receives |
| --- | --- |
| `prompt`, `inputs` | Original request and text attachments. Binary attachments have size and digest metadata only. |
| `inventory`, `reply` | Delivery paths and reply policy, each answer's inventory and reply presence. |
| `output` | Reply text when the reply is the target. |
| `artifact:<path>` | The text of the target file or a declared context file. |

The content judge does not receive other criteria, control expectations, runtime identities, service fixtures, operation logs or environment state. A daily request keeps its existing actor view. A file list cannot establish that a business action occurred.

For an accessible saved answer, the independent evaluator can use `inspect_records` or recompute checks against saved records with `recompute_records`. Compare the inventory, original inputs and delivered files with `scoringInputs.methods`. The recorded `reads` describe what a method can use. For a file model judgment, `modelReads` records the materials supplied to the judge. An empty array means the host resolved the item without a model call. An absent field gives no such record. These fields cannot prove that the model understood every record.

## Reuse and correction

Controls, grading and [regrading](scoring.md#resolve-a-dispute) use the same projection. Identical target text can share a grade only with matching visible evidence. A changed inventory or visible context changes the observation. Changing an unseen sibling's contents alone leaves the local observation intact. The method dependency also includes the original inputs and the file judge version.

Earlier file judgments keep their original evidence scope. They cannot silently serve as judgments under the expanded scope. An authorized regrade verifies the stored answer and archives the previous judgment. To report a disputed judgment or criterion during acceptance, the evaluator records it in `submit_assessment.disputes`; after completion, the user can run authorized post-run `regrade` or `regrade-scoped` without re-running the answering harness. No new answer is needed to inspect an existing delivery.
