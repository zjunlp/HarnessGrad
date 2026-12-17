# Independent acceptance

Use **Independent** to check how a customized harness performs on inputs that the author did not use for development. Use **Specified** to check only the cases you supply. Trials, repairs and component comparisons also have their own [decision rules](README.md#what-a-run-means). These other modes skip the independent acceptance session.

Suppose the goal is to route orders and preserve their input order. A single order can establish the correct route. To test ordering, the reviewer needs several orders in a distinctive sequence. Console can show separate findings for both conditions under the same user request. A routing error on the batch leaves a valid ordering result intact.

## What the comparison measures

When the service designs the public trial, the designer proposes an evaluation protocol. It identifies passages in the goal or user reference and explains which information an ordinary request supplies. The service saves the original passages, assigns rule IDs and labels the scenario as inferred when the designer has no valid citation for it. Check that assumption before interpreting a gain.

For example, include the same rate table in both requests to test fee calculation from supplied rules. To test whether the installed component carries an internal rate policy, give each version the ordinary order alone. A successful answer in the second experiment shows that the version handled that particular order under those conditions.

For a paired check, both versions receive the same task prompt, inputs and requested output paths. The service keeps the grading criteria, expected outputs and grader controls out of the answering harness's task materials. A user can supply a prompt and ask the service to derive the expectation separately.

The author can [save a candidate before preparing a trial](DIAGNOSIS.md#choosing-what-to-run). A draft alone supplies no evidence. **Independent** and **Repair** require a starting trial. In **Specified** or **Trial**, the author may skip the starting answer for the first public case. A valid result for the selected version can then stand on its own, with no gain or loss recorded for that case.

## Who does what

| Participant | Responsibilities | Information available |
| --- | --- | --- |
| Main Pi session | Develop plugins, run public trials, select a version and respond to verified failures | User goal, reference, public results and a restricted revision notice |
| Acceptance Pi session | Register conditions, choose checks, review evidence and report gaps | Private workspace, goal, references and, after selection, the locked version and its observations |
| Task and grading sessions | Design cases, derive answers, review tasks, grade anonymous answers or resolve disputes | Material for the assigned step. A case reviewer sees the proposal. A blind derivation starts without the proposed answer. |
| Answering harness | Perform the assigned task with the selected components | Prompt, supplied files and required output paths |
| Service | Lock versions, run checks, retain evidence, validate references and apply the decision rules | Run records and installation state |

The Pi sessions can use the same customization model. Isolation limits information sharing. Separate sessions can still repeat the same mistake.

## When the evaluator runs

1. Preparing the first planned public case starts independent preparation in the background. The author can also request it with `prepare_acceptance`. The evaluator can research the subject, prepare methods, register conditions and lock the independent plan. The author receives preparation status. The evaluator cannot inspect a candidate during this step.
2. The author selects a version with `finish` after checking the first public case and any other public cases supplied by the user. Candidate 0 selects the starting version. The service waits for any preparation. It requests preparation for user-supplied private cases so the reviewer can identify which conditions they exercise.
3. The evaluator can delegate task design, supply a fixed input for separate answer derivation, or submit a complete case with its expectation. An independent case review checks the task against the registered behavior conditions, including applicable constraints outside the proposed focus. The service validates the scoring plan and any required control cases before accepting the proposed method.
4. The evaluator reviews results, checks gaps and resolves disputes. It can save opinions with `record_assessment` as it works. A failed tool call or a rejected grading program provides no evidence that the candidate failed.
5. The evaluator normally submits an opinion for every condition with `submit_assessment`. A diagnostic plan permits `returnForRevision` for a supported, repairable failure. A final plan seals the results against feedback to the author. Outstanding questions for the user take priority. Unassessed conditions remain deferred in the review history and earn no credit.
6. The main agent receives the affected wording from the goal or an authorized passage of the user's reference, plus a predefined issue category. Private inputs, answer keys and free-form explanations stay with the evaluator. The service withholds repeated feedback about the same private input.

SQLite retains the private workspace between calls. Conditions, methods, notes and checked sources survive a revision within this run. A new candidate needs its own measurements and opinions. Earlier private inputs can serve as regression cases. A repeat failure can refute a condition, while independent credit requires new material.

Reselecting a reviewed candidate restores its locked answers and case links. The archived round keeps its original findings. Every private input in a round that informed the author’s selection becomes a regression, including inputs from the version selected again. The current comparison lists those one-based round numbers in `usedInReview`. An old failure can still refute a claim. The service reopens a pass that lost its independent support, and consumes a revision request once. Deferred checks, additional regressions and changes to citations or research records can also reopen conditions.

## Planning independent cases

The initial `plan_cases` or preparation-only `submit_assessment` can include a top-level `basis` alongside `plan`. The service records the registered condition IDs, time and purpose. The default `final` purpose closes feedback. Use `"basis": {"purpose": "diagnostic"}` to diagnose private failures before final review. Diagnostic results alone cannot support a recommendation or an independent gain. Following a diagnostic handoff the next version inherits the plan for final verification with fresh material. Older plans retain their original feedback behavior.

Optional `basis.objectives` and `basis.tradeoffs` are arrays of exact passages from the user's goal. The service rejects changes to this basis after planning. A stated preference does not relax a required check. Missing measurements, contradictory grades, failed repeats and observed regressions remain visible. The service applies no inferred numerical tolerance.

In **Independent** mode the evaluator uses `add_conditions` to register requirements, then plans fresh inputs for the behavior conditions. A run that only checks artifacts or recorded actions can use direct inspections. A run reusing a fixed installation can have an independent plan without a new [public trial plan](DIAGNOSIS.md#planning-public-trials). Older runs can lack either record.

Use `plan_cases` with `plan`, or supply the same `plan` object alongside `summary` in `submit_assessment` during preparation. Include every registered behavior condition in at least one group. Explain the number of different inputs for each capability, including any user limits. Consider ordinary work, counterexamples that separate plausible implementations, exploratory combinations and whether the procedure activates under realistic wording. Choose the mix for the task before observing results. There is no fixed number per category.

Suppose `C1` covers routing priority and `C2` requires preserving input order. This example plans two new batches because sorting by identifier and grouping by route can cause different ordering errors. Each batch must allow the reviewer to judge both conditions.

```json
{
  "plan": {
    "rationale": "Use separate batches to expose sorting by identifier and regrouping by route.",
    "items": [
      {
        "capability": "Route a batch without reordering it",
        "purpose": "Vary identifier order and interleave competing routing flags.",
        "evidence": "Check the route per ID and compare the output ID sequence with the input separately.",
        "category": "targeted",
        "method": "paired",
        "conditionIds": ["C1", "C2"],
        "count": 2
      }
    ]
  }
}
```

If the user has supplied suitable private cases, assign them once in the initial plan. For example, adding `"reservedInputs": [1, 2]` to the group above would use the first and second private cases as its two inputs. Listed cases fill the first positions of the group in order. The service still runs unassigned user cases and leaves them outside the group counts. A reserved input counts only after review and measurement confirm independent coverage of the planned conditions.

After selection, call `run_case` for each new input the evaluator needs to create. Use the returned group ID and the one-based `sample` within that group. A group with `count: 1` can omit `sample`. Include every planned behavior ID and any other applicable behavior conditions. For the example without reserved inputs, the first call could delegate input design and answer derivation.

```json
{
  "planId": "V1",
  "sample": 1,
  "conditionIds": ["C1", "C2"],
  "purpose": "Use distinct, nonmonotonic order IDs with a mixture of single and competing flags."
}
```

For the second input, use `sample: 2` with a different purpose, such as interleaving orders across routes. A same-input repeat cannot fill this position. In `acceptance_state`, check `pendingSamples` for the next input in each unfinished group and `unplannedConditions` for behavior conditions still missing from the plan.

Each input in a plan group must independently cover all conditions of that group. Group only the checks that need to be demonstrated together. Make sure the plan as a whole includes every required behavior.

For new Agent-authored cases, the private acceptance session sees `missingIndependentFor` if review already rules out independent coverage of any planned conditions. By default the draft is saved without asking either version to answer. Use `update_case` to revise it. If a partial measurement is useful, explicitly set `executeWhenReady: true` with the current revision and a fresh request ID. This cannot bypass review, restore independence or fill an incomplete slot. The session can also finish with a documented gap using `stopReason`. Reserved user inputs retain their original execution rules.

If an executed case lacks valid measurements for one or more planned conditions, use `replacementReason` when supplying a replacement. The earlier observation remains in the record. A measured failure counts as a measurement and cannot be replaced merely because it failed.

When a new condition or observation exposes a gap, call `plan_cases` with one `addition` containing the group fields and a `reason` for the extra work. The initial groups remain fixed even when the first answers all pass. Use `method: "selected"` when only the chosen version’s behavior matters. That case supplies no evidence of a gain or loss against another version.

### Resuming or revising a run

[Resuming the same run](RECOVERY.md#resuming-independent-acceptance) restores the selected version and saved checks. If a complete answer arrived after a pause, the service can verify it against the original task, side, execution environment, installed components and answer digest before using it. Files recovered from an incomplete response remain unconfirmed and receive no grade. An unresolved request may need a new call.

When user instructions change, a new revision can reuse a unique matching public answer from its direct parent in the same project. The visible task, side, execution environment and installed components must match. The service applies the new grading rules. A requirement to measure an execution trace, an explicit component comparison or a reinstall requires fresh execution. Private answers stay out of public trials.

## Evidence and decisions

Each acceptance condition quotes a user requirement and describes the result and the proposed check. By default, `add_conditions` takes the quote from the goal. If the goal says “Apply the attached routing policy”, the reviewer can register each applicable rule separately with `source: "reference"`. Put the exact rule in `requirement` and quote the instruction from the goal in `authorityQuote`. The service verifies both passages against the original user material. The reviewer independently decides which rules the instruction covers. An ambiguous instruction may need clarification.

Ordinary references and research can help explain a rule or calculate an answer. Citing a passage during trial design gives it no authority over acceptance.

Within a project, `requirementId` links the same exact passage from the same source across versions. Editing the quoted text creates a new ID. A change in the surrounding goal, or in the reference or authorization for a reference rule, changes `requirementVersion` even if the quoted passage stays the same. Local labels such as `R1` and `C1` apply only to their own protocol and workspace. Earlier records keep their original labels and results.

For example, preserving leading zeros permits several implementations. An evaluator who prefers a lookup script can use `save_note` or choose `diagnostic` scope in `add_conditions`. The suggestion stays private, receives no condition ID and cannot trigger a revision. The default scope is `required`. A diagnostic suggestion cannot replace a registered requirement.

| Condition | Supporting evidence | What to check |
| --- | --- | --- |
| Behavior | A reviewed comparison from `run_case` or a supplied case | Check the applicable findings and which inputs qualify as independent for this condition. |
| Component or script | `inspect_component` reads the selected inventory, files or a comparison with an original. `probe_script` exercises a bundled script offline. | Reading an original alone leaves the delivered component unchecked. A successful offline script run says nothing about its use during an answer. |
| Retained source | `inspect_citation` reads original material and recorded citations. The inventory contains the selected citation list. `check_evidence` verifies private research material. | Inspect the delivered citation when the user requires attribution. A privately located source alone establishes only what that source says. |
| Research during customization | `inspect_research` retrieves actual author activity. Pass `catalog: true` for successful plugin reads. | A download proves retrieval and a read proves access. Whether the author followed the material requires separate evidence. |
| Answer execution | `inspect_execution` retrieves the selected answer, delivered files, component reads and execution records. | A generic command name can leave the exact invocation uncertain. |

An observation can support several relevant conditions. The service checks the version, links and observed subject. For example, a citation cannot approve a script or justify sending it back for repair. Reading a file yields an observation. The evaluator must explain how its contents support the opinion. A request to consult a source and retain a citation needs separate research and source conditions even if both quote the same sentence.

### Comparing a component with its original

Use `inspect_component` to list the selected combination. Each entry identifies a direct catalog selection, a derivative or a project creation. To compare versions, obtain the catalog ID from `inspect_research`, then supply both `catalogId` and the delivered `component` to `inspect_component`. The service uses the original saved at the time of the author's read. An unavailable snapshot leaves the comparison unsupported.

The result lists added, changed and removed paths. Either side can lack the file at the requested path. The default path is `SKILL.md`. For derivatives, `entryChanges` separates the mandatory installation name change from body edits and other header changes. A requirement to preserve the entire header or name can conflict with local derivation and needs clarification.

Treat reuse of a published component as an artifact condition. Add a research condition when the goal also requires inspecting particular sources or alternatives. The catalog log includes versions the author opened and later discarded. A search result, a read during acceptance or an older run without a structured receipt cannot establish an author read in this run.

## Coverage, independence and new scenarios

The case reviewer records three facts before the versions answer.

| Question | Review record | Evidence shown to the evaluator |
| --- | --- | --- |
| Which conditions does this task exercise? | `covers` | The measurement links the reviewed `conditionIds`. |
| Which conditions have independent material? | `independentCoverage` within `covers` | `independentFor` also accounts for prior inputs and the case's origin. It describes provenance, regardless of success. |
| Which conditions involve a new branch, boundary or combination? | `novelCoverage` within `covers` | `novelFor` guides further testing. A familiar rule can still receive independent evidence from a new input. |

A mixed batch might repeat the returns used in development and introduce new orders without returns. The repeated records can reveal a regression. The new orders provide no independent evidence about returns. A later case with a different return can verify that rule independently.

For each covered requirement, the private reviewer records an `origins` entry. The service verifies one-based line numbers against the current `prompt` or `inputs/<path>`, stores a digest of the selected records and checks earlier tasks for the same records in any order, preserving multiplicity. A one-line prompt with no attachments can be located automatically. Missing support in a multi-line or file task is `unknown`. Only `original` records can support independence. Mark transformed or reused material `derived` or `reused`. The reviewer checks semantic reuse, including renamed records, and decides which lines genuinely test the rule. Exact-line checks alone cannot establish that.

For a plausible wrong algorithm, include a `contrast` in the origin. This example assumes the reviewer supplies the matching positive and negative controls. Both controls keep the station summary correct.

```json
{
  "requirement": 1,
  "method": "original",
  "records": [{"source": "inputs/stations.csv", "lines": [2, 3]}],
  "contrast": {
    "hypothesis": "Preserve first occurrence",
    "derivation": "Both stations have events. B appears before A, so first occurrence yields B,A and sorting yields A,B.",
    "criterion": "@file:events.csv",
    "positive": 1,
    "negative": 2
  }
}
```

The two numbers refer to the reviewer's controls, starting at one. If both algorithms yield the same result, give both fields the same index. The service checks the intended criterion's recorded outcomes. It labels identical target outputs `indistinguishable`, simultaneous failures `joint`, missing support `unverified` and an isolated rejection with a matching pass `verified`. The derivation still needs semantic review. A later pass can close the gap when an independent case targets the same requirement and hypothesis, using the same hypothesis text. An unrelated pass cannot close it. A control by itself supplies no evidence of the candidate's performance.

An extra public probe can be [left unmeasured on the selected version](DIAGNOSIS.md#selecting-a-version). The record in `unmeasuredProbes` earns no credit. Any gap in the planned scope remains visible. A recorded failure remains a result even if the agent stops exploring.

For a planned independent input to count, the selected version needs a valid verdict and independent measurements for every planned condition. When comparing two versions, the starting version also needs a verdict for each planned condition. The service counts the distinct input once, even if a batch contains many rows or a rubric covers several conditions. Public trials, historical replays, script checks, repeated answers and reinstall checks add no fresh independent inputs.

The evaluator lists the intended behavior conditions in `run_case`, including fixed constraints. The response and `acceptance_state` show proof IDs and the following fields.

| Field | Meaning |
| --- | --- |
| `passedFor` | Conditions with a passing independent measurement on this case. Other cases may still contain counterexamples. |
| `failedFor` | Conditions with a measured failure that the service can attribute to them. |
| `unresolvedFor` | Items needing review, including an unlocated whole-task failure or a diagnostic discrepancy. |
| `unknownOriginFor` | Items lacking a verifiable input reference in this review. |
| `contrasts` | The condition and observed status of each declared error check. |
| `replacementFor` | Conditions requiring a new independent pass after a criterion was withdrawn. |
| `remainingConditions` | Requested checks still open across this version's evidence, taking explicit stopping decisions into account. |

The service counts each case once in the comparison total. It evaluates each requirement separately for acceptance. A case can have several passing findings and one failure. A withdrawn test or an inapplicable finding earns no credit. An identical grading input that receives conflicting judgments under the same rules requires review.

## Grading and resolving disputes

### Before the answers are collected

Use the built-in comparison for straightforward cases. For a complete proposed case, `run_case` accepts an optional `scoring` plan. Each criterion has a unique ID and identifies a registered behavior condition such as `C2`. Multiple criteria may address the same condition. Choose a deterministic comparison for a specified value or file and a model judgment for open-ended work. A Python grader must pass control cases before it can determine an outcome. See [scoring methods and controls](SCORING.md) and [file comparison rules](FILE-TASKS.md).

An explicit user choice of exact text comparison applies to that supplied answer. For generated text the reviewer must identify the original wording that requires literal equality. Without that basis the service records the proposed exact match and uses the agreed rubric. Exact differences identify the first differing Unicode character or the end of the answer, including whitespace and trailing newlines.

A reviewer returning a generated draft cites the disputed source lines and explains the conflict. A fresh session checks the unchanged draft using the cited location without the proposed conclusion. For disputed generated text expectations, the service can obtain a separate answer from the fixed input. An interrupted review can reuse a completed calculation. A rejected answer can be derived again from the saved input. Rejected drafts remain private and receive no score.

### After the answers are collected

Model grading uses anonymous answers. The grader cites answer lines for a judgment or reference lines for a suspected defect in a criterion. The service verifies that the cited lines exist. Their relevance still requires judgment.

A failure that covers several conditions needs itemized evidence before the evaluator can request a repair. For example, a whole-task result can report a mismatch in `two.txt` while lacking an association between that file and a particular condition. Keep the affected items unverified. Assigning the error to a condition in a written opinion cannot establish that link. A separate check with a declared mapping can locate the defect. Existing counterexamples remain visible.

The evaluator can request an independent review of a saved comparison with `challenge_criterion`. The service reuses a completed ruling. Choose the type of dispute carefully.

| Concern | Request | Independent review |
| --- | --- | --- |
| The generated reference or match mode conflicts with the user's rules | Supply `comparison` and optionally `inputLines` for a newly generated independent text case. | A fresh session derives an answer from the input and rules without seeing the expected answer. A separate session compares the results and accounts for differences. Both sessions work without the two answers or prior scores. |
| The grader misapplied a valid rule | Supply `kind: "grade"`, `comparison`, a concrete `reason` and optionally a `criterion` ID. | A reviewer checks anonymous answers and the earlier judgments. An approved correction authorizes rescoring the affected items on both saved answers. |
| The scoring program implements a rule incorrectly | Supply `kind: "program"`, `comparison`, a concrete `reason` and a `criterion` ID to identify the script when needed. | The reviewer examines the rules, script and controls without the answers. A corrected script must pass validation before rescoring. |

A confirmed reference permits completion of judgments withheld because of the dispute. A withdrawn criterion loses credit on both sides. Other valid findings remain in force. The service retains prior grades and rulings and keeps the original input in the history used to detect reuse. The affected requirement needs a fresh independent pass **after** the ruling. An earlier pass cannot satisfy this obligation.

A later version can replay surviving criteria when their definitions, scripts and controls can be isolated safely. A free-form reference containing a withdrawn assertion or a script shared with that assertion can prevent replay. Unresolved disputes block recommendation. A failed review calculation can resume from the recorded code and error.

## Checking actual answers

Use `inspect_execution` to read the chosen version's saved answer. For a diagnostic calculation, call `verify_python` with the comparison number, condition IDs, code and expected output. The service runs the code offline on copies and compares standard output exactly, including final whitespace. A missing newline can cause a mismatch in the diagnostic itself.

The service records the diagnostic and its link to the original measurement. It retains the answer's reviewed scope. A matching diagnostic cannot expand independent coverage or reverse a measured failure. A mismatch can reopen an approval and leave the condition unverified. The mismatch alone cannot determine failure or authorize revision. A later independent grading review can resolve a discrepancy only within the scope it examined.

## Deciding when to stop

An opinion includes the condition, status, evidence references and reason. Its optional `stopReason` applies to that condition. If the evaluator cannot finish the planned checks, `submit_assessment.stopReason` explains the remaining gap across the plan. If there are no eligible independent inputs from the outset, `plan_cases` can record a `stopReason` instead of inventing cases.

For example, if the user permits exactly two inputs and both were used for development, the reviewer can cite those results as context, report `unverified` for independent acceptance and explain that the allowed inputs are exhausted. Untested conditions remain `missing`. A stopping reason supplies no evidence and an incomplete plan cannot support a positive recommendation.

Check the extra repeats as well as the distinct inputs. A failed repeat blocks a recommendation even if the first answer passed. Even a fully measured plan describes only the observed cases. It cannot establish a future success rate.

Open **Acceptance** in the [Console run view](PROCESS.md). During the review the panel counts submitted opinions, including failures and unresolved items. After completion, expand a condition to see its method, result, explanation and linked evidence. A link from an earlier round opens that round's case. For linked public documents, open a cited passage to inspect the text read at the time, visit the URL or download the saved copy.

In **Independent** mode, keep four questions separate.

- **Did this version satisfy the requirements?** Behavior needs passing independent evidence. If every requirement concerns an artifact or a recorded action, direct inspections can suffice. A known failure still counts. Missing, disputed or inconclusive checks leave acceptance open.
- **Is there evidence to recommend a change?** A candidate can fix a known public failure and tie the starting version on every independent task. With complete comparisons and all requirements met, the service can suggest a trial within the tested scope. That result shows no extra gain on independent tasks. If both versions pass everything, the service suggests keeping the starting version.
- **Which component contributed?** A [component comparison](CONTRASTS.md#reading-the-result) can show that a changed component was read, loaded or invoked on an improved task. The observation alone cannot establish cause. A missing receipt leaves use unconfirmed. It affects fulfillment when the user explicitly required that action.
- **Can the package be installed again?** [Delivery checks](DELIVERY.md) cover installation, replay of passing public trials when available and removal. A ZIP may be available for inspection while the adoption decision is open.

Selecting a candidate can yield `fulfillment: "met"` alongside `decision: "review"` when there is no observed benefit. A positive recommendation for a changed candidate uses `recommend`. The service reserves `keep` for a starting version selected and verified on its own.

For paired measurements, each behavior condition's `comparison` links the cases that were `fixed`, `regressed`, `unchanged` or `unknown`. An aggregate file failure leaves its location unknown. The portable `assessment.requirements` reports only counts of distinct checked requirements. A requirement can improve on one input and regress on another, so those counts may overlap. A tie counts as unchanged only when all comparisons for that requirement agree. A fix to ordering and a new omission of a required station therefore remain visible even when both whole answers failed.

**Specified** can support a trial within the supplied checks alone. A failed extra diagnostic outside that scope is reported as a limitation. **Repair** requires a demonstrated fix on the first public case and a different previously passing case that still passes before recommending a trial. **Trial** and standalone [component comparisons](CONTRASTS.md) leave overall fulfillment unassessed.

See [private research tools](RESEARCH.md) and [interruption recovery](RECOVERY.md) for workspace scope, external calls and persistence.
