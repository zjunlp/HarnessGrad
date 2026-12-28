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

* `path` selects the file to assess. Omit it to assess the reply. Evidence line numbers refer to that target. For a collected file that is empty or entirely whitespace, `lines: []` cites the whole file and its collection record. An invalid criterion cites its own expectation.
* `contextFiles` is optional and available only to `model`. List other declared text outputs once each. The service rejects unknown paths, input paths, binary files and the target itself. Reading another file does not replace its own content check or change the user's explicit comparators.
* Use `requiredFiles` to declare dependencies. If a required file is confirmed missing, `@delivery` fails and a relation that needs that file stays uncertain. A zero-byte file is present and its empty text remains available.
* If the only requirement is joint coverage across both files, use a relation and [declare the scope](file-tasks.md#combining-files-and-replies) for paths needing no individual check. Access to a file alone establishes no content coverage.

## What the reviewer can inspect

The independent task reviewer sees the original sources, declared paths and the method scopes in `scoringInputs`. During grading the service gives each anonymous answer its own inventory. The inventory lists `present` and `missing` paths. In open mode, `present` lists actual paths, `missing` lists unmatched targets and `extra` counts omissions. In fixed mode, unlisted files contribute only an `extra` count. An invalid count appears as `null`. `replyPresent` reports whether a nonblank reply arrived. The host evaluates delivery rules separately from content.

| Recorded read | What the file judge receives |
| --- | --- |
| `prompt`, `inputs` | Original request and text attachments. Binary attachments have size and digest metadata only. |
| `inventory`, `reply` | Delivery paths and reply policy, each answer's inventory and reply presence. |
| `output` | Reply text when the reply is the target. |
| `artifact:<path>` | The text of the target file or a declared context file. |

The content judge does not receive other criteria, control expectations, runtime identities, service fixtures, operation logs or environment state. A daily request keeps its existing actor view. A file list cannot establish that a business action occurred.

The reviewer can use `inspect_records` or `recompute_records` on authorized submissions. In `scoringInputs`, compare `deliveryPaths`, `presenceOnly` and `uncheckedFiles` with the inventory and originals. Each method's `reads` describes what it can use. For a model judgment, check `modelInput` when available (`supplied`, `skipped` or `reused`). Reconstructing `modelReads` alone cannot establish a fresh call or show that the judge understood the material.

## Reusing a judgment

Control samples and actual submissions use the same projection. Identical target text can share a grade only with matching visible evidence. A changed inventory or visible context changes the observation. Changing an unseen sibling's contents alone leaves the local observation intact. The method dependency also includes the original inputs and the file judge version.

The reviewer can inspect authorized originals and give a [separate opinion](field-study.md) on file content, including gaps and disagreements. It leaves the automatic grade intact. It cannot clear a missing file, a collection error or a failed execution. Use a [dispute](scoring.md#record-a-dispute) to challenge a recorded grade.
